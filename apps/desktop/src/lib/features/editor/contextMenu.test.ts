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
  EDITOR_CONTEXT_MENU_FALLBACK_HEIGHT,
  EDITOR_CONTEXT_MENU_TOOLTIP_EDGE,
  EDITOR_CONTEXT_MENU_WIDTH,
  buildEditorContextMenu,
  calloutTypeFromCommand,
  clampContextMenuPosition,
  contextMenuItemName,
  contextMenuItemTooltip,
  contextMenuDisabledForSelection,
  contextMenuKeyAction,
  firstEnabledItemIndex,
  flattenEditorContextMenu,
  moveContextMenuFocus,
  nextEnabledItemIndex,
  placeContextMenuTooltip,
  placeContextMenuTooltipBeside,
  type EditorContextMenuCommand,
  type EditorContextMenuItem,
} from './contextMenu';
import { TABLE_COMMANDS } from './tableCommands';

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
      'align',
      'block',
      'list',
      'insert',
    ]);
    expect(groups.map((group) => group.label)).toEqual([
      '编辑',
      '标题',
      '文字样式',
      '对齐',
      '块',
      '列表',
      '插入',
    ]);
    expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([
      ['copy', 'cut', 'paste', 'select-all', 'undo', 'redo'],
      ['paragraph', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
      ['bold', 'italic', 'strike', 'code'],
      ['align-left', 'align-center', 'align-right'],
      ['codeblock', 'quote', 'callout', 'details'],
      ['ordered', 'bullet', 'task', 'outdent', 'indent'],
      ['table', 'math-inline', 'math-block', 'hr', 'link', 'attachment'],
    ]);
    // Mixed layout: headings, marks, alignment and lists are icon rows; edit,
    // block and insert are regular vertical menu lists.
    expect(groups.map((group) => group.layout)).toEqual([
      'list',
      'row',
      'row',
      'row',
      'list',
      'row',
      'list',
    ]);
  });

  it('gives every row a label and an icon from the shared icon set', () => {
    const items = flat();
    expect(items).toHaveLength(35);
    for (const item of items) {
      expect(item.label.length).toBeGreaterThan(0);
      expect(item.icon.length).toBeGreaterThan(0);
    }
    const byId = new Map(items.map((item) => [item.id, item]));
    expect(byId.get('code')?.icon).toBe('inlinecode');
    expect(byId.get('quote')?.icon).toBe('quote');
    expect(byId.get('codeblock')?.icon).toBe('codeblock');
    expect(byId.get('callout')?.icon).toBe('callout');
    expect(byId.get('details')?.icon).toBe('details-toggle');
    expect(byId.get('attachment')?.icon).toBe('attachment');
    expect(byId.get('math-inline')?.icon).toBe('math-inline');
    expect(byId.get('math-block')?.icon).toBe('math-block');
    expect(byId.get('outdent')?.icon).toBe('outdent');
    expect(byId.get('indent')?.icon).toBe('indent');
    expect(byId.get('link')?.label).toBe('链接…');
  });

  it('includes keyboard shortcut hints on the rows that have them', () => {
    const shortcuts = Object.fromEntries(
      flat()
        .filter((item) => item.shortcut !== undefined)
        .map((item) => [item.id, item.shortcut]),
    );
    expect(shortcuts).toEqual({
      copy: 'Ctrl+C',
      cut: 'Ctrl+X',
      paste: 'Ctrl+V',
      'select-all': 'Ctrl+A',
      undo: 'Ctrl+Z',
      redo: 'Ctrl+Shift+Z',
      bold: 'Ctrl+B',
      italic: 'Ctrl+I',
      strike: 'Ctrl+U',
      outdent: 'Ctrl+[',
      indent: 'Ctrl+]',
      'align-left': 'Ctrl+Shift+L',
      'align-center': 'Ctrl+Shift+E',
      'align-right': 'Ctrl+Shift+R',
      link: 'Ctrl+K',
    });
  });

  it('marks headings, marks, blocks, lists and link as checkable with checked state', () => {
    const items = flat({
      h2: true,
      bold: true,
      task: true,
      blockquote: true,
      callout: true,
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
      'align-left',
      'align-center',
      'align-right',
      'codeblock',
      'quote',
      'callout',
      'ordered',
      'bullet',
      'task',
      'link',
    ] as const) {
      expect(byId.get(id)?.checkable).toBe(true);
    }
    for (const id of [
      'copy',
      'cut',
      'paste',
      'select-all',
      'undo',
      'redo',
      'details',
      'table',
      'hr',
      'attachment',
      'outdent',
      'indent',
    ] as const) {
      expect(byId.get(id)?.checkable).toBeUndefined();
      expect(byId.get(id)?.checked).toBeUndefined();
    }

    expect(byId.get('h2')?.checked).toBe(true);
    expect(byId.get('h1')?.checked).toBe(false);
    expect(byId.get('h3')?.checked).toBe(false);
    expect(byId.get('h4')?.checked).toBe(false);
    expect(byId.get('h5')?.checked).toBe(false);
    expect(byId.get('h6')?.checked).toBe(false);
    expect(byId.get('paragraph')?.checked).toBe(false);
    expect(byId.get('bold')?.checked).toBe(true);
    expect(byId.get('quote')?.checked).toBe(true); // active map uses `blockquote`
    expect(byId.get('callout')?.checked).toBe(true);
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
    expect(withTable[0].layout).toBe('row');
    expect(withTable.map((group) => group.layout)).toEqual([
      'row',
      'grid',
      'list',
      'row',
      'row',
      'list',
      'row',
      'list',
    ]);
    expect(withTable.map((group) => group.id)).toEqual([
      'table',
      'table-align',
      'edit',
      'heading',
      'mark',
      'block',
      'list',
      'insert',
    ]);
    const grid = withTable[1];
    expect(grid.label).toBe('表格对齐');
    expect(grid.items.map((item) => item.id)).toEqual([
      'table-align-left-top',
      'table-align-center-top',
      'table-align-right-top',
      'table-align-left-middle',
      'table-align-center-middle',
      'table-align-right-middle',
      'table-align-left-bottom',
      'table-align-center-bottom',
      'table-align-right-bottom',
    ]);
    expect(grid.items.every((item) => item.checkable === true)).toBe(true);
    expect(grid.items.filter((item) => item.checked)).toEqual([]);
    const checkedGrid = buildEditorContextMenu(
      { 'align-center': true, 'valign-top': true },
      {},
      { inTable: true },
    )[1];
    expect(checkedGrid.items.filter((item) => item.checked).map((item) => item.id)).toEqual([
      'table-align-center-top',
    ]);
    expect(withTable.some((group) => group.id === 'align')).toBe(false);
    expect(withTable[0].items.map((item) => item.id)).toEqual(
      TABLE_COMMANDS.map((cmd) => cmd.id),
    );
    expect(withTable[0].items.map((item) => item.label)).toEqual([
      '上方插行',
      '下方插行',
      '左侧插列',
      '右侧插列',
      '首行表头',
      '删除行',
      '删除列',
      '删除表格',
    ]);
    const danger = withTable[0].items.filter((item) => item.danger).map((item) => item.id);
    expect(danger).toEqual(['delete-table']);
    const icons = withTable[0].items.map((item) => item.icon);
    expect(icons).toEqual([
      'row-add-above',
      'row-add-below',
      'col-add-left',
      'col-add-right',
      'table',
      'row-delete',
      'col-delete',
      'table-delete',
    ]);
    // Every table operation needs its own glyph; icons alone must distinguish them.
    expect(new Set(icons).size).toBe(icons.length);
    for (const item of withTable[0].items) {
      expect(item.icon.length).toBeGreaterThan(0);
    }
    const headerItem = withTable[0].items.find((item) => item.id === 'toggle-header');
    expect(headerItem?.checkable).toBe(true);
    expect(headerItem?.checked).toBe(false);
    const headerChecked = buildEditorContextMenu({ 'table-header': true }, {}, { inTable: true })[0].items.find(
      (item) => item.id === 'toggle-header',
    );
    expect(headerChecked?.checked).toBe(true);
  });

  it('prepends the callout type row at the very top with the current type checked', () => {
    const groups = buildEditorContextMenu({}, {}, { calloutType: 'warning', inTable: true });
    expect(groups[0].id).toBe('callout');
    expect(groups[0].label).toBe('提示框类型');
    expect(groups[0].layout).toBe('row');
    expect(groups[1].id).toBe('table');
    expect(groups[0].items.map((item) => item.id)).toEqual([
      'callout-info',
      'callout-note',
      'callout-success',
      'callout-warning',
      'callout-danger',
      'callout-default',
    ]);
    expect(groups[0].items.map((item) => item.label)).toEqual([
      '信息',
      '笔记',
      '成功',
      '警告',
      '危险',
      '默认',
    ]);
    expect(groups[0].items.map((item) => item.icon)).toEqual([
      'callout-info',
      'callout-note',
      'callout-success',
      'callout-warning',
      'callout-danger',
      'callout-default',
    ]);
    for (const item of groups[0].items) expect(item.checkable).toBe(true);
    expect(groups[0].items.filter((item) => item.checked).map((item) => item.id)).toEqual([
      'callout-warning',
    ]);

    // Unknown/custom stored types fall back to the default visual kind.
    const unknown = buildEditorContextMenu({}, {}, { calloutType: 'custom' });
    expect(unknown[0].id).toBe('callout');
    expect(unknown[0].items.filter((item) => item.checked).map((item) => item.id)).toEqual([
      'callout-default',
    ]);
    // Outside a callout there is no type row.
    expect(buildEditorContextMenu().some((group) => group.id === 'callout')).toBe(false);
  });

  it('maps callout type command ids and keeps the type row keyboard reachable', () => {
    expect(calloutTypeFromCommand('callout-info')).toBe('info');
    expect(calloutTypeFromCommand('callout-default')).toBe('default');
    expect(calloutTypeFromCommand('callout')).toBeNull();
    expect(calloutTypeFromCommand('undo')).toBeNull();

    const groups = buildEditorContextMenu({}, {}, { calloutType: 'info' });
    const items = flattenEditorContextMenu(groups);
    const indexOf = (id: string): number => items.findIndex((item) => item.id === id);
    expect(moveContextMenuFocus(groups, indexOf('callout-info'), 'right')).toBe(
      indexOf('callout-note'),
    );
    expect(moveContextMenuFocus(groups, indexOf('callout-info'), 'left')).toBe(
      indexOf('callout-default'),
    );
    expect(moveContextMenuFocus(groups, indexOf('callout-info'), 'down')).toBe(
      indexOf('copy'),
    );
  });
});

