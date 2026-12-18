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
if (typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.animate !== 'function') {
  // jsdom has no WAAPI; motion helpers no-op when animate is unavailable.
  (HTMLElement.prototype as unknown as { animate: () => null }).animate = () => null;
}

import { afterEach, describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import Editor from './Editor';
import { editorSchema } from './schema';
import { markdownToEditorDoc, editorDocToMarkdown } from './md/toEditor';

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

function paragraph(text = ''): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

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

function press(h: Harness, key: string, init: KeyboardEventInit = {}): void {
  h.surface.focus();
  flushSync(() => {
    h.surface.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

function topParagraphs(h: Harness): HTMLParagraphElement[] {
  return Array.from(h.surface.children).filter(
    (child): child is HTMLParagraphElement => child.tagName === 'P',
  );
}

function lastDoc(h: Harness): PMNode {
  const last = h.docs[h.docs.length - 1];
  if (!last) throw new Error('no document change recorded');
  return last;
}

function endsWithEmptyParagraph(node: PMNode): boolean {
  const last = node.lastChild;
  return last !== null && last.type.name === 'paragraph' && last.childCount === 0;
}

describe('trailing empty paragraph in the mounted editor', () => {
  it('appends an editable empty paragraph below every kind of last block', () => {
    const endings: Array<[string, PMNode]> = [
      ['paragraph', paragraph('hello')],
      ['heading', editorSchema.node('heading', { level: 1 }, [editorSchema.text('H')])],
      [
        'table',
        editorSchema.node('table', null, [
          editorSchema.node('table_row', null, [
            editorSchema.node('table_header', null, [paragraph('A')]),
          ]),
        ]),
      ],
      ['code block', editorSchema.node('code_block', null, [editorSchema.text('x')])],
      [
        'list',
        editorSchema.node('bullet_list', null, [
          editorSchema.node('list_item', null, [paragraph('item')]),
        ]),
      ],
      ['math block', editorSchema.node('math_block', { source: 'x^2' })],
      [
        'callout',
        editorSchema.node('callout', { type: 'info' }, [paragraph('note')]),
      ],
      ['hr', editorSchema.node('hr')],
    ];
    for (const [label, block] of endings) {
      const h = mountEditor(doc(block));
      const last = h.surface.lastElementChild;
      expect(last?.tagName, label).toBe('P');
      expect(last?.textContent, label).toBe('');
      // One blank line only: the element before the trailing paragraph is not another empty <p>.
      const paragraphs = topParagraphs(h);
      if (label !== 'paragraph') {
        expect(
          paragraphs.filter((p) => p.textContent === '').length,
          label,
        ).toBe(1);
      }
      h.destroy();
      mounted.pop();
    }
  });

  it('clicking the bottom blank area places the caret in the trailing paragraph, typing keeps a blank line below', () => {
    const h = mountEditor(doc(paragraph('hello')));
    let paragraphs = topParagraphs(h);
    expect(paragraphs.map((p) => p.textContent)).toEqual(['hello', '']);
    flushSync(() => {
      h.surface.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    flushSync(() => h.instance.typeText!('world'));
    paragraphs = topParagraphs(h);
    expect(paragraphs.map((p) => p.textContent)).toEqual(['hello', 'world', '']);
    expect(endsWithEmptyParagraph(lastDoc(h))).toBe(true);
  });

  it('pressing Enter at the end still leaves exactly one trailing blank line', () => {
    const h = mountEditor(doc(paragraph('A')));
    h.instance.selectRange!(2, 2);
    press(h, 'Enter');
    const paragraphs = topParagraphs(h);
    expect(paragraphs.map((p) => p.textContent)).toEqual(['A', '', '']);
    expect(endsWithEmptyParagraph(lastDoc(h))).toBe(true);
  });

  it('Backspace in the trailing blank line re-adds it after the merge without losing focus/selection', () => {
    const h = mountEditor(doc(paragraph('A')));
    flushSync(() => {
      h.surface.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    press(h, 'Backspace');
    const paragraphs = topParagraphs(h);
    expect(paragraphs.map((p) => p.textContent)).toEqual(['A', '']);
    expect(endsWithEmptyParagraph(lastDoc(h))).toBe(true);
    // The caret stays in a valid document position inside the previous
    // paragraph — not on the surface boundary past the new blank line.
    const selection = window.getSelection();
    expect(selection?.anchorNode).not.toBeNull();
    expect(selection?.anchorNode).not.toBe(h.surface);
  });

  it('keeps caret and typing together after Backspace on the blank line below an inline formula', () => {
    const h = mountEditor(markdownToEditorDoc('$x^2 - 3 = 1$').doc);
    flushSync(() => {
      h.surface.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    press(h, 'Backspace');
    const selection = window.getSelection();
    expect(selection?.anchorNode).not.toBeNull();
    expect(selection?.anchorNode).not.toBe(h.surface);
    expect(h.surface.contains(selection?.anchorNode ?? null)).toBe(true);
    flushSync(() => h.instance.typeText!('11234'));
    const paragraphs = topParagraphs(h);
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0].querySelector('.znote-math-inline')).not.toBeNull();
    expect(paragraphs[0].textContent).toContain('11234');
    expect(paragraphs[1].textContent).toBe('');
    expect(endsWithEmptyParagraph(lastDoc(h))).toBe(true);
  });

  it('Backspace on the blank line after a table keeps a trailing empty paragraph (and stays valid)', () => {
    const table = editorSchema.node('table', null, [
      editorSchema.node('table_row', null, [
        editorSchema.node('table_header', null, [paragraph('A')]),
      ]),
    ]);
    const h = mountEditor(doc(table));
    flushSync(() => {
      h.surface.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    press(h, 'Backspace');
    expect(h.surface.lastElementChild?.tagName).toBe('P');
    expect(h.surface.lastElementChild?.textContent).toBe('');
    // A second Backspace must still leave a writable trailing blank line.
    press(h, 'Backspace');
    expect(h.surface.lastElementChild?.tagName).toBe('P');
    expect(h.surface.lastElementChild?.textContent).toBe('');
  });

  it('keeps the trailing blank line after deleting the last text', () => {
    const h = mountEditor(doc(paragraph('A')));
    h.instance.selectRange!(1, 2);
    press(h, 'Backspace');
    expect(h.surface.lastElementChild?.tagName).toBe('P');
    const last = lastDoc(h);
    expect(endsWithEmptyParagraph(last)).toBe(true);
    // Backspace on the only remaining (empty) paragraph is still writable.
    flushSync(() => h.instance.typeText!('x'));
    expect(topParagraphs(h).map((p) => p.textContent)).toEqual(['x', '']);
  });

  it('never saves the auto blank line: unchanged note bytes plus the typed text only', () => {
    const initial = markdownToEditorDoc('hello\n').doc;
    const h = mountEditor(initial);
    h.instance.selectRange!(6, 6);
    flushSync(() => h.instance.typeText!('!'));
    const last = lastDoc(h);
    expect(endsWithEmptyParagraph(last)).toBe(true);
    expect(editorDocToMarkdown(last).markdown).toBe('hello!\n');
    expect(editorDocToMarkdown(last).issues).toEqual([]);
  });

  it('keeps user-authored trailing blank lines intact while adding no extra one', () => {
    const initial = markdownToEditorDoc('hello\n\n').doc;
    expect(initial.childCount).toBe(2);
    const h = mountEditor(initial);
    // Already ends with a plain empty paragraph: no placeholder is added.
    expect(topParagraphs(h).map((p) => p.textContent)).toEqual(['hello', '']);
    h.instance.selectRange!(6, 6);
    flushSync(() => h.instance.typeText!('!'));
    const last = lastDoc(h);
    expect(editorDocToMarkdown(last).markdown).toBe('hello!\n\n');
  });
});
