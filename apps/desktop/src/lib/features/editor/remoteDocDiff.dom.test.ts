import { flushSync, mount, unmount } from './testEditor';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}

import { afterEach, describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import Editor from './Editor';
import { markdownToEditorDoc } from './md/toEditor';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  docs: PMNode[];
  apply: (doc: PMNode) => void;
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mountDoc(initialDoc: PMNode): Harness {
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
    apply: (doc) => instance.applyRemoteDocument(doc),
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

describe('remote document minimal fold-in', () => {
  it('keeps unchanged blocks (code block, table, paragraph) as the same DOM nodes', () => {
    const initial = [
      '# Heading',
      '',
      'First paragraph stays.',
      '',
      '```js',
      'const value = 1;',
      '```',
      '',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      'Last paragraph changes.',
    ].join('\n');
    const updated = initial.replace('Last paragraph changes.', 'Last paragraph changed!');
    const h = mountDoc(markdownToEditorDoc(initial).doc);
    const beforeChildren = Array.from(h.surface.children);
    expect(beforeChildren.length).toBeGreaterThanOrEqual(5);
    const find = (nodes: Element[], needle: string) =>
      nodes.find((node) => (node.textContent ?? '').includes(needle));
    const beforeHeading = find(beforeChildren, 'Heading');
    const beforeFirst = find(beforeChildren, 'First paragraph stays.');
    const beforeCode = find(beforeChildren, 'const value = 1;');
    const beforeTable = beforeChildren.find((node) => node.tagName === 'DIV' && (node.textContent ?? '').includes('a'));
    const beforeEdited = find(beforeChildren, 'Last paragraph changes.');
    expect(beforeEdited).toBeDefined();

    flushSync(() => h.apply(markdownToEditorDoc(updated).doc));

    const afterChildren = Array.from(h.surface.children);
    // Every unchanged block kept its exact DOM element.
    expect(find(afterChildren, 'Heading')).toBe(beforeHeading);
    expect(find(afterChildren, 'First paragraph stays.')).toBe(beforeFirst);
    expect(find(afterChildren, 'const value = 1;')).toBe(beforeCode);
    expect(afterChildren.includes(beforeTable!)).toBe(true);
    // The edited paragraph carries the new text (its DOM node may even be
    // reused in place, which is what keeps typing cheap).
    expect(find(afterChildren, 'Last paragraph changed!')).toBeDefined();
    // Remote folds never report a local change.
    expect(h.docs).toHaveLength(0);
  });

  it('updates text inside a paragraph without rebuilding sibling blocks', () => {
    const initial = ['Alpha paragraph.', '', 'Beta paragraph.', '', 'Gamma paragraph.'].join('\n');
    const updated = initial.replace('Beta paragraph.', 'Beta paragraph edited.');
    const h = mountDoc(markdownToEditorDoc(initial).doc);
    const beforeChildren = Array.from(h.surface.children);
    const find = (nodes: Element[], needle: string) =>
      nodes.find((node) => (node.textContent ?? '').includes(needle));
    const beforeAlpha = find(beforeChildren, 'Alpha paragraph.');
    const beforeBeta = find(beforeChildren, 'Beta paragraph.');
    const beforeGamma = find(beforeChildren, 'Gamma paragraph.');
    expect(beforeAlpha).toBeDefined();
    expect(beforeBeta).toBeDefined();
    expect(beforeGamma).toBeDefined();
    flushSync(() => h.apply(markdownToEditorDoc(updated).doc));
    const afterChildren = Array.from(h.surface.children);
    expect(find(afterChildren, 'Alpha paragraph.')).toBe(beforeAlpha);
    expect(find(afterChildren, 'Gamma paragraph.')).toBe(beforeGamma);
    expect(find(afterChildren, 'Beta paragraph edited.')).toBeDefined();
    expect(beforeBeta!.textContent).not.toBe('Beta paragraph.');
    expect(h.surface.textContent).toContain('Beta paragraph edited.');
  });

  it('leaves the DOM untouched when the same document is applied again', () => {
    const initial = ['One.', '', 'Two.'].join('\n');
    const h = mountDoc(markdownToEditorDoc(initial).doc);
    const beforeChildren = Array.from(h.surface.children);
    flushSync(() => h.apply(markdownToEditorDoc(initial).doc));
    const afterChildren = Array.from(h.surface.children);
    expect(afterChildren).toEqual(beforeChildren);
  });
});