describe('menu item names and tooltips', () => {
  it('uses the long title when present and falls back to the label', () => {
    const items = flat({}, {}, true);
    const byId = new Map(items.map((item) => [item.id, item]));
    expect(contextMenuItemName(byId.get('bold')!)).toBe('粗体');
    expect(contextMenuItemName(byId.get('link')!)).toBe('链接…');
    expect(contextMenuItemName(byId.get('insert-row-below')!)).toBe('在下方插入行');
    expect(contextMenuItemName(byId.get('delete-table')!)).toBe('删除整个表格');
    expect(contextMenuItemTooltip(byId.get('insert-row-below')!)).toBe('在下方插入行');
  });

  it('includes the disabled reason in the tooltip but keeps the accessible name', () => {
    const link = flat({}, { link: '跨段落选区暂不支持添加链接' }).find(
      (item) => item.id === 'link',
    )!;
    expect(contextMenuItemName(link)).toBe('链接…');
    expect(contextMenuItemTooltip(link)).toBe('链接…（跨段落选区暂不支持添加链接）');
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

  it('disables the link and list-indent rows for a cross-paragraph selection', () => {
    const doc = docWithTexts('first line', 'second line');
    const base = EditorState.create({ schema: editorSchema, doc });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1, 18)));
    expect(contextMenuDisabledForSelection(state)).toEqual({
      link: '跨段落选区暂不支持添加链接',
      outdent: '仅在列表中可用',
      indent: '仅在列表中可用',
    });
  });

  it('keeps link enabled but disables list indentation for paragraphs', () => {
    const doc = docWithTexts('hello');
    const base = EditorState.create({ schema: editorSchema, doc });
    const range = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1, 6)));
    const expected = { outdent: '仅在列表中可用', indent: '仅在列表中可用' };
    expect(contextMenuDisabledForSelection(range)).toEqual(expected);
    expect(contextMenuDisabledForSelection(base)).toEqual({
      copy: '请先选择内容',
      cut: '请先选择内容',
      outdent: '仅在列表中可用',
      indent: '仅在列表中可用',
    });
  });

  it('enables indent and outdent inside a list item with a previous sibling', () => {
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
    const base = EditorState.create({ schema: editorSchema, doc });
    let twoPos = 1;
    base.doc.descendants((node, pos) => {
      if (node.isText && node.text === 'two') twoPos = pos;
      return true;
    });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, twoPos)));
    expect(contextMenuDisabledForSelection(state)).toEqual({
      copy: '请先选择内容',
      cut: '请先选择内容',
      'align-left': '列表中不支持段落对齐',
      'align-center': '列表中不支持段落对齐',
      'align-right': '列表中不支持段落对齐',
    });
  });

  it('disables indent on the first list item but keeps outdent available', () => {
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
    const base = EditorState.create({ schema: editorSchema, doc });
    let onePos = 1;
    base.doc.descendants((node, pos) => {
      if (node.isText && node.text === 'one') onePos = pos;
      return true;
    });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, onePos)));
    expect(contextMenuDisabledForSelection(state)).toEqual({
      copy: '请先选择内容',
      cut: '请先选择内容',
      indent: '第一项无法缩进',
      'align-left': '列表中不支持段落对齐',
      'align-center': '列表中不支持段落对齐',
      'align-right': '列表中不支持段落对齐',
    });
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
    expect(contextMenuKeyAction('ArrowLeft')).toBe('left');
    expect(contextMenuKeyAction('ArrowRight')).toBe('right');
    expect(contextMenuKeyAction('ArrowUp')).toBe('up');
    expect(contextMenuKeyAction('ArrowDown')).toBe('down');
    expect(contextMenuKeyAction('Enter')).toBe('activate');
    expect(contextMenuKeyAction(' ')).toBe('activate');
    expect(contextMenuKeyAction('Escape')).toBe('close');
    expect(contextMenuKeyAction('Tab')).toBe('close');
    expect(contextMenuKeyAction('a')).toBe('none');
  });
});

