/**
 * Editor context-menu model — pure helpers.
 *
 * Covers the menu structure (groups, labels, icons, shortcuts), checked and
 * disabled states, the table group's presence and TABLE_COMMANDS reuse,
 * keyboard stepping over disabled rows, key mapping and viewport clamping.
 * Mounted-editor behaviour lives in `editorContextMenu.dom.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';

import { editorSchema } from './schema';
import {
  buildEditorContextMenu,
  clampContextMenuPosition,
  contextMenuDisabledForSelection,
  contextMenuKeyAction,
  firstEnabledItemIndex,
  flattenEditorContextMenu,
  nextEnabledItemIndex,
  type EditorContextMenuCommand,
  type EditorContextMenuItem,
} from './contextMenu';
import { TABLE_COMMANDS } from './tableBar';

function flat(active: Record<string, boolean> = {}, disabled = {}, inTable = false) {
  return flattenEditorContextMenu(buildEditorContextMenu(active, disabled, { inTable }));
}

describe('buildEditorContextMenu', () => {
  it('groups the toolbar commands in the documented order', () => {
    const groups = buildEditorContextMenu();
    expect(groups.map((group) => group.id)).toEqual([
      'edit',
      'heading',
      'mark',
      'block',
      'list',
      'insert',
    ]);
    expect(groups.map((group) => group.label)).toEqual([
      '编辑',
      '标题',
      '文字样式',
      '块',
      '列表',
      '插入',
    ]);
    expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([
      ['undo', 'redo'],
      ['h1', 'h2', 'h3'],
      ['bold', 'italic', 'strike', 'code'],
      ['codeblock', 'quote'],
      ['ordered', 'bullet', 'task'],
      ['table', 'hr', 'link', 'attachment'],
    ]);
  });

  it('gives every row a label and an icon from the shared icon set', () => {
    const items = flat();
    expect(items).toHaveLength(18);
    for (const item of items) {
      expect(item.label.length).toBeGreaterThan(0);
      expect(item.icon.length).toBeGreaterThan(0);
    }
    const byId = new Map(items.map((item) => [item.id, item]));
    expect(byId.get('code')?.icon).toBe('inlinecode');
    expect(byId.get('quote')?.icon).toBe('quote');
    expect(byId.get('codeblock')?.icon).toBe('codeblock');
    expect(byId.get('attachment')?.icon).toBe('attachment');
    expect(byId.get('link')?.label).toBe('链接…');
  });

  it('includes keyboard shortcut hints on the rows that have them', () => {
    const shortcuts = Object.fromEntries(
      flat()
        .filter((item) => item.shortcut !== undefined)
        .map((item) => [item.id, item.shortcut]),
    );
    expect(shortcuts).toEqual({
      undo: 'Ctrl+Z',
      redo: 'Ctrl+Shift+Z',
      bold: 'Ctrl+B',
      italic: 'Ctrl+I',
      strike: 'Ctrl+U',
      link: 'Ctrl+K',
    });
  });

  it('marks headings, marks, blocks, lists and link as checkable with checked state', () => {
    const items = flat({
      h2: true,
      bold: true,
      task: true,
      blockquote: true,
      link: true,
      code: true,
      codeblock: true,
      ordered: true,
      bullet: true,
      italic: true,
      strike: true,
    });
    const byId = new Map(items.map((item) => [item.id, item]));

    for (const id of [
      'h1',
      'h2',
      'h3',
      'bold',
      'italic',
      'strike',
      'code',
      'codeblock',
      'quote',
      'ordered',
      'bullet',
      'task',
      'link',
    ] as const) {
      expect(byId.get(id)?.checkable).toBe(true);
    }
    for (const id of ['undo', 'redo', 'table', 'hr', 'attachment'] as const) {
      expect(byId.get(id)?.checkable).toBeUndefined();
      expect(byId.get(id)?.checked).toBeUndefined();
    }

    expect(byId.get('h2')?.checked).toBe(true);
    expect(byId.get('h1')?.checked).toBe(false);
    expect(byId.get('h3')?.checked).toBe(false);
    expect(byId.get('bold')?.checked).toBe(true);
    expect(byId.get('quote')?.checked).toBe(true); // active map uses `blockquote`
    expect(byId.get('task')?.checked).toBe(true);
    expect(byId.get('link')?.checked).toBe(true);
  });

  it('marks disabled commands with the given reason and leaves others enabled', () => {
    const items = flat({}, { link: '跨段落选区暂不支持添加链接' });
    const link = items.find((item) => item.id === 'link');
    expect(link?.disabled).toBe(true);
    expect(link?.disabledReason).toBe('跨段落选区暂不支持添加链接');
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(['link']);
  });

  it('prepends the full table group only when inside a table', () => {
    const withoutTable = buildEditorContextMenu();
    expect(withoutTable.some((group) => group.id === 'table')).toBe(false);
    expect(flat({}, {}, false).some((item) => item.id === 'insert-row-below')).toBe(false);

    const withTable = buildEditorContextMenu({}, {}, { inTable: true });
    expect(withTable[0].id).toBe('table');
    expect(withTable[0].label).toBe('表格');
    expect(withTable.map((group) => group.id)).toEqual([
      'table',
      'edit',
      'heading',
      'mark',
      'block',
      'list',
      'insert',
    ]);
    expect(withTable[0].items.map((item) => item.id)).toEqual(
      TABLE_COMMANDS.map((cmd) => cmd.id),
    );
    expect(withTable[0].items.map((item) => item.label)).toEqual([
      '上方插行',
      '下方插行',
      '左侧插列',
      '右侧插列',
      '删除行',
      '删除列',
      '删除表格',
    ]);
    const danger = withTable[0].items.filter((item) => item.danger).map((item) => item.id);
    expect(danger).toEqual(['delete-table']);
    for (const item of withTable[0].items) {
      expect(item.icon.length).toBeGreaterThan(0);
      expect(item.checkable).toBeUndefined();
    }
  });
});

describe('contextMenuDisabledForSelection', () => {
  function docWithTexts(...texts: string[]) {
    return editorSchema.node(
      'doc',
      null,
      texts.map((text) => editorSchema.node('paragraph', null, [editorSchema.text(text)])),
    );
  }

  it('disables the link row for a cross-paragraph selection', () => {
    const doc = docWithTexts('first line', 'second line');
    const base = EditorState.create({ schema: editorSchema, doc });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1, 18)));
    expect(contextMenuDisabledForSelection(state.selection)).toEqual({
      link: '跨段落选区暂不支持添加链接',
    });
  });

  it('keeps link enabled for a selection inside one block and for a caret', () => {
    const doc = docWithTexts('hello');
    const base = EditorState.create({ schema: editorSchema, doc });
    const range = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1, 6)));
    expect(contextMenuDisabledForSelection(range.selection)).toEqual({});
    expect(contextMenuDisabledForSelection(base.selection)).toEqual({});
  });
});

describe('keyboard navigation helpers', () => {
  function row(id: EditorContextMenuCommand, disabled = false): EditorContextMenuItem {
    return { id, label: id, icon: 'more', disabled };
  }

  it('finds the first enabled row', () => {
    expect(firstEnabledItemIndex([row('undo', true), row('redo'), row('bold')])).toBe(1);
    expect(firstEnabledItemIndex([row('undo', true)])).toBe(-1);
    expect(firstEnabledItemIndex([])).toBe(-1);
  });

  it('steps over disabled rows and wraps in both directions', () => {
    const items = [row('undo'), row('redo', true), row('bold', true), row('italic')];
    expect(nextEnabledItemIndex(items, 0, 1)).toBe(3);
    expect(nextEnabledItemIndex(items, 3, 1)).toBe(0);
    expect(nextEnabledItemIndex(items, 0, -1)).toBe(3);
    expect(nextEnabledItemIndex(items, 3, -1)).toBe(0);
    // Starting from nothing lands on the top (down) or bottom (up).
    expect(nextEnabledItemIndex(items, -1, 1)).toBe(0);
    expect(nextEnabledItemIndex(items, -1, -1)).toBe(3);
  });

  it('returns the current index when every row is disabled or the menu is empty', () => {
    const allDisabled = [row('undo', true), row('redo', true)];
    expect(nextEnabledItemIndex(allDisabled, 0, 1)).toBe(0);
    expect(nextEnabledItemIndex([], -1, 1)).toBe(-1);
  });

  it('maps keys to menu actions, including Tab as close', () => {
    expect(contextMenuKeyAction('ArrowDown')).toBe('next');
    expect(contextMenuKeyAction('ArrowUp')).toBe('prev');
    expect(contextMenuKeyAction('Enter')).toBe('activate');
    expect(contextMenuKeyAction(' ')).toBe('activate');
    expect(contextMenuKeyAction('Escape')).toBe('close');
    expect(contextMenuKeyAction('Tab')).toBe('close');
    expect(contextMenuKeyAction('a')).toBe('none');
  });
});

describe('clampContextMenuPosition', () => {
  it('keeps a menu that fits inside the viewport at the pointer', () => {
    expect(clampContextMenuPosition(40, 60, 220, 300, 1024, 768)).toEqual({ left: 40, top: 60 });
  });

  it('clamps near the right and bottom edges', () => {
    expect(clampContextMenuPosition(1000, 700, 220, 300, 1024, 768)).toEqual({
      left: 1024 - 220 - 4,
      top: 768 - 300 - 4,
    });
  });

  it('pins to the margin when coordinates are negative or the menu is too large', () => {
    expect(clampContextMenuPosition(-20, -10, 220, 300, 1024, 768)).toEqual({ left: 4, top: 4 });
    expect(clampContextMenuPosition(100, 100, 1200, 900, 1024, 768)).toEqual({ left: 4, top: 4 });
    expect(clampContextMenuPosition(0, 0, 220, 300, 1024, 768, 8)).toEqual({ left: 8, top: 8 });
  });
});
