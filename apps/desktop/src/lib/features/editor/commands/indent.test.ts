import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { editorSchema } from '../schema';
import {
  indentBlock,
  indentUnavailableReason,
  outdentBlock,
  outdentUnavailableReason,
  selectionInsideList,
} from './indent';

function paragraph(text: string): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}
function listItem(...blocks: PMNode[]): PMNode {
  return editorSchema.node('list_item', null, blocks);
}
function taskItem(text: string, checked = false): PMNode {
  return editorSchema.node('task_item', { checked }, [paragraph(text)]);
}
function bullet(...items: PMNode[]): PMNode {
  return editorSchema.node('bullet_list', null, items);
}
function ordered(...items: PMNode[]): PMNode {
  return editorSchema.node('ordered_list', null, items);
}
function taskList(...items: PMNode[]): PMNode {
  return editorSchema.node('task_list', null, items);
}
function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}
function textPos(root: PMNode, needle: string): number {
  let found = -1;
  root.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.isText && node.text?.includes(needle)) found = pos + node.text.indexOf(needle);
    return true;
  });
  if (found < 0) throw new Error(`text not found: ${needle}`);
  return found;
}
function stateAt(root: PMNode, from: number, to = from): EditorState {
  const base = EditorState.create({ schema: editorSchema, doc: root });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, from, to)));
}
function capture(command: Command, state: EditorState): { ok: boolean; tr?: Transaction } {
  let tr: Transaction | undefined;
  const ok = command(state, (next) => {
    tr = next;
  });
  return { ok, tr };
}

