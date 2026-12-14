/**
 * Selection floating toolbar (N95) — pure helpers.
 *
 * Visibility rules and anchor geometry are tested with real states and a stub
 * `EditorView` (only `coordsAtPos` is needed). The mounted-editor behaviour
 * (appears on selection, applies a mark) lives in `editorInteraction.dom.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { AllSelection, EditorState, NodeSelection, Selection, TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';

import { editorSchema } from './schema';
import {
  FLOATING_EDGE,
  FLOATING_HEIGHT,
  FLOATING_WIDTH,
  floatingToolbarAnchor,
  floatingToolbarVisible,
} from './floatingToolbar';

/** A doc with two paragraphs. */
function twoParagraphState(): EditorState {
  const doc = editorSchema.node('doc', null, [
    editorSchema.node('paragraph', null, [editorSchema.text('hello')]),
    editorSchema.node('paragraph', null, [editorSchema.text('world')]),
  ]);
  return EditorState.create({ schema: editorSchema, doc });
}

/** Locate the first occurrence of `needle` in a text node's content range. */
function textRange(doc: PMNode, needle: string): { from: number; to: number } {
  let from = -1;
  let to = -1;
  doc.descendants((node, pos) => {
    if (from >= 0) return false;
    if (node.isText && node.text) {
      const index = node.text.indexOf(needle);
      if (index >= 0) {
        from = pos + index;
        to = from + needle.length;
      }
    }
    return true;
  });
  if (from < 0) throw new Error(`text not found: ${needle}`);
  return { from, to };
}

/** Build a state whose selection spans from inside `startText` to inside `endText`. */
function stateWithRange(doc: PMNode, startText: string, endText: string): EditorState {
  const base = EditorState.create({ schema: editorSchema, doc });
  const from = textRange(doc, startText).from;
  const to = textRange(doc, endText).to;
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, from, to)));
}

describe('floatingToolbarVisible', () => {
  it('is true for a non-empty selection inside one text block', () => {
    const base = EditorState.create({ schema: editorSchema, doc: editorSchema.node('doc', null, [editorSchema.node('paragraph', null, [editorSchema.text('hello')])]) });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1, 4)));
    expect(floatingToolbarVisible(state)).toBe(true);
  });

  it('is false for a collapsed caret', () => {
    const base = EditorState.create({ schema: editorSchema, doc: editorSchema.node('doc', null, [editorSchema.node('paragraph', null, [editorSchema.text('hello')])]) });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 2)));
    expect(floatingToolbarVisible(state)).toBe(false);
  });

  it('is true when the selection spans two paragraphs', () => {
    const base = twoParagraphState();
    // From inside paragraph 1 to inside paragraph 2.
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 2, 10)));
    expect(floatingToolbarVisible(state)).toBe(true);
  });

  it('is true when the selection spans list items', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('bullet_list', null, [
        editorSchema.node('list_item', null, [
          editorSchema.node('paragraph', null, [editorSchema.text('one')]),
        ]),
        editorSchema.node('list_item', null, [
          editorSchema.node('paragraph', null, [editorSchema.text('two')]),
        ]),
      ]),
    ]);
    const state = stateWithRange(doc, 'one', 'two');
    expect(floatingToolbarVisible(state)).toBe(true);
  });

  it('is true when the selection spans a paragraph and a heading', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [editorSchema.text('intro')]),
      editorSchema.node('heading', { level: 2 }, [editorSchema.text('title')]),
    ]);
    const state = stateWithRange(doc, 'intro', 'title');
    expect(floatingToolbarVisible(state)).toBe(true);
  });

  it('is true for a selection inside a single table cell', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('table', null, [
        editorSchema.node('table_row', null, [
          editorSchema.node('table_header', null, [
            editorSchema.node('paragraph', null, [editorSchema.text('A')]),
          ]),
          editorSchema.node('table_header', null, [
            editorSchema.node('paragraph', null, [editorSchema.text('B')]),
          ]),
        ]),
        editorSchema.node('table_row', null, [
          editorSchema.node('table_cell', null, [
            editorSchema.node('paragraph', null, [editorSchema.text('C')]),
          ]),
          editorSchema.node('table_cell', null, [
            editorSchema.node('paragraph', null, [editorSchema.text('D')]),
          ]),
        ]),
      ]),
    ]);
    const base = EditorState.create({ schema: editorSchema, doc });
    const range = textRange(doc, 'C');
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, range.from, range.to)));
    expect(floatingToolbarVisible(state)).toBe(true);
  });

  it('is true when the selection spans table cells', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('table', null, [
        editorSchema.node('table_row', null, [
          editorSchema.node('table_header', null, [
            editorSchema.node('paragraph', null, [editorSchema.text('A')]),
          ]),
          editorSchema.node('table_header', null, [
            editorSchema.node('paragraph', null, [editorSchema.text('B')]),
          ]),
        ]),
        editorSchema.node('table_row', null, [
          editorSchema.node('table_cell', null, [
            editorSchema.node('paragraph', null, [editorSchema.text('C')]),
          ]),
          editorSchema.node('table_cell', null, [
            editorSchema.node('paragraph', null, [editorSchema.text('D')]),
          ]),
        ]),
      ]),
    ]);
    const state = stateWithRange(doc, 'A', 'D');
    expect(floatingToolbarVisible(state)).toBe(true);
  });

  it('is false for a collapsed near-selection', () => {
    const base = EditorState.create({ schema: editorSchema, doc: editorSchema.node('doc', null, [editorSchema.node('paragraph', null, [editorSchema.text('hello')])]) });
    const state = base.apply(
      base.tr.setSelection(Selection.near(base.doc.resolve(1))),
    );
    // Collapsed near-selection → still empty → false.
    expect(floatingToolbarVisible(state)).toBe(false);
  });

  it('is false for a NodeSelection', () => {
    const base = EditorState.create({
      schema: editorSchema,
      doc: editorSchema.node('doc', null, [
        editorSchema.node('paragraph', null, [editorSchema.text('hello')]),
        editorSchema.node('hr'),
        editorSchema.node('paragraph', null, [editorSchema.text('world')]),
      ]),
    });
    // The hr sits right after the first paragraph (node size 7).
    const state = base.apply(base.tr.setSelection(NodeSelection.create(base.doc, 7)));
    expect(state.selection).toBeInstanceOf(NodeSelection);
    expect(floatingToolbarVisible(state)).toBe(false);
  });

  it('is false for AllSelection', () => {
    const base = twoParagraphState();
    const state = base.apply(base.tr.setSelection(new AllSelection(base.doc)));
    expect(floatingToolbarVisible(state)).toBe(false);
  });

  it('is false when a text-range endpoint sits at the document boundary', () => {
    const base = twoParagraphState();
    // Position 0 resolved its parent to `doc`, not a textblock.
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 0, 5)));
    expect(floatingToolbarVisible(state)).toBe(false);
  });
});

