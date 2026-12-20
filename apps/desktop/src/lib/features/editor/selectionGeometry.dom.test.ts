/**
 * Text selection behaviour in the real editor:
 *
 * * tight selection rectangles (`selectionRectsFor`) cover only the selected
 *   characters — a multi-block selection no longer tints the empty space to
 *   each block's right edge;
 * * the local selection overlay (`.znote-local-selection`) mirrors the
 *   current selection with those tight rects (and stays empty / hidden for a
 *   collapsed selection or without layout);
 * * clicking blank space between blocks lands on the nearest block (end of
 *   the upper block / start of the lower one), not always at document end.
 */
import { flushSync, mount, unmount } from './testEditor';

if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}
if (typeof window !== 'undefined') {
  window.scrollBy = () => {};
}
if (typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.animate !== 'function') {
  (HTMLElement.prototype as unknown as { animate: () => null }).animate = () => null;
}

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import Editor from './Editor';
import { editorSchema } from './schema';
import { localSelectionRects, selectionRectsFor } from './editorViewOps';

const originals = {
  rootRect: HTMLElement.prototype.getBoundingClientRect,
};

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  root: HTMLElement;
  layer: HTMLElement;
  instance: {
    selectRange?: (from: number, to: number) => void;
    typeText?: (text: string) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  HTMLElement.prototype.getBoundingClientRect = originals.rootRect;
});

function paragraph(text: string): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function makeDoc(...texts: string[]): PMNode {
  return editorSchema.node('doc', null, texts.map((text) => paragraph(text)));
}

