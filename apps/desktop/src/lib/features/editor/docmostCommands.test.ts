import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import {
  calloutAtSelection,
  insertDetails,
  setCalloutType,
  toggleCallout,
} from './commands/block';
import { buildBlockTransform } from './blockTransform';

function capture(command: Command, state: EditorState): { ok: boolean; tr?: Transaction } {
  let tr: Transaction | undefined;
  const ok = command(state, (transaction) => {
    tr = transaction;
  });
  return { ok, tr };
}

function paragraph(text = ''): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function stateOf(doc: PMNode, from: number, to = from): EditorState {
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, from, to)));
}

function callout(type: string, ...blocks: PMNode[]): PMNode {
  return editorSchema.node('callout', { type }, blocks);
}

function docOf(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

describe('toggleCallout', () => {
  it('wraps the current paragraph in an info callout', () => {
    const state = stateOf(docOf(paragraph('hello')), 3);
    const { ok, tr } = capture(toggleCallout(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    expect(() => next.doc.check()).not.toThrow();
    const first = next.doc.firstChild!;
    expect(first.type.name).toBe('callout');
    expect(first.attrs.type).toBe('info');
    expect(first.textContent).toBe('hello');
    expect(next.selection.$from.parent.type.name).toBe('paragraph');
  });

  it('wraps a multi-block selection and lifts the callout on a second invocation', () => {
    const doc = docOf(paragraph('one'), paragraph('two'));
    const state = stateOf(doc, 1, doc.content.size - 1);
    const wrapped = capture(toggleCallout(editorSchema), state);
    expect(wrapped.ok).toBe(true);
    const afterWrap = state.apply(wrapped.tr!);
    expect(() => afterWrap.doc.check()).not.toThrow();
    expect(afterWrap.doc.childCount).toBe(1);
    expect(afterWrap.doc.firstChild!.type.name).toBe('callout');
    expect(afterWrap.doc.firstChild!.childCount).toBe(2);

    const lifted = capture(toggleCallout(editorSchema), afterWrap);
    expect(lifted.ok).toBe(true);
    const afterLift = afterWrap.apply(lifted.tr!);
    expect(() => afterLift.doc.check()).not.toThrow();
    expect(afterLift.doc.childCount).toBe(2);
    expect(afterLift.doc.textContent).toBe('onetwo');
    expect(afterLift.selection.from).toBeGreaterThanOrEqual(0);
  });

  it('unwraps an existing callout while preserving all of its content', () => {
    const doc = docOf(callout('note', paragraph('第一段'), paragraph('第二段')));
    const state = stateOf(doc, 4);
    expect(calloutAtSelection(state, editorSchema)?.node.attrs.type).toBe('note');
    const { ok, tr } = capture(toggleCallout(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.firstChild!.type.name).toBe('paragraph');
    expect(next.doc.textContent).toBe('第一段第二段');
    expect(next.selection.$from.parent.type.name).toBe('paragraph');
  });
});

describe('setCalloutType', () => {
  it('changes the surrounding callout type without touching its content', () => {
    const doc = docOf(callout('info', paragraph('内容')));
    const state = stateOf(doc, 3);
    const { ok, tr } = capture(setCalloutType(editorSchema, 'warning'), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    expect(next.doc.firstChild!.attrs.type).toBe('warning');
    expect(next.doc.textContent).toBe('内容');
    expect(next.doc.firstChild!.firstChild!.type.name).toBe('paragraph');
  });

  it('returns false outside a callout', () => {
    const state = stateOf(docOf(paragraph('plain')), 2);
    expect(setCalloutType(editorSchema, 'danger')(state)).toBe(false);
  });
});

describe('insertDetails', () => {
  it('replaces an empty paragraph with a details block and puts the caret in the summary', () => {
    const state = stateOf(docOf(paragraph('')), 1);
    const { ok, tr } = capture(insertDetails(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    expect(() => next.doc.check()).not.toThrow();
    const node = next.doc.firstChild!;
    expect(node.type.name).toBe('details');
    expect(node.attrs.open).toBe(true);
    expect(node.child(0).type.name).toBe('details_summary');
    expect(node.child(0).content.size).toBe(0);
    expect(node.child(1).type.name).toBe('details_content');
    expect(node.child(1).firstChild!.type.name).toBe('paragraph');
    expect(next.selection.$from.parent.type.name).toBe('details_summary');
  });

  it('moves the selected paragraph text into the body and leaves the summary empty', () => {
    const state = stateOf(docOf(paragraph('正文')), 2);
    const { ok, tr } = capture(insertDetails(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    const node = next.doc.firstChild!;
    expect(node.type.name).toBe('details');
    expect(node.child(0).textContent).toBe('');
    expect(node.child(1).textContent).toBe('正文');
    expect(next.selection.$from.parent.type.name).toBe('details_summary');
  });

  it('moves a multi-block selection into the details body', () => {
    const doc = docOf(paragraph('one'), paragraph('two'));
    const state = stateOf(doc, 1, doc.content.size - 1);
    const { ok, tr } = capture(insertDetails(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    expect(next.doc.childCount).toBe(1);
    expect(next.doc.firstChild!.type.name).toBe('details');
    expect(next.doc.firstChild!.child(1).childCount).toBe(2);
    expect(next.doc.firstChild!.child(1).textContent).toBe('onetwo');
  });
});

describe('blockTransform callout/details targets', () => {
  function slashState(): EditorState {
    const state = stateOf(docOf(paragraph('/')), 2);
    return state;
  }

  it('builds a callout around an empty paragraph', () => {
    const state = slashState();
    const tr = buildBlockTransform(state, 1, 2, 'callout', editorSchema);
    expect(tr).not.toBeNull();
    const next = state.apply(tr!);
    expect(() => next.doc.check()).not.toThrow();
    expect(next.doc.firstChild!.type.name).toBe('callout');
    expect(next.doc.firstChild!.attrs.type).toBe('info');
    expect(next.doc.firstChild!.textContent).toBe('');
    expect(next.selection.$from.parent.type.name).toBe('paragraph');
    expect(next.selection.$from.node(-1).type.name).toBe('callout');
  });

  it('builds a details block with the caret in the summary', () => {
    const state = slashState();
    const tr = buildBlockTransform(state, 1, 2, 'details', editorSchema);
    expect(tr).not.toBeNull();
    const next = state.apply(tr!);
    expect(() => next.doc.check()).not.toThrow();
    const node = next.doc.firstChild!;
    expect(node.type.name).toBe('details');
    expect(node.attrs.open).toBe(true);
    expect(node.child(0).type.name).toBe('details_summary');
    expect(node.child(1).firstChild!.type.name).toBe('paragraph');
    expect(next.selection.$from.parent.type.name).toBe('details_summary');
  });
});