describe('mixed-layout keyboard navigation (moveContextMenuFocus)', () => {
  function setup(disabled: Record<string, string> = {}) {
    const groups = buildEditorContextMenu({}, disabled as never);
    const items = flattenEditorContextMenu(groups);
    const indexOf = (id: string): number => items.findIndex((item) => item.id === id);
    return { groups, indexOf };
  }

  it('moves left/right inside horizontal icon rows, wrapping and skipping disabled cells', () => {
    const { groups, indexOf } = setup();
    expect(moveContextMenuFocus(groups, indexOf('h1'), 'right')).toBe(indexOf('h2'));
    expect(moveContextMenuFocus(groups, indexOf('h3'), 'right')).toBe(indexOf('h4'));
    expect(moveContextMenuFocus(groups, indexOf('h1'), 'left')).toBe(indexOf('paragraph'));
    expect(moveContextMenuFocus(groups, indexOf('h6'), 'right')).toBe(indexOf('paragraph'));
    expect(moveContextMenuFocus(groups, indexOf('bold'), 'left')).toBe(indexOf('code'));
    expect(moveContextMenuFocus(groups, indexOf('code'), 'right')).toBe(indexOf('bold'));
    // Vertical menu rows have no horizontal neighbour.
    expect(moveContextMenuFocus(groups, indexOf('undo'), 'right')).toBe(indexOf('undo'));
    expect(moveContextMenuFocus(groups, indexOf('hr'), 'left')).toBe(indexOf('hr'));

    // A disabled cell in a horizontal row is skipped.
    const patched = groups.map((group) =>
      group.id === 'heading'
        ? {
            ...group,
            items: group.items.map((item) =>
              item.id === 'h2' ? { ...item, disabled: true } : item,
            ),
          }
        : group,
    );
    expect(moveContextMenuFocus(patched, indexOf('h1'), 'right')).toBe(indexOf('h3'));
    expect(moveContextMenuFocus(patched, indexOf('h3'), 'left')).toBe(indexOf('h1'));
  });

  it('moves up/down between visual rows: vertical items and horizontal icon strips', () => {
    const { groups, indexOf } = setup();
    // Edit is a list: each item is its own visual row.
    expect(moveContextMenuFocus(groups, indexOf('undo'), 'down')).toBe(indexOf('redo'));
    expect(moveContextMenuFocus(groups, indexOf('redo'), 'down')).toBe(indexOf('paragraph'));
    // Heading is one horizontal row; moving down preserves the column into the mark row.
    expect(moveContextMenuFocus(groups, indexOf('h1'), 'down')).toBe(indexOf('italic'));
    expect(moveContextMenuFocus(groups, indexOf('h2'), 'down')).toBe(indexOf('strike'));
    expect(moveContextMenuFocus(groups, indexOf('h3'), 'down')).toBe(indexOf('code'));
    // The alignment row has 3 cells, so dropping from column 3 clamps to its last cell.
    expect(moveContextMenuFocus(groups, indexOf('code'), 'down')).toBe(indexOf('align-right'));
    expect(moveContextMenuFocus(groups, indexOf('align-right'), 'down')).toBe(indexOf('codeblock'));
    expect(moveContextMenuFocus(groups, indexOf('codeblock'), 'down')).toBe(indexOf('quote'));
    expect(moveContextMenuFocus(groups, indexOf('quote'), 'down')).toBe(indexOf('callout'));
    expect(moveContextMenuFocus(groups, indexOf('callout'), 'down')).toBe(indexOf('details'));
    expect(moveContextMenuFocus(groups, indexOf('details'), 'down')).toBe(indexOf('ordered'));
    // Wrap around top/bottom through the insert list rows.
    expect(moveContextMenuFocus(groups, indexOf('attachment'), 'down')).toBe(indexOf('copy'));
    expect(moveContextMenuFocus(groups, indexOf('undo'), 'up')).toBe(indexOf('select-all'));
    expect(moveContextMenuFocus(groups, indexOf('attachment'), 'up')).toBe(indexOf('link'));
  });

  it('navigates the 3×3 table alignment grid in two dimensions', () => {
    const groups = buildEditorContextMenu({}, {}, { inTable: true });
    const items = flattenEditorContextMenu(groups);
    const indexOf = (id: string): number => items.findIndex((item) => item.id === id);
    expect(moveContextMenuFocus(groups, indexOf('table-align-left-top'), 'right')).toBe(
      indexOf('table-align-center-top'),
    );
    expect(moveContextMenuFocus(groups, indexOf('table-align-center-top'), 'down')).toBe(
      indexOf('table-align-center-middle'),
    );
    expect(moveContextMenuFocus(groups, indexOf('table-align-left-middle'), 'up')).toBe(
      indexOf('table-align-left-top'),
    );
    expect(moveContextMenuFocus(groups, indexOf('table-align-right-bottom'), 'right')).toBe(
      indexOf('table-align-left-bottom'),
    );
    // Down from the last grid row enters the next group (edit → copy).
    expect(moveContextMenuFocus(groups, indexOf('table-align-right-bottom'), 'down')).toBe(
      indexOf('copy'),
    );
  });

  it('skips a disabled vertical item when moving up/down', () => {
    const { groups, indexOf } = setup({ link: '跨段落选区暂不支持添加链接' });
    expect(moveContextMenuFocus(groups, indexOf('hr'), 'down')).toBe(indexOf('attachment'));
    expect(moveContextMenuFocus(groups, indexOf('attachment'), 'up')).toBe(indexOf('hr'));
  });

  it('falls back to the first enabled item for an invalid index and handles empty menus', () => {
    const groups = buildEditorContextMenu(
      {},
      {
        copy: '不可用',
        cut: '不可用',
        paste: '不可用',
        'select-all': '不可用',
        undo: '不可用',
      },
    );
    const items = flattenEditorContextMenu(groups);
    expect(moveContextMenuFocus(groups, -1, 'right')).toBe(items.findIndex((i) => i.id === 'redo'));
    expect(moveContextMenuFocus([], 0, 'down')).toBe(-1);
  });
});