function mountEditor(doc: PMNode): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(Editor as never, { target, props: { initialDoc: doc } as never });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  const root = target.querySelector<HTMLElement>('.znote-editor');
  const layer = target.querySelector<HTMLElement>('.znote-local-selection');
  if (!surface || !root || !layer) throw new Error('editor parts not mounted');
  const harness: Harness = {
    target,
    surface,
    root,
    layer,
    instance: instance as never,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

/**
 * Fake layout for selection measurement:
 * - every text node gets one rect per line of text: a 100px-wide column
 *   starting at x=20, line height 24, starting at its block's top;
 * - the block's whole client rect spans the full 600px reading column, so a
 *   line-wide (unclipped) range would return that full width while a tight
 *   range returns only the measured characters' width.
 */
const LINE_HEIGHT = 24;
const CHAR_WIDTH = 8;
const COLUMN_LEFT = 20;
const COLUMN_WIDTH = 600;
const ROOT_TOP = 100;

function installTightTextLayout(h: Harness): { rangesMeasured: string[] } {
  const measured: string[] = [];
  const rootRect = {
    left: 0,
    top: ROOT_TOP,
    right: 800,
    bottom: 900,
    width: 800,
    height: 800,
    x: 0,
    y: ROOT_TOP,
    toJSON: () => ({}),
  } as DOMRect;
  h.root.getBoundingClientRect = () => rootRect;

  const blockTop = (node: Node): number => {
    let el: Element | null =
      node.nodeType === 1 ? (node as Element) : (node.parentElement as Element | null);
    while (el && el.parentElement !== h.surface) el = el.parentElement;
    const blocks = [...h.surface.children];
    const index = el ? blocks.indexOf(el) : 0;
    return ROOT_TOP + 20 + Math.max(0, index) * 80;
  };

  const prototype = Range.prototype as Range & {
    getClientRects?: () => DOMRectList;
    __tightOriginal?: typeof Range.prototype.getClientRects;
  };
  if (prototype.__tightOriginal === undefined) {
    prototype.__tightOriginal = prototype.getClientRects;
  }
  // jsdom has no layout: return one rect per measured text line, width
  // proportional to the measured characters (but never wider than the
  // reading column) so a tight measurement is narrower than a full-column one.
  prototype.getClientRects = function getClientRects(this: Range): DOMRectList {
    const text = this.toString();
    measured.push(text);
    const startNode = this.startContainer;
    const baseTop = blockTop(startNode);
    const width = Math.min(COLUMN_WIDTH, Math.max(1, text.length) * CHAR_WIDTH);
    return [new DOMRect(COLUMN_LEFT, baseTop, width, LINE_HEIGHT)] as unknown as DOMRectList;
  };
  return { rangesMeasured: measured };
}

function restoreRange(): void {
  const prototype = Range.prototype as Range & {
    getClientRects?: () => DOMRectList;
    __tightOriginal?: () => DOMRectList;
  };
  if ('__tightOriginal' in prototype) {
    if (prototype.__tightOriginal === undefined) {
      delete (prototype as { getClientRects?: unknown }).getClientRects;
    } else {
      prototype.getClientRects = prototype.__tightOriginal;
    }
    delete prototype.__tightOriginal;
  }
}

afterEach(() => {
  restoreRange();
});

const mountedViews: Harness[] = [];
beforeEach(() => {
  mountedViews.length = 0;
});

describe('tight selection rects (selectionRectsFor)', () => {
  it('measures each text node on its own so a cross-block selection only covers the selected text', () => {
    const h = mountEditor(makeDoc('first paragraph', 'second'));
    const layout = installTightTextLayout(h);
    // Select from inside block 1 through block 2: doc positions 2..(end of p2).
    const selection = localSelectionRects({
      state: {
        selection: { from: 2, to: 44, empty: false },
        doc: {
          content: { size: 50 },
        },
      } as never,
      domAtPos: (pos: number) => {
        const a = h.surface.querySelectorAll('p')[0].firstChild as Text;
        const b = h.surface.querySelectorAll('p')[1].firstChild as Text;
        if (pos <= 15) return { node: a, offset: Math.min(a.data.length, pos - 1) };
        return { node: b, offset: Math.max(0, Math.min(b.data.length, pos - 17)) };
      },
    } as never, h.root);
    // Each rect is narrower than the full reading column (no trailing blank).
    expect(selection.length).toBeGreaterThan(0);
    for (const rect of selection) {
      expect(rect.width).toBeLessThan(COLUMN_WIDTH);
      expect(rect.left).toBe(COLUMN_LEFT);
      expect(rect.height).toBe(LINE_HEIGHT);
    }
    // Each text node was measured on its own (partial text nodes), never as
    // one whole-range box spanning to the block edge.
    expect(layout.rangesMeasured.some((text) => text.length > 0 && text.length <= 15)).toBe(true);
    expect(layout.rangesMeasured.every((text) => text.length < 25)).toBe(true);
  });

  it('handles backwards selections and returns no rects without layout', () => {
    const h = mountEditor(makeDoc('hello world', 'second line'));
    // Without layout (jsdom default rects are empty): no rects, no throw.
    const empty = localSelectionRects({
      state: { selection: { from: 1, to: 6, empty: false }, doc: { content: { size: 20 } } },
      domAtPos: (pos: number) => ({ node: h.surface.querySelector('p')!.firstChild as Text, offset: pos - 1 }),
    } as never, h.root);
    expect(empty).toEqual([]);

    installTightTextLayout(h);
    const backwards = selectionRectsFor(
      {
        state: { selection: { from: 1, to: 6, empty: false }, doc: { content: { size: 20 } } },
        domAtPos: (pos: number) => ({ node: h.surface.querySelector('p')!.firstChild as Text, offset: pos - 1 }),
      } as never,
      h.root,
      6,
      1,
    );
    expect(backwards.length).toBeGreaterThan(0);
    expect(backwards[0].left).toBe(COLUMN_LEFT);
  });

  it('returns nothing for an empty or invalid range', () => {
    expect(selectionRectsFor(null, undefined, 1, 2)).toEqual([]);
  });

  it('does not include unrelated text or inline code when a selection starts at a mark boundary', () => {
    const codeMark = editorSchema.marks.code.create();
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [
        editorSchema.text('before '),
        editorSchema.text('alpha beta', [codeMark]),
        editorSchema.text(' after'),
      ]),
    ]);
    const h = mountEditor(doc);
    const layout = installTightTextLayout(h);
    // Paragraph content starts at doc pos 1: 'before ' (7), code (10), ' after' (6).
    // Start exactly at the end of the inline code (boundary resolved to the
    // paragraph element by ProseMirror) and end 4 chars into the following text.
    flushSync(() => h.instance.selectRange?.(18, 22));
    expect(layout.rangesMeasured.length).toBeGreaterThan(0);
    // Only the 4 selected characters after the code are measured; the text
    // before it and the whole inline code span are untouched.
    expect(layout.rangesMeasured.every((text) => text.length <= 4)).toBe(true);
    const rects = [...h.layer.querySelectorAll<HTMLElement>('.znote-local-selection-rect')];
    expect(rects).toHaveLength(1);
    expect(rects[0].style.width).not.toBe('600px');
  });
});

