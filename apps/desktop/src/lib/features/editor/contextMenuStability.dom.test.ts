/**
 * Regression: opening the editor context menu and dismissing it (Esc / click
 * outside) must not mutate the document DOM structure, freeze the page or
 * change the scroll position — even on a long note with lazily skipped blocks.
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
if (typeof window !== 'undefined') window.scrollBy = () => {};
if (typeof Element !== 'undefined') Element.prototype.scrollIntoView = () => {};

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorView } from 'prosemirror-view';
import Editor from './Editor';
import { editorSchema } from './schema';

let posSpy: { mockRestore(): void } | null = null;
let pointerPos: { pos: number; inside: number; affinity: 0 } | null = null;
const mounted: Array<() => void> = [];

beforeEach(() => {
  pointerPos = null;
  posSpy = vi
    .spyOn(EditorView.prototype, 'posAtCoords')
    .mockImplementation(() => pointerPos);
});

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.();
  posSpy?.mockRestore();
  posSpy = null;
});

function paragraph(text: string): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function longDoc(count: number): PMNode {
  const blocks: PMNode[] = [];
  for (let i = 0; i < count; i += 1) blocks.push(paragraph(`第 ${i + 1} 段：用于验证右键菜单取消后的稳定性。`));
  return editorSchema.node('doc', null, blocks);
}

function positionOfParagraph(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i += 1) pos += doc.child(i).nodeSize;
  return pos + 1;
}

describe('context menu open/cancel stability', () => {
  it('keeps DOM structure and scroll position intact after Esc and outside dismissal', () => {
    const doc = longDoc(40);
    const scroller = document.createElement('div');
    scroller.className = 'editor-scroll';
    document.body.appendChild(scroller);
    const instance = mount(Editor as never, {
      target: scroller,
      props: { initialDoc: doc } as never,
    });
    mounted.push(() => {
      unmount(instance);
      scroller.remove();
    });
    flushSync();
    const surface = scroller.querySelector<HTMLElement>('.ProseMirror');
    const root = scroller.querySelector<HTMLElement>('.znote-editor');
    if (!surface || !root) throw new Error('editor not mounted');
    const children = Array.from(surface.children);
    // Simulate a lazily skipped offscreen block (the real controller adds this
    // class in the browser); dismissing the menu must leave it untouched.
    children[children.length - 1].classList.add('znote-lazy-off');
    scroller.scrollTop = 500;
    const beforeHtml = surface.innerHTML;
    const beforeClasses = children.map((el) => el.className);
    const targetPos = positionOfParagraph(doc, 8);
    pointerPos = { pos: targetPos, inside: targetPos, affinity: 0 };

    const openMenu = (): void => {
      const event = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 120,
        clientY: 160,
      });
      flushSync(() => {
        surface.dispatchEvent(event);
      });
    };

    openMenu();
    expect(document.querySelector('.znote-context-menu')).not.toBeNull();
    expect(scroller.scrollTop).toBe(500);
    expect(root.classList.contains('lazy-paused')).toBe(false);
    expect(surface.innerHTML).toBe(beforeHtml);
    expect(children.map((el) => el.className)).toEqual(beforeClasses);

    const menu = document.querySelector<HTMLElement>('.znote-context-menu');
    flushSync(() => {
      menu!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('.znote-context-menu')).toBeNull();
    expect(scroller.scrollTop).toBe(500);
    expect(surface.innerHTML).toBe(beforeHtml);
    expect(children.map((el) => el.className)).toEqual(beforeClasses);

    // Reopen and dismiss by clicking another visible paragraph.
    openMenu();
    expect(document.querySelector('.znote-context-menu')).not.toBeNull();
    flushSync(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('.znote-context-menu')).toBeNull();
    expect(scroller.scrollTop).toBe(500);
    expect(children.map((el) => el.className)).toEqual(beforeClasses);
    expect(root.classList.contains('lazy-paused')).toBe(false);
  });
});
