import { describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection, type Command } from 'prosemirror-state';

import { editorSchema } from './schema';
import {
  TOOLBAR_TOOL_WEIGHTS,
  createToolbarGroups,
  planEditorToolbar,
  toolbarDisabledReason,
} from './toolbarConfig';
import {
  SLASH_ITEMS,
  TABLE_ALIGN_SLASH_ITEMS,
  TABLE_SLASH_ITEMS,
  TEXT_ALIGN_SLASH_ITEMS,
  applySlashItem,
  filterSlashItems,
  slashItemsFor,
} from './slashMenu';

function paragraph(text = ''): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function docWithTableCell(): { doc: PMNode; cellPos: number; slashPos: number } {
  const cell = editorSchema.node('table_cell', null, [paragraph('/')]);
  const doc = editorSchema.node('doc', null, [
    editorSchema.node('table', null, [
      editorSchema.node('table_row', null, [
        editorSchema.node('table_header', null, [paragraph('A')]),
      ]),
      editorSchema.node('table_row', null, [cell]),
    ]),
  ]);
  let cellPos = -1;
  doc.descendants((node, pos) => {
    if (node.type.name === 'table_cell' && cellPos < 0) cellPos = pos;
    return true;
  });
  // cell node pos -> +1 into cell -> +1 into paragraph -> +1 to after '/'
  return { doc, cellPos, slashPos: cellPos + 3 };
}

describe('toolbar alignment group', () => {
  function groupsWith(active: Record<string, boolean>, openTableAlign = vi.fn()) {
    const exec = vi.fn();
    const groups = createToolbarGroups({
      exec,
      getActive: () => active,
      runLink: () => {},
      pickAttachment: () => {},
      openTableAlign,
    });
    return { groups, exec, openTableAlign };
  }

  it('adds a 对齐 group with three text alignment tools and no table grid outside a table', () => {
    const { groups } = groupsWith({});
    expect(groups.map((group) => group.label)).toEqual(['文本样式', '列表', '对齐', '插入']);
    const align = groups.find((group) => group.label === '对齐')!;
    expect(align.items.map((item) => item.key)).toEqual(['align-left', 'align-center', 'align-right']);
    expect(align.items.map((item) => item.label)).toEqual([
      '左对齐 (Ctrl+Shift+L)',
      '居中 (Ctrl+Shift+E)',
      '右对齐 (Ctrl+Shift+R)',
    ]);
    expect(TOOLBAR_TOOL_WEIGHTS['align-left']).toBeGreaterThan(0);
    expect(TOOLBAR_TOOL_WEIGHTS['align-center']).toBeGreaterThan(0);
    expect(TOOLBAR_TOOL_WEIGHTS['align-right']).toBeGreaterThan(0);
  });

  it('shows the table-align popover trigger only inside a table and anchors it to the button', () => {
    const openTableAlign = vi.fn();
    const { groups } = groupsWith({ 'in-table': true }, openTableAlign);
    const align = groups.find((group) => group.label === '对齐')!;
    expect(align.items.map((item) => item.key)).toEqual([
      'align-left',
      'align-center',
      'align-right',
      'table-align',
    ]);
    const opener = align.items.find((item) => item.key === 'table-align')!;
    const anchor = document.createElement('button');
    opener.run(anchor);
    expect(openTableAlign).toHaveBeenCalledWith(anchor);
    // Running without an anchor (e.g. from an unexpected path) is a safe no-op.
    opener.run();
    expect(openTableAlign).toHaveBeenCalledTimes(1);
  });

  it('reflects active alignment and disables text alignment when unsupported', () => {
    const { groups } = groupsWith({
      'align-center': true,
      'can-align': true,
    });
    const align = groups.find((group) => group.label === '对齐')!;
    const center = align.items.find((item) => item.key === 'align-center')!;
    expect(center.active?.()).toBe(true);
    expect(align.items.find((item) => item.key === 'align-left')!.active?.()).toBe(false);
    const disabled = groupsWith({ 'can-align': false }).groups.find(
      (group) => group.label === '对齐',
    )!;
    expect(disabled.items[0].disabled?.()).toBe(true);
    expect(toolbarDisabledReason(disabled.items[0])).toBe('当前内容不支持对齐');
  });

  it('runs the shared alignment command when a text alignment button is clicked', () => {
    const exec = vi.fn();
    const groups = createToolbarGroups({
      exec,
      getActive: () => ({ 'can-align': true }),
      runLink: () => {},
      pickAttachment: () => {},
    });
    const center = groups.find((group) => group.label === '对齐')!.items.find(
      (item) => item.key === 'align-center',
    )!;
    center.run();
    expect(exec).toHaveBeenCalledTimes(1);
    const command = exec.mock.calls[0][0] as Command;
    const base = EditorState.create({ schema: editorSchema, doc: editorSchema.node('doc', null, [paragraph('x')]) });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1)));
    let next = state;
    command(state, (tr) => {
      next = state.apply(tr);
    });
    expect(next.doc.firstChild?.attrs.align).toBe('center');
  });

  it('keeps alignment tools in the overflow plan like other weighted tools', () => {
    const { groups } = groupsWith({});
    const narrow = planEditorToolbar({
      groups,
      orientation: 'horizontal',
      available: 120,
      overflowOpen: false,
    });
    expect(narrow.hiddenToolKeys.has('align-center')).toBe(true);
    expect(narrow.overflowMenuGroups.some((group) => group.label === '对齐')).toBe(true);
    const wide = planEditorToolbar({
      groups,
      orientation: 'horizontal',
      available: 4000,
      overflowOpen: false,
    });
    expect(wide.hiddenToolKeys.has('align-center')).toBe(false);
  });
});