describe('placeContextMenuTooltip', () => {
  it('centres above the cell when there is room', () => {
    expect(
      placeContextMenuTooltip({ left: 100, top: 200, width: 32, height: 32 }, 60, 24, 1024, 768),
    ).toEqual({ left: 86, top: 170, placement: 'top' });
  });

  it('flips below when the cell is near the top edge', () => {
    const position = placeContextMenuTooltip(
      { left: 100, top: 4, width: 32, height: 32 },
      60,
      24,
      1024,
      768,
    );
    expect(position.placement).toBe('bottom');
    expect(position.top).toBe(4 + 32 + 6);
  });

  it('clamps horizontally so the bubble stays inside the viewport', () => {
    const left = placeContextMenuTooltip(
      { left: 0, top: 200, width: 32, height: 32 },
      100,
      24,
      1024,
      768,
    );
    expect(left.left).toBe(EDITOR_CONTEXT_MENU_TOOLTIP_EDGE);
    const right = placeContextMenuTooltip(
      { left: 1010, top: 200, width: 32, height: 32 },
      100,
      24,
      1024,
      768,
    );
    expect(right.left).toBe(1024 - 100 - EDITOR_CONTEXT_MENU_TOOLTIP_EDGE);
  });

  it('keeps the bubble vertically inside the viewport when neither side fits', () => {
    const position = placeContextMenuTooltip(
      { left: 150, top: 30, width: 32, height: 32 },
      80,
      100,
      400,
      120,
    );
    expect(position.top).toBeGreaterThanOrEqual(EDITOR_CONTEXT_MENU_TOOLTIP_EDGE);
    expect(position.top + 100).toBeLessThanOrEqual(120 - EDITOR_CONTEXT_MENU_TOOLTIP_EDGE);
  });
});