describe('local selection overlay in the mounted editor', () => {
  it('disables native spellchecking on the large-document editing surface', () => {
    const h = mountEditor(makeDoc('first line of text'));
    expect(h.surface.spellcheck).toBe(false);
    expect(h.surface.getAttribute('spellcheck')).toBe('false');
  });

  it('renders tight rects for a non-empty selection and hides them for a collapsed caret', () => {
    const h = mountEditor(makeDoc('first line of text', 'second line of text'));
    installTightTextLayout(h);
    flushSync(() => h.instance.selectRange?.(1, 10));
    expect(h.layer.style.display).not.toBe('none');
    const rect = h.layer.querySelector<HTMLElement>('.znote-local-selection-rect');
    expect(rect).not.toBeNull();

    // Collapsed selection → overlay cleared and hidden.
    flushSync(() => h.instance.selectRange?.(3, 3));
    expect(h.layer.querySelectorAll('.znote-local-selection-rect')).toHaveLength(0);
    expect(h.layer.style.display).toBe('none');
  });

  it('does not crash and renders no rects without layout', () => {
    const h = mountEditor(makeDoc('first line', 'second line'));
    // Restore plain jsdom rects (all zero) before any selection.
    restoreRange();
    flushSync(() => h.instance.selectRange?.(1, 4));
    expect(h.layer.querySelectorAll('.znote-local-selection-rect')).toHaveLength(0);
    expect(h.layer.style.display).toBe('none');
  });

  it('clears the overlay when the editor blurs and spends no focus steal', () => {
    const h = mountEditor(makeDoc('first line of text'));
    installTightTextLayout(h);
    flushSync(() => h.instance.selectRange?.(1, 6));
    expect(h.layer.querySelectorAll('.znote-local-selection-rect').length).toBeGreaterThan(0);
    flushSync(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(h.layer.querySelectorAll('.znote-local-selection-rect')).toHaveLength(0);
  });
});

describe('blank-area click lands on the nearest block', () => {
  /**
   * Give the mounted document's top-level blocks deterministic rects, stacked
   * with 12px gaps at 100px intervals (height 88, gap 12).
   */
  function installBlockRects(h: Harness): void {
    h.root.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 800, bottom: 900, width: 800, height: 900, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const blocks = [...h.surface.children] as HTMLElement[];
    blocks.forEach((block, index) => {
      const top = 100 + index * 100;
      block.getBoundingClientRect = () =>
        ({
          left: 40,
          top,
          right: 640,
          bottom: top + 88,
          width: 600,
          height: 88,
          x: 40,
          y: top,
          toJSON: () => ({}),
        }) as DOMRect;
    });
  }

  function clickBlank(h: Harness, x: number, y: number): void {
    flushSync(() => {
      h.surface.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }),
      );
    });
  }

  function selectionPos(h: Harness): { from: number; to: number } | null {
    const selection = window.getSelection();
    if (!selection || !selection.anchorNode) return null;
    // Map the DOM selection back to a document position through the surface.
    const anchor = selection.anchorNode;
    const offset = selection.anchorOffset;
    const text = anchor.nodeType === 3 ? (anchor as Text).data : anchor.textContent ?? '';
    // Find the block the anchor lives in and count text before it.
    let node: Node | null = anchor;
    while (node && node.parentElement !== h.surface) node = node.parentNode;
    const blocks = [...h.surface.children];
    const index = node ? blocks.indexOf(node as Element) : -1;
    let before = 0;
    for (let i = 0; i < index; i += 1) before += (blocks[i].textContent ?? '').length + 2;
    const local = Math.min(offset, text.length);
    return { from: before + 1 + local, to: before + 1 + local };
  }

  it('places the caret at the end of the upper block when clicking the upper half of a gap', () => {
    const h = mountEditor(makeDoc('first block', 'second block'));
    installBlockRects(h);
    // Gap between block 0 (bottom 188) and block 1 (top 200) is 188..200;
    // the upper half is 188..194. Click at y=190, well left of the column.
    clickBlank(h, 10, 190);
    const pos = selectionPos(h);
    expect(pos).not.toBeNull();
    // End of block 0's text: "first block" = 11 chars → doc position 12.
    expect(pos!.from).toBe(12);
  });

  it('places the caret at the start of the lower block when clicking the lower half of a gap', () => {
    const h = mountEditor(makeDoc('first block', 'second block'));
    installBlockRects(h);
    // Lower half is 194..200; click at y=198.
    clickBlank(h, 10, 198);
    const pos = selectionPos(h);
    expect(pos).not.toBeNull();
    // Start of block 1's text: 11 + 2 (block 0 text + boundary) + 1 = 14.
    expect(pos!.from).toBe(14);
  });

  it('places the caret at the start of the first block when clicking above it', () => {
    const h = mountEditor(makeDoc('first block', 'second block'));
    installBlockRects(h);
    clickBlank(h, 10, 20);
    const pos = selectionPos(h);
    expect(pos).not.toBeNull();
    expect(pos!.from).toBe(1);
  });

  it('still places the caret in the trailing empty paragraph when clicking below the last block', () => {
    const h = mountEditor(makeDoc('first block', 'second block'));
    installBlockRects(h);
    // Last real block bottom is 288; the trailing empty paragraph sits at
    // ~289..377; clicking far below (y=500) is real empty space.
    clickBlank(h, 10, 500);
    const pos = selectionPos(h);
    expect(pos).not.toBeNull();
    // Trailing empty paragraph end: doc ends after it. Two paragraphs of 11
    // chars: [p(11)][p(11)][p(0)] content size 26; caret at end of trailing
    // paragraph = 26 (or its inner empty pos, 25/26).
    expect(pos!.from).toBeGreaterThanOrEqual(25);
  });

  it('leaves a click whose target is inside a block untouched (not a blank container)', () => {
    const h = mountEditor(makeDoc('first block', 'second block'));
    installBlockRects(h);
    flushSync(() => h.instance.selectRange?.(2, 2));
    const before = selectionPos(h);
    // A mousedown aimed at a button inside the editor (a non-container
    // target) must not be rewritten to the nearest block edge.
    const button = document.createElement('button');
    button.type = 'button';
    h.root.appendChild(button);
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 45, clientY: 110 });
    flushSync(() => {
      button.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(selectionPos(h)).toEqual(before);
  });
});
