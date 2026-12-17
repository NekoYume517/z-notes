import { flushSync, mount, unmount } from './testEditor';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () =>
    [new DOMRect(8, 20, 40, 18)] as unknown as DOMRectList;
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

import Editor from './Editor';
import { editorDocToMarkdown, markdownToEditorDoc } from './md/toEditor';
import { editorSchema } from './schema';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  docs: PMNode[];
  instance: {
    typeText?: (text: string) => void;
    selectRange?: (from: number, to: number) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mountMarkdown(markdown: string): Harness {
  return mountDoc(markdownToEditorDoc(markdown).doc);
}

function mountDoc(initialDoc: PMNode): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const docs: PMNode[] = [];
  const instance = mount(Editor as never, {
    target,
    props: {
      initialDoc,
      onchange: (doc: PMNode) => docs.push(doc),
    } as never,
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

function press(h: Harness, key: string, init: KeyboardEventInit = {}): void {
  h.surface.focus();
  flushSync(() => {
    h.surface.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

function lastDoc(h: Harness): PMNode {
  const doc = h.docs[h.docs.length - 1];
  if (!doc) throw new Error('no document change recorded');
  return doc;
}

const A = '[a.pdf](assets/a.pdf "application/pdf")';
const B = '[b.pdf](assets/b.pdf "application/pdf")';

describe('attachment block isolation in the editor', () => {
  it('renders consecutive attachment lines as one card per paragraph', () => {
    const h = mountMarkdown(`${A}\n${B}\n`);
    const cards = Array.from(h.surface.querySelectorAll<HTMLElement>('.znote-attachment'));
    expect(cards).toHaveLength(2);
    const paragraphs = cards.map((card) => card.closest('p'));
    expect(paragraphs[0]).not.toBeNull();
    expect(paragraphs[1]).not.toBeNull();
    expect(paragraphs[0]).not.toBe(paragraphs[1]);
    for (const paragraph of paragraphs) {
      expect(paragraph!.querySelectorAll('.znote-attachment')).toHaveLength(1);
    }
    const doc = markdownToEditorDoc(`${A}\n${B}\n`).doc;
    expect(editorDocToMarkdown(doc).markdown).toBe(`${A}\n\n${B}\n`);
  });

  it('normalizes a mixed initial document (source bridge / legacy drafts) on mount', () => {
    const mixed = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [
        editorSchema.text('前文 '),
        editorSchema.node('attachment', {
          href: 'assets/a.pdf',
          filename: 'a.pdf',
          mime: 'application/pdf',
        }),
        editorSchema.node('attachment', {
          href: 'assets/b.pdf',
          filename: 'b.pdf',
          mime: 'application/pdf',
        }),
      ]),
    ]);
    const h = mountDoc(mixed);
    const cards = Array.from(h.surface.querySelectorAll<HTMLElement>('.znote-attachment'));
    expect(cards).toHaveLength(2);
    expect(cards[0].closest('p')).not.toBe(cards[1].closest('p'));
    expect(h.surface.querySelectorAll('p')).toHaveLength(4);
  });

  it('typing right after an attachment splits the text into its own paragraph', () => {
    const h = mountMarkdown(`${A}\n`);
    h.instance.selectRange!(2, 2);
    flushSync(() => h.instance.typeText!('x'));
    flushSync();
    const doc = lastDoc(h);
    // attachment paragraph, typed text paragraph, auto trailing blank paragraph
    expect(doc.childCount).toBe(3);
    expect(doc.child(0).firstChild?.type.name).toBe('attachment');
    expect(doc.child(0).childCount).toBe(1);
    expect(doc.child(1).textContent).toBe('x');
    expect(doc.child(2).type.name).toBe('paragraph');
    expect(doc.child(2).textContent).toBe('');
    // The card stays in the first paragraph; the typed text is elsewhere.
    const card = h.surface.querySelector<HTMLElement>('.znote-attachment')!;
    expect(card.closest('p')?.textContent).not.toContain('x');
  });

  it('typing before an attachment keeps the caret with the text', () => {
    const h = mountMarkdown(`${A}\n`);
    h.instance.selectRange!(1, 1);
    flushSync(() => h.instance.typeText!('ab'));
    flushSync(() => h.instance.typeText!('c'));
    flushSync();
    const doc = lastDoc(h);
    expect(doc.childCount).toBe(3);
    expect(doc.child(0).textContent).toBe('abc');
    expect(doc.child(1).firstChild?.type.name).toBe('attachment');
    expect(doc.child(2).textContent).toBe('');
  });

  it('pressing Enter after an attachment creates a paragraph after it', () => {
    const h = mountMarkdown(`${A}\n`);
    h.instance.selectRange!(2, 2);
    press(h, 'Enter');
    const doc = lastDoc(h);
    expect(doc.childCount).toBe(3);
    expect(doc.child(0).firstChild?.type.name).toBe('attachment');
    expect(doc.child(1).type.name).toBe('paragraph');
    expect(doc.child(1).textContent).toBe('');
    expect(doc.child(2).type.name).toBe('paragraph');
    expect(doc.child(2).textContent).toBe('');
    expect(h.surface.querySelectorAll('.znote-attachment')).toHaveLength(1);
  });
});
