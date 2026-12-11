/**
 * Selection floating toolbar (N95) — pure helpers.
 *
 * Visibility rules and anchor geometry are tested with real states and a stub
 * `EditorView` (only `coordsAtPos` is needed). The mounted-editor behaviour
 * (appears on selection, applies a mark) lives in `editorInteraction.dom.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { EditorState, Selection, TextSelection } from 'prosemirror-state';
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

  it('is false when the selection spans two blocks', () => {
    const base = twoParagraphState();
    // From inside paragraph 1 to inside paragraph 2.
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 2, 10)));
    expect(floatingToolbarVisible(state)).toBe(false);
  });

  it('is false for a non-text selection', () => {
    const base = EditorState.create({ schema: editorSchema, doc: editorSchema.node('doc', null, [editorSchema.node('paragraph', null, [editorSchema.text('hello')])]) });
    const state = base.apply(
      base.tr.setSelection(Selection.near(base.doc.resolve(1))),
    );
    // Collapsed near-selection → still empty → false.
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

describe('floatingToolbarAnchor', () => {
  it('centres above the selection', () => {
    const view = stubView({ left: 100, right: 200, top: 300 });
    const anchor = floatingToolbarAnchor(view, 1, 6, 1024);
    expect(anchor).not.toBeNull();
    // centre = 150 → left = 150 - WIDTH/2
    expect(anchor!.left).toBeCloseTo(150 - FLOATING_WIDTH / 2, 5);
    expect(anchor!.top).toBeCloseTo(300 - FLOATING_HEIGHT - 6, 5);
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

  it('returns null when there is no layout', () => {
    expect(floatingToolbarAnchor(stubView('throw'), 1, 6, 1024)).toBeNull();
  });
});