describe('placeContextMenuTooltipBeside', () => {
  const menu = { left: 20, top: 40, right: 270, bottom: 470 };

  it('sits to the right of the menu, vertically centred on the hovered icon', () => {
    expect(
      placeContextMenuTooltipBeside(
        { left: 40, top: 132, width: 32, height: 32 },
        menu,
        72,
        26,
        1024,
        768,
      ),
    ).toEqual({ left: 276, top: 135, placement: 'right' });
  });

  it('flips to the left when there is no room on the right and clamps vertically', () => {
    expect(
      placeContextMenuTooltipBeside(
        { left: 300, top: 2, width: 32, height: 32 },
        { left: 280, top: 0, right: 600, bottom: 400 },
        80,
        24,
        640,
        100,
      ),
    ).toEqual({ left: 194, top: 8, placement: 'left' });
  });

  it('stays clamped inside the viewport when neither side fits', () => {
    expect(
      placeContextMenuTooltipBeside(
        { left: 50, top: 100, width: 32, height: 32 },
        { left: 20, top: 40, right: 390, bottom: 470 },
        80,
        24,
        400,
        768,
      ),
    ).toEqual({ left: 312, top: 104, placement: 'right' });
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

  it('sizes the fallback width/height for the mixed menu (seven-icon table row + vertical lists)', () => {
    // 7 cells × 32px + 6 gaps × 2px + padding/border.
    expect(EDITOR_CONTEXT_MENU_WIDTH).toBeGreaterThanOrEqual(7 * 32 + 6 * 2);
    expect(EDITOR_CONTEXT_MENU_WIDTH).toBeGreaterThanOrEqual(250);
    expect(EDITOR_CONTEXT_MENU_FALLBACK_HEIGHT).toBeGreaterThanOrEqual(400);
  });
});
