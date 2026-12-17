import { describe, expect, it, vi } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import { buildKeymap, REQUIRED_KEYMAP_KEYS } from './commands/keymap';
import { cellTextPosition } from './commands/table';

function p(text: string): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function paragraphDoc(text: string): PMNode {
  return editorSchema.node('doc', null, [p(text)]);
}

function stateOf(doc: PMNode, from: number, to = from): EditorState {
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, from, to)));
}

function applyCommand(
  key: string,
  state: EditorState,
  handlers = {},
): EditorState | null {
  const keymap = buildKeymap(editorSchema, handlers);
  let next: EditorState | null = null;
  const handled = keymap[key](state, (tr) => {
    next = state.apply(tr);
  });
  return handled ? next ?? state : null;
}

describe('extended shortcuts', () => {
  it('lists and binds the new formatting, heading, find and block-move shortcuts', () => {
    for (const key of [
      'Mod-e',
      'Mod-f',
      'Mod-h',
      'Mod-Alt-0',
      'Mod-Alt-1',
      'Mod-Alt-6',
      'Alt-ArrowUp',
      'Alt-ArrowDown',
    ]) {
      expect(REQUIRED_KEYMAP_KEYS).toContain(key);
    }
    const state = stateOf(paragraphDoc('abc'), 1, 4);
    const coded = applyCommand('Mod-e', state)!;
    expect(coded.doc.firstChild?.firstChild?.marks.map((m) => m.type.name)).toEqual(['code']);
  });

  it('switches paragraphs and headings with Ctrl/Cmd+Alt+0..6', () => {
    const fromParagraph = stateOf(paragraphDoc('title'), 2);
    const h2 = applyCommand('Mod-Alt-2', fromParagraph)!;
    expect(h2.doc.firstChild?.type.name).toBe('heading');
    expect(h2.doc.firstChild?.attrs.level).toBe(2);
    const h6 = applyCommand('Mod-Alt-6', h2)!;
    expect(h6.doc.firstChild?.attrs.level).toBe(6);
    const back = applyCommand('Mod-Alt-0', h6)!;
    expect(back.doc.firstChild?.type.name).toBe('paragraph');
  });

  it('calls the find and replace host hooks and consumes the key', () => {
    const onFind = vi.fn();
    const onReplace = vi.fn();
    const state = stateOf(paragraphDoc('abc'), 1);
    const keymap = buildKeymap(editorSchema, { onFind, onReplace });
    let dispatched = false;
    expect(keymap['Mod-f'](state, () => { dispatched = true; })).toBe(true);
    expect(onFind).toHaveBeenCalledTimes(1);
    expect(dispatched).toBe(false);
    expect(keymap['Mod-h'](state, () => {})).toBe(true);
    expect(onReplace).toHaveBeenCalledTimes(1);
    // Without a host hook the command declines so the key falls through.
    const bare = buildKeymap(editorSchema);
    expect(bare['Mod-f'](state, () => {})).toBe(false);
  });

  it('moves the current block up and down with Alt+Arrow keys', () => {
    const doc = editorSchema.node('doc', null, [p('one'), p('two')]);
    const state = stateOf(doc, 6); // inside "two"
    const up = applyCommand('Alt-ArrowUp', state)!;
    expect(up.doc.child(0).textContent).toBe('two');
    expect(up.doc.child(1).textContent).toBe('one');
    const down = applyCommand('Alt-ArrowDown', up)!;
    expect(down.doc.child(0).textContent).toBe('one');
    expect(down.doc.child(1).textContent).toBe('two');
  });

  it('routes Tab and Shift-Tab to table cell navigation outside lists', () => {
    const headers = editorSchema.node('table_row', null, [
      editorSchema.node('table_header', null, [p('A')]),
      editorSchema.node('table_header', null, [p('B')]),
    ]);
    const body = editorSchema.node('table_row', null, [
      editorSchema.node('table_cell', null, [p('1')]),
      editorSchema.node('table_cell', null, [p('2')]),
    ]);
    const table = editorSchema.node('table', null, [headers, body]);
    const doc = editorSchema.node('doc', null, [table]);
    const start = stateOf(doc, cellTextPosition(0, table, 0, 0));
    const next = applyCommand('Tab', start)!;
    expect(next.selection.from).toBe(cellTextPosition(0, table, 0, 1));
    const prev = applyCommand('Shift-Tab', next)!;
    expect(prev.selection.from).toBe(cellTextPosition(0, table, 0, 0));
  });
});