describe('list indent commands', () => {
  it('is unavailable outside a list', () => {
    const root = doc(paragraph('hello'));
    const state = stateAt(root, 2);
    expect(selectionInsideList(state, editorSchema)).toBe(false);
    expect(indentBlock(editorSchema)(state)).toBe(false);
    expect(outdentBlock(editorSchema)(state)).toBe(false);
    expect(indentUnavailableReason(state, editorSchema)).toBe('仅在列表中可用');
    expect(outdentUnavailableReason(state, editorSchema)).toBe('仅在列表中可用');
  });

  it('sinks and lifts a list item through its list level', () => {
    const root = doc(bullet(listItem(paragraph('one')), listItem(paragraph('two'))));
    const state = stateAt(root, textPos(root, 'two'));
    expect(selectionInsideList(state, editorSchema)).toBe(true);

    const indented = capture(indentBlock(editorSchema), state);
    expect(indented.ok).toBe(true);
    const outer = indented.tr!.doc.firstChild!;
    expect(outer.childCount).toBe(1);
    const firstItem = outer.child(0);
    const nested = firstItem.child(firstItem.childCount - 1);
    expect(nested.type.name).toBe('bullet_list');
    expect(nested.textContent).toBe('two');
    expect(() => indented.tr!.doc.check()).not.toThrow();

    const nestedState = state.apply(indented.tr!);
    const outdented = capture(outdentBlock(editorSchema), nestedState);
    expect(outdented.ok).toBe(true);
    expect(outdented.tr!.doc.firstChild?.childCount).toBe(2);
    expect(outdented.tr!.doc.textContent).toBe('onetwo');
    expect(() => outdented.tr!.doc.check()).not.toThrow();
  });

  it('refuses to indent the first item when it has no previous sibling', () => {
    const root = doc(bullet(listItem(paragraph('only'))));
    const state = stateAt(root, textPos(root, 'only'));
    expect(indentBlock(editorSchema)(state)).toBe(false);
    expect(selectionInsideList(state, editorSchema)).toBe(true);
    expect(indentUnavailableReason(state, editorSchema)).toBe('第一项无法缩进');
    expect(indentUnavailableReason(stateAt(doc(paragraph('x')), 1), editorSchema)).toBe(
      '仅在列表中可用',
    );
  });

  it('sinks the remaining items under the first one when the selection starts there', () => {
    const root = doc(
      bullet(listItem(paragraph('one')), listItem(paragraph('two')), listItem(paragraph('three'))),
    );
    const state = stateAt(root, textPos(root, 'one'), textPos(root, 'two'));
    const { ok, tr } = capture(indentBlock(editorSchema), state);
    expect(ok).toBe(true);
    const list = tr!.doc.firstChild!;
    expect(list.childCount).toBe(2);
    const first = list.child(0);
    expect(first.childCount).toBe(2);
    const nested = first.child(1);
    expect(nested.type.name).toBe('bullet_list');
    expect(nested.childCount).toBe(1);
    expect(nested.textContent).toBe('two');
    expect(list.child(1).textContent).toBe('three');
    expect(() => tr!.doc.check()).not.toThrow();
    expect(tr!.selection.from).toBeGreaterThanOrEqual(0);
  });

  it('keeps every non-first selected item sinking as siblings', () => {
    const root = doc(
      bullet(listItem(paragraph('one')), listItem(paragraph('two')), listItem(paragraph('three'))),
    );
    const state = stateAt(root, textPos(root, 'two'), textPos(root, 'three'));
    const { ok, tr } = capture(indentBlock(editorSchema), state);
    expect(ok).toBe(true);
    const list = tr!.doc.firstChild!;
    expect(list.childCount).toBe(1);
    const nested = list.child(0).child(1);
    expect(nested.type.name).toBe('bullet_list');
    expect(nested.childCount).toBe(2);
    expect(nested.textContent).toBe('twothree');
    expect(() => tr!.doc.check()).not.toThrow();
  });

  it('indents ordered list items with the same structure', () => {
    const root = doc(ordered(listItem(paragraph('one')), listItem(paragraph('two'))));
    const state = stateAt(root, textPos(root, 'two'));
    const { ok, tr } = capture(indentBlock(editorSchema), state);
    expect(ok).toBe(true);
    const outer = tr!.doc.firstChild!;
    expect(outer.type.name).toBe('ordered_list');
    const nested = outer.child(0).lastChild!;
    expect(nested.type.name).toBe('ordered_list');
    expect(nested.textContent).toBe('two');
    const out = capture(outdentBlock(editorSchema), state.apply(tr!));
    expect(out.ok).toBe(true);
    expect(out.tr!.doc.firstChild?.childCount).toBe(2);
  });

  it('indents and outdents task items inside a task list', () => {
    const root = doc(taskList(taskItem('one'), taskItem('two', true)));
    const state = stateAt(root, textPos(root, 'two'));
    const { ok, tr } = capture(indentBlock(editorSchema), state);
    expect(ok).toBe(true);
    const outer = tr!.doc.firstChild!;
    expect(outer.type.name).toBe('task_list');
    expect(outer.childCount).toBe(1);
    const nested = outer.child(0).lastChild!;
    expect(nested.type.name).toBe('task_list');
    expect(nested.firstChild?.type.name).toBe('task_item');
    expect(nested.firstChild?.attrs.checked).toBe(true);
    expect(nested.textContent).toBe('two');
    expect(() => tr!.doc.check()).not.toThrow();

    const out = capture(outdentBlock(editorSchema), state.apply(tr!));
    expect(out.ok).toBe(true);
    expect(out.tr!.doc.firstChild?.childCount).toBe(2);
    expect(out.tr!.doc.firstChild?.child(1).attrs.checked).toBe(true);
    expect(() => out.tr!.doc.check()).not.toThrow();
  });

  it('lifts a top-level list item out of the list', () => {
    const root = doc(bullet(listItem(paragraph('only'))));
    const state = stateAt(root, textPos(root, 'only'));
    const { ok, tr } = capture(outdentBlock(editorSchema), state);
    expect(ok).toBe(true);
    expect(tr!.doc.firstChild?.type.name).toBe('paragraph');
    expect(tr!.doc.textContent).toBe('only');
  });

  it('does not indent code blocks outside lists', () => {
    const root = doc(editorSchema.node('code_block', null, [editorSchema.text('code')]));
    const state = stateAt(root, 2);
    expect(indentBlock(editorSchema)(state)).toBe(false);
    expect(outdentBlock(editorSchema)(state)).toBe(false);
    expect(indentUnavailableReason(state, editorSchema)).toBe('仅在列表中可用');
  });
});
