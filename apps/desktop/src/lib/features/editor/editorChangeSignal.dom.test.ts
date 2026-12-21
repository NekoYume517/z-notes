/**
 * `onchange` contract for the editor surface.
 *
 * The shell mirrors the open document through `onchange`; it must fire only
 * for local transactions that actually changed the document. Selection-only
 * transactions and remote fold-ins (peers' edits) must stay silent so typing
 * does not trigger spurious autosave/sync work and remote frames do not echo
 * back as local changes.
 */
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
if (typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.animate !== 'function') {
  (HTMLElement.prototype as unknown as { animate: () => null }).animate = () => null;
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
  typeText: (text: string) => void;
  selectRange: (from: number, to: number) => void;
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mountDoc(markdown: string): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const docs: PMNode[] = [];
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc: markdownToEditorDoc(markdown).doc, onchange: (next: PMNode) => docs.push(next) } as never,
  });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  if (!surface) throw new Error('editor surface not mounted');
  const harness: Harness = {
    target,
    surface,
    docs,
    apply: (doc) => instance.applyRemoteDocument(doc),
    typeText: (text) => instance.typeText(text),
    selectRange: (from, to) => instance.selectRange(from, to),
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

describe('editor onchange signal', () => {
  it('fires once per local document edit', () => {
    const h = mountDoc('Hello');
    expect(h.docs.length).toBe(0);
    h.typeText('A');
    expect(h.docs.length).toBe(1);
    expect(h.docs[0].textContent).toContain('A');
  });

  it('stays silent for selection-only transactions', () => {
    const h = mountDoc('Hello world');
    h.selectRange(1, 6);
    expect(h.docs.length).toBe(0);
    h.selectRange(3, 3);
    expect(h.docs.length).toBe(0);
  });

  it('stays silent when a remote document is folded in', () => {
    const h = mountDoc('Original body');
    h.apply(markdownToEditorDoc('Changed by a collaborator').doc);
    expect(h.docs.length).toBe(0);
    // A local edit afterwards still reports exactly once.
    h.typeText('!');
    expect(h.docs.length).toBe(1);
  });
});