describe('slash menu alignment entries', () => {
  it('offers three text alignments outside a table and nine cell alignments inside', () => {
    expect(TEXT_ALIGN_SLASH_ITEMS.map((item) => item.id)).toEqual([
      'align-left',
      'align-center',
      'align-right',
    ]);
    expect(TABLE_ALIGN_SLASH_ITEMS).toHaveLength(9);
    expect(SLASH_ITEMS.some((item) => item.id === 'align-center')).toBe(true);
    expect(SLASH_ITEMS.some((item) => item.id === 'table-align-left-top')).toBe(false);
    expect(slashItemsFor({ inTable: true }).some((item) => item.id === 'table-align-left-top')).toBe(
      true,
    );
    expect(slashItemsFor({ inTable: true }).some((item) => item.id === 'align-center')).toBe(false);
    expect(TABLE_SLASH_ITEMS.some((item) => item.id === 'table-align-right-bottom')).toBe(true);

    expect(filterSlashItems('居中').map((item) => item.id)).toEqual(['align-center']);
    expect(filterSlashItems('居中对齐', { inTable: true }).map((item) => item.id)).toEqual([
      'table-align-center-middle',
    ]);
    expect(filterSlashItems('左上', { inTable: true }).map((item) => item.id)).toEqual([
      'table-align-left-top',
    ]);
    expect(filterSlashItems('右键').length).toBe(0);
  });

  it('applies text alignment from the slash menu and removes the query', () => {
    const base = EditorState.create({ schema: editorSchema, doc: editorSchema.node('doc', null, [paragraph('/居中')]) });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 4)));
    let next = state;
    const ran = applySlashItem('align-center', state, (tr) => {
      next = state.apply(tr);
    });
    expect(ran).toBe(true);
    expect(next.doc.firstChild?.textContent).toBe('');
    expect(next.doc.firstChild?.attrs.align).toBe('center');
  });

  it('applies one of the nine cell alignments from the slash menu inside a table cell', () => {
    const { doc, cellPos, slashPos } = docWithTableCell();
    const base = EditorState.create({ schema: editorSchema, doc });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, slashPos)));
    let next = state;
    const ran = applySlashItem('table-align-right-bottom', state, (tr) => {
      next = state.apply(tr);
    });
    expect(ran).toBe(true);
    const cell = next.doc.firstChild!.child(1).child(0);
    expect(cell.attrs.align).toBe('right');
    expect(cell.attrs.valign).toBe('bottom');
    expect(cell.textContent).toBe('');
    expect(next.selection.from).toBeGreaterThan(cellPos);
  });

  it('declines table alignment entries outside a table', () => {
    const base = EditorState.create({ schema: editorSchema, doc: editorSchema.node('doc', null, [paragraph('/')]) });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 2)));
    expect(applySlashItem('table-align-left-top', state, () => {})).toBe(false);
  });
});