/** A stub view: `coordsAtPos` returns a fixed rect. */
function stubView(rect: { left: number; right: number; top: number } | 'throw'): EditorView {
  return {
    coordsAtPos() {
      if (rect === 'throw') throw new Error('no layout');
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.top + 20 };
    },
  } as unknown as EditorView;
}

type StubRect = { left: number; right: number; top: number; bottom?: number };

/** A stub view whose `coordsAtPos` returns a per-position rect. */
function stubViewAt(rects: Record<number, StubRect>): EditorView {
  return {
    coordsAtPos(pos: number) {
      const rect = rects[pos];
      if (!rect) throw new Error(`no rect for ${pos}`);
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom ?? rect.top + 20,
      };
    },
  } as unknown as EditorView;
}

describe('floatingToolbarAnchor', () => {
  it('centres above the selection', () => {
    const view = stubView({ left: 100, right: 200, top: 300 });
    const anchor = floatingToolbarAnchor(view, 1, 6, 1024);
    expect(anchor).not.toBeNull();
    // centre = 150 → left = 150 - WIDTH/2
    expect(anchor!.left).toBeCloseTo(150 - FLOATING_WIDTH / 2, 5);
    expect(anchor!.top).toBeCloseTo(300 - FLOATING_HEIGHT - 6, 5);
  });

  it('centres above the first line for a multi-line selection', () => {
    // Selection starts at x=100..180 on line 1 and ends at x=400..560 on line 2.
    const view = stubViewAt({
      1: { left: 100, right: 180, top: 200 },
      20: { left: 400, right: 560, top: 240 },
    });
    const anchor = floatingToolbarAnchor(view, 1, 20, 1024);
    expect(anchor).not.toBeNull();
    // First-line centre = 140; the long second line must not pull it away.
    expect(anchor!.left).toBeCloseTo((100 + 180) / 2 - FLOATING_WIDTH / 2, 5);
    expect(anchor!.top).toBeCloseTo(200 - FLOATING_HEIGHT - 6, 5);
  });

  it('ignores a shorter final line in another column', () => {
    const view = stubViewAt({
      1: { left: 300, right: 420, top: 200 },
      20: { left: 40, right: 70, top: 240 },
    });
    const anchor = floatingToolbarAnchor(view, 1, 20, 1024);
    expect(anchor!.left).toBeCloseTo((300 + 420) / 2 - FLOATING_WIDTH / 2, 5);
  });

  it('uses the first line when endpoint rect heights differ', () => {
    const view = stubViewAt({
      1: { left: 100, right: 180, top: 200, bottom: 220 },
      20: { left: 10, right: 60, top: 200, bottom: 236 },
    });
    const anchor = floatingToolbarAnchor(view, 1, 20, 1024);
    expect(anchor!.left).toBeCloseTo((100 + 180) / 2 - FLOATING_WIDTH / 2, 5);
    expect(anchor!.top).toBeCloseTo(200 - FLOATING_HEIGHT - 6, 5);
  });

  it('clamps to the left edge on a narrow window', () => {
    const view = stubView({ left: 2, right: 6, top: 100 });
    const anchor = floatingToolbarAnchor(view, 1, 2, 320);
    expect(anchor!.left).toBe(FLOATING_EDGE);
  });

  it('clamps to the right edge on a narrow window', () => {
    const view = stubView({ left: 310, right: 318, top: 100 });
    const anchor = floatingToolbarAnchor(view, 1, 2, 320);
    expect(anchor!.left).toBe(320 - FLOATING_WIDTH - FLOATING_EDGE);
  });

  it('still clamps a multi-line selection anchored on the first line', () => {
    // First line is at the right edge; second line is far left.
    const view = stubViewAt({
      1: { left: 310, right: 318, top: 100 },
      20: { left: 2, right: 20, top: 140 },
    });
    const anchor = floatingToolbarAnchor(view, 1, 20, 320);
    expect(anchor!.left).toBe(320 - FLOATING_WIDTH - FLOATING_EDGE);
  });

  it('returns null when there is no layout', () => {
    expect(floatingToolbarAnchor(stubView('throw'), 1, 6, 1024)).toBeNull();
  });
});
