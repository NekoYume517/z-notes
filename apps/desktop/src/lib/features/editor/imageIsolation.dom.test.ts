import { flushSync, mount, unmount } from './testEditor';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [new DOMRect(8, 20, 40, 18)] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(8, 20, 40, 18);
}
if (typeof window !== 'undefined') {
  window.scrollBy = () => {};
}
if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}

import { afterEach, describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';

import Editor from './Editor';
import { editorSchema } from './schema';
import {
  attachmentIsolationPlugin,
  normalizeAttachmentDoc,
  splitIsolatedParagraph,
} from './attachmentLayout';
import { editorDocToMarkdown, markdownToEditorDoc } from './md/toEditor';

function image(src: string, alt = '图', title: string | null = null): PMNode {
  return editorSchema.nodes.image.create({ src, alt, title });
}

function attachment(filename: string): PMNode {
  return editorSchema.nodes.attachment.create({
    href: `assets/${filename}`,
    filename,
    mime: 'application/pdf',
  });
}

function paragraph(...children: PMNode[]): PMNode {
  return editorSchema.nodes.paragraph.create(null, children);
}

function docOf(...blocks: PMNode[]): PMNode {
  return editorSchema.nodes.doc.create(null, blocks);
}

function summary(document: PMNode): string[] {
  const out: string[] = [];
  document.forEach((block) => {
    const only = block.childCount === 1 ? block.firstChild : null;
    if (only?.type.name === 'image') out.push(`img:${only.attrs.src}`);
    else if (only?.type.name === 'attachment') out.push(`att:${only.attrs.filename}`);
    else out.push(`p:${block.textContent}`);
  });
  return out;
}

function stateOf(document: PMNode): EditorState {
  return EditorState.create({
    schema: editorSchema,
    doc: document,
    plugins: [attachmentIsolationPlugin],
  });
}

describe('image isolation plugin (one image per line)', () => {
  it('splits a paragraph mixing text and images into separate paragraphs', () => {
    const state = stateOf(
      docOf(
        paragraph(
          editorSchema.text('前 '),
          image('assets/a.png#znotes-w=320', '甲', '甲'),
          editorSchema.text(' 中 '),
          image('assets/b.png', '乙'),
          editorSchema.text(' 后'),
        ),
      ),
    );
    const tr = state.tr.insertText('!', 1);
    const next = state.apply(tr);
    expect(summary(next.doc)).toEqual([
      'p:!前',
      'img:assets/a.png#znotes-w=320',
      'p:中',
      'img:assets/b.png',
      'p:后',
    ]);
    // Width fragment / alt / title survive the split untouched.
    const firstImage = next.doc.child(1).firstChild!;
    expect(firstImage.attrs.alt).toBe('甲');
    expect(firstImage.attrs.title).toBe('甲');
  });

  it('splits image + attachment mixes and consecutive images', () => {
    const mixed = docOf(
      paragraph(attachment('a.pdf'), image('assets/p.png'), attachment('b.pdf')),
    );
    expect(summary(normalizeAttachmentDoc(mixed))).toEqual([
      'att:a.pdf',
      'img:assets/p.png',
      'att:b.pdf',
    ]);
    const two = docOf(paragraph(image('assets/a.png'), image('assets/b.png')));
    expect(summary(normalizeAttachmentDoc(two))).toEqual([
      'img:assets/a.png',
      'img:assets/b.png',
    ]);
  });

  it('keeps a paragraph that already holds exactly one image untouched', () => {
    const clean = docOf(paragraph(image('assets/a.png')));
    expect(normalizeAttachmentDoc(clean)).toBe(clean);
  });

  it('splits text typed before and after an image', () => {
    const before = stateOf(docOf(paragraph(image('assets/a.png'))));
    const typedBefore = before.apply(before.tr.insertText('前', 1));
    expect(summary(typedBefore.doc)).toEqual(['p:前', 'img:assets/a.png']);

    const after = stateOf(docOf(paragraph(image('assets/a.png'))));
    const typedAfter = after.apply(after.tr.insertText('后', 2));
    expect(summary(typedAfter.doc)).toEqual(['img:assets/a.png', 'p:后']);
  });

  it('splits a mixed paragraph pasted/inserted into the editor', () => {
    const state = stateOf(docOf(paragraph(editorSchema.text('hi'))));
    const tr = state.tr.insert(3, image('assets/pasted.png'));
    const next = state.apply(tr);
    expect(summary(next.doc)).toEqual(['p:hi', 'img:assets/pasted.png']);
  });

  it('keeps inline marks on the text runs around an image', () => {
    const strong = editorSchema.marks.strong.create();
    const paragraphNode = paragraph(
      editorSchema.text('粗体', [strong]),
      image('assets/a.png'),
      editorSchema.text('尾', [strong]),
    );
    const blocks = splitIsolatedParagraph(editorSchema, paragraphNode);
    expect(blocks).toHaveLength(3);
    expect(blocks[0].firstChild?.marks[0].type.name).toBe('strong');
    expect(blocks[2].firstChild?.marks[0].type.name).toBe('strong');
    expect(blocks[1].firstChild?.type.name).toBe('image');
  });
});

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  docs: PMNode[];
  instance: {
    typeText?: (text: string) => void;
    selectRange?: (a: number, b: number) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mountEditor(initialDoc: PMNode): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const docs: PMNode[] = [];
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc, onchange: (next: PMNode) => docs.push(next) } as never,
  });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  if (!surface) throw new Error('editor surface not mounted');
  const harness: Harness = {
    target,
    surface,
    docs,
    instance: instance as never,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function topParagraphs(h: Harness): HTMLParagraphElement[] {
  return Array.from(h.surface.children).filter(
    (child): child is HTMLParagraphElement => child.tagName === 'P',
  );
}

describe('image isolation in the mounted editor', () => {
  it('renders a Docmost ![image](...)（附图） import as an image paragraph and a separate caption paragraph', () => {
    const initial = markdownToEditorDoc(
      '![image-3ec3118a.png](assets/image-3ec3118a.png "image-3ec3118a.png")（附图）\n',
    ).doc;
    const h = mountEditor(initial);
    const paragraphs = topParagraphs(h);
    // image paragraph, caption paragraph, auto trailing blank paragraph
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[0].querySelector('.znote-image img, .znote-image-el')).not.toBeNull();
    expect(paragraphs[0].textContent).toBe('');
    expect(paragraphs[1].textContent).toBe('（附图）');
    expect(paragraphs[2].textContent).toBe('');
    // Each image is its own paragraph in the DOM: the paragraph before the
    // caption holds only the image wrapper, the caption is outside it.
    expect(paragraphs[0]).not.toBe(paragraphs[1]);
  });

  it('normalizes a mixed initial document on mount (legacy drafts / source bridge)', () => {
    const mixed = docOf(
      paragraph(editorSchema.text('见图 '), image('assets/p.png'), editorSchema.text(' 说明')),
    );
    const h = mountEditor(mixed);
    const paragraphs = topParagraphs(h);
    expect(paragraphs.map((p) => p.textContent)).toEqual(['见图', '', '说明', '']);
    expect(paragraphs[1].querySelector('.znote-image')).not.toBeNull();
  });

  it('typing next to an image splits the text into its own paragraph and keeps the image alone', () => {
    const initial = docOf(paragraph(image('assets/p.png')));
    const h = mountEditor(initial);
    h.instance.selectRange!(1, 1);
    flushSync(() => h.instance.typeText!('前'));
    const paragraphs = topParagraphs(h);
    expect(paragraphs.map((p) => p.textContent)).toEqual(['前', '', '']);
    expect(paragraphs[1].querySelector('.znote-image')).not.toBeNull();
    const last = h.docs[h.docs.length - 1];
    expect(last.childCount).toBe(3);
    expect(last.child(0).textContent).toBe('前');
    expect(last.child(1).firstChild?.type.name).toBe('image');
    expect(last.child(2).textContent).toBe('');
  });

  it('saves one image per paragraph and preserves alt/title/width fragment', () => {
    const initial = markdownToEditorDoc(
      '开头 ![一](assets/a.png#znotes-w=320 "一") 结尾\n',
    ).doc;
    const h = mountEditor(initial);
    h.instance.selectRange!(3, 3);
    flushSync(() => h.instance.typeText!('!'));
    const last = h.docs[h.docs.length - 1];
    expect(editorDocToMarkdown(last).markdown).toBe(
      '开头!\n\n![一](assets/a.png#znotes-w=320 "一")\n\n结尾\n',
    );
  });
});
