import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection, type Command, type Transaction } from 'prosemirror-state';

import { editorSchema } from '../schema';
import {
  cellTextPosition,
  deleteColumn,
  deleteRow,
  deleteTable,
  findTableContext,
  insertColumnLeft,
  insertColumnRight,
  insertRowAbove,
  insertRowBelow,
} from './table';

function paragraph(text = ''): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function cell(content: string, type: 'header' | 'cell', align: string | null = null): PMNode {
  return editorSchema.node(type === 'header' ? 'table_header' : 'table_cell', { align }, [
    paragraph(content),
  ]);
}

function row(cells: PMNode[]): PMNode {
  return editorSchema.node('table_row', null, cells);
}

function table(rows: PMNode[], attrs: Record<string, unknown> = {}): PMNode {
  return editorSchema.node('table', attrs, rows);
}

function sampleTable(attrs: Record<string, unknown> = {}): PMNode {
  return table(
    [
      row([cell('A', 'header'), cell('B', 'header')]),
      row([cell('1', 'cell'), cell('2', 'cell')]),
      row([cell('3', 'cell'), cell('4', 'cell')]),
    ],
    attrs,
  );
}

function docWith(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

function stateWithSelection(doc: PMNode, rowIndex: number, colIndex: number): EditorState {
  let tablePos = -1;
  let tableNode: PMNode | null = null;
  doc.forEach((child, offset) => {
    if (tableNode === null && child.type.name === 'table') {
      tablePos = offset;
      tableNode = child;
    }
  });
  if (tableNode === null) throw new Error('no table');
  const pos = cellTextPosition(tablePos, tableNode, rowIndex, colIndex);
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, pos)));
}

function run(command: Command, state: EditorState) {
  let captured: Transaction | undefined;
  const ok = command(state, (transaction) => {
    captured = transaction;
  });
  if (ok && captured) {
    const next = state.apply(captured);
    expect(() => next.doc.check()).not.toThrow();
    return { ok, tr: captured, next };
  }
  return { ok, tr: captured, next: state };
}

function cellTexts(node: PMNode): string[][] {
  const rows: string[][] = [];
  node.forEach((r) => {
    const cells: string[] = [];
    r.forEach((c) => cells.push(c.textContent));
    rows.push(cells);
  });
  return rows;
}

function cellTypes(node: PMNode): string[][] {
  const rows: string[][] = [];
  node.forEach((r) => {
    const cells: string[] = [];
    r.forEach((c) => cells.push(c.type.name));
    rows.push(cells);
  });
  return rows;
}

function firstTable(doc: PMNode): PMNode {
  const tableNode = doc.firstChild;
  if (!tableNode || tableNode.type.name !== 'table') throw new Error('first block is not a table');
  return tableNode;
}

function selectedCell(state: EditorState): { row: number; col: number } | null {
  const ctx = findTableContext(state);
  return ctx ? { row: ctx.rowIndex, col: ctx.colIndex } : null;
}

describe('insertRowAbove / insertRowBelow', () => {
  it('inserts a body row below the header row and keeps content', () => {
    const doc = docWith(paragraph('before'), sampleTable());
    const state = stateWithSelection(doc, 0, 1);
    const { ok, next } = run(insertRowBelow(editorSchema), state);
    expect(ok).toBe(true);
    const tableNode = next.doc.child(1);
    expect(cellTexts(tableNode)).toEqual([
      ['A', 'B'],
      ['', ''],
      ['1', '2'],
      ['3', '4'],
    ]);
    expect(cellTypes(tableNode)).toEqual([
      ['table_header', 'table_header'],
      ['table_cell', 'table_cell'],
      ['table_cell', 'table_cell'],
      ['table_cell', 'table_cell'],
    ]);
    expect(selectedCell(next)).toEqual({ row: 1, col: 1 });
  });

  it('inserting above the first row makes the new row the header and demotes the old header', () => {
    const state = stateWithSelection(docWith(sampleTable()), 0, 1);
    const { ok, next } = run(insertRowAbove(editorSchema), state);
    expect(ok).toBe(true);
    const tableNode = firstTable(next.doc);
    expect(tableNode.childCount).toBe(4);
    expect(cellTexts(tableNode)).toEqual([
      ['', ''],
      ['A', 'B'],
      ['1', '2'],
      ['3', '4'],
    ]);
    expect(cellTypes(tableNode)).toEqual([
      ['table_header', 'table_header'],
      ['table_cell', 'table_cell'],
      ['table_cell', 'table_cell'],
      ['table_cell', 'table_cell'],
    ]);
    expect(selectedCell(next)).toEqual({ row: 0, col: 1 });
  });

  it('keeps alignment on existing cells when row types change', () => {
    const t = table([
      row([cell('A', 'header', 'center'), cell('B', 'header', 'right')]),
      row([cell('1', 'cell', 'left'), cell('2', 'cell', null)]),
    ]);
    const state = stateWithSelection(docWith(t), 0, 0);
    const { next } = run(insertRowAbove(editorSchema), state);
    const tableNode = firstTable(next.doc);
    const oldHeader = tableNode.child(1);
    expect(oldHeader.child(0).type.name).toBe('table_cell');
    expect(oldHeader.child(0).attrs.align).toBe('center');
    expect(oldHeader.child(1).attrs.align).toBe('right');
  });

  it('splices the row height layout entry on insert and keeps column widths', () => {
    const t = sampleTable({ colWidths: [120, 200], rowHeights: [40, null, 80] });
    const state = stateWithSelection(docWith(t), 1, 0);
    const { next } = run(insertRowBelow(editorSchema), state);
    const tableNode = firstTable(next.doc);
    expect(tableNode.attrs.colWidths).toEqual([120, 200]);
    expect(tableNode.attrs.rowHeights).toEqual([40, null, null, 80]);
    const { next: nextAbove } = run(insertRowAbove(editorSchema), stateWithSelection(docWith(t), 0, 0));
    expect(firstTable(nextAbove.doc).attrs.rowHeights).toEqual([null, 40, null, 80]);
  });

  it('does not add a layout attribute to a table without stored heights', () => {
    const state = stateWithSelection(docWith(sampleTable()), 1, 0);
    const { next } = run(insertRowBelow(editorSchema), state);
    expect(firstTable(next.doc).attrs.rowHeights).toBeNull();
    expect(firstTable(next.doc).attrs.colWidths).toBeNull();
  });

  it('declines when the selection is not inside a table', () => {
    const doc = docWith(paragraph('plain'));
    const base = EditorState.create({ schema: editorSchema, doc });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1)));
    expect(run(insertRowAbove(editorSchema), state).ok).toBe(false);
    expect(run(insertRowBelow(editorSchema), state).ok).toBe(false);
  });
});

describe('insertColumnLeft / insertColumnRight', () => {
  it('inserts a column on the right with header/body cell types', () => {
    const state = stateWithSelection(docWith(sampleTable()), 1, 0);
    const { ok, next } = run(insertColumnRight(editorSchema), state);
    expect(ok).toBe(true);
    const tableNode = firstTable(next.doc);
    expect(cellTexts(tableNode)).toEqual([
      ['A', '', 'B'],
      ['1', '', '2'],
      ['3', '', '4'],
    ]);
    expect(cellTypes(tableNode)).toEqual([
      ['table_header', 'table_header', 'table_header'],
      ['table_cell', 'table_cell', 'table_cell'],
      ['table_cell', 'table_cell', 'table_cell'],
    ]);
    expect(selectedCell(next)).toEqual({ row: 1, col: 1 });
  });

  it('inserts a column on the left and moves the caret into it', () => {
    const state = stateWithSelection(docWith(sampleTable()), 2, 1);
    const { next } = run(insertColumnLeft(editorSchema), state);
    const tableNode = firstTable(next.doc);
    expect(cellTexts(tableNode)).toEqual([
      ['A', '', 'B'],
      ['1', '', '2'],
      ['3', '', '4'],
    ]);
    expect(selectedCell(next)).toEqual({ row: 2, col: 1 });
  });

  it('copies the neighbour alignment into the new cell', () => {
    const t = table([
      row([cell('A', 'header', 'center'), cell('B', 'header', 'right')]),
      row([cell('1', 'cell', 'center'), cell('2', 'cell', 'right')]),
    ]);
    const state = stateWithSelection(docWith(t), 1, 0);
    const { next } = run(insertColumnLeft(editorSchema), state);
    const tableNode = firstTable(next.doc);
    // new column 0 takes the alignment of old column 0, and old columns shift.
    expect(tableNode.child(0).child(0).attrs.align).toBe('center');
    expect(tableNode.child(1).child(0).attrs.align).toBe('center');
    expect(tableNode.child(1).child(2).attrs.align).toBe('right');
  });

  it('splices column widths on insert and keeps row heights', () => {
    const t = sampleTable({ colWidths: [100, 180], rowHeights: [44] });
    const state = stateWithSelection(docWith(t), 0, 0);
    const { next } = run(insertColumnLeft(editorSchema), state);
    const tableNode = firstTable(next.doc);
    expect(tableNode.attrs.colWidths).toEqual([null, 100, 180]);
    expect(tableNode.attrs.rowHeights).toEqual([44]);
  });
});

describe('deleteRow', () => {
  it('deletes a body row and keeps the remaining rows/cells', () => {
    const state = stateWithSelection(docWith(sampleTable()), 1, 1);
    const { ok, next } = run(deleteRow(editorSchema), state);
    expect(ok).toBe(true);
    const tableNode = firstTable(next.doc);
    expect(cellTexts(tableNode)).toEqual([
      ['A', 'B'],
      ['3', '4'],
    ]);
    expect(selectedCell(next)).toEqual({ row: 1, col: 1 });
  });

  it('deleting the header row promotes the next row to header cells', () => {
    const state = stateWithSelection(docWith(sampleTable()), 0, 0);
    const { next } = run(deleteRow(editorSchema), state);
    const tableNode = firstTable(next.doc);
    expect(cellTexts(tableNode)).toEqual([
      ['1', '2'],
      ['3', '4'],
    ]);
    expect(cellTypes(tableNode)).toEqual([
      ['table_header', 'table_header'],
      ['table_cell', 'table_cell'],
    ]);
    expect(selectedCell(next)).toEqual({ row: 0, col: 0 });
  });

  it('deleting the last row moves the caret to the previous row', () => {
    const state = stateWithSelection(docWith(sampleTable()), 2, 0);
    const { next } = run(deleteRow(editorSchema), state);
    const tableNode = firstTable(next.doc);
    expect(cellTexts(tableNode)).toEqual([
      ['A', 'B'],
      ['1', '2'],
    ]);
    expect(selectedCell(next)).toEqual({ row: 1, col: 0 });
  });

  it('deleting the only row removes the whole table (and leaves a paragraph)', () => {
    const t = table([row([cell('A', 'header')])]);
    const state = stateWithSelection(docWith(t), 0, 0);
    const { next } = run(deleteRow(editorSchema), state);
    expect(next.doc.firstChild?.type.name).toBe('paragraph');
    expect(findTableContext(next)).toBeNull();
  });

  it('splices row heights on delete', () => {
    const t = sampleTable({ rowHeights: [40, 60, 80] });
    const state = stateWithSelection(docWith(t), 1, 0);
    const { next } = run(deleteRow(editorSchema), state);
    expect(firstTable(next.doc).attrs.rowHeights).toEqual([40, 80]);
  });
});

describe('deleteColumn', () => {
  it('deletes a column and keeps the caret in the adjacent cell', () => {
    const state = stateWithSelection(docWith(sampleTable()), 1, 0);
    const { ok, next } = run(deleteColumn(editorSchema), state);
    expect(ok).toBe(true);
    const tableNode = firstTable(next.doc);
    expect(cellTexts(tableNode)).toEqual([
      ['B'],
      ['2'],
      ['4'],
    ]);
    expect(selectedCell(next)).toEqual({ row: 1, col: 0 });
  });

  it('deleting the last column clamps the caret to the previous column', () => {
    const state = stateWithSelection(docWith(sampleTable()), 2, 1);
    const { next } = run(deleteColumn(editorSchema), state);
    const tableNode = firstTable(next.doc);
    expect(cellTexts(tableNode)).toEqual([['A'], ['1'], ['3']]);
    expect(selectedCell(next)).toEqual({ row: 2, col: 0 });
  });

  it('deleting the only column removes the whole table', () => {
    const t = table([
      row([cell('A', 'header')]),
      row([cell('B', 'cell')]),
    ]);
    const state = stateWithSelection(docWith(t), 0, 0);
    const { next } = run(deleteColumn(editorSchema), state);
    expect(next.doc.firstChild?.type.name).toBe('paragraph');
    expect(findTableContext(next)).toBeNull();
  });

  it('splices column widths on delete', () => {
    const t = sampleTable({ colWidths: [100, 180] });
    const state = stateWithSelection(docWith(t), 0, 0);
    const { next } = run(deleteColumn(editorSchema), state);
    expect(firstTable(next.doc).attrs.colWidths).toEqual([180]);
  });
});

describe('deleteTable', () => {
  it('removes the table and keeps surrounding blocks', () => {
    const doc = docWith(paragraph('before'), sampleTable(), paragraph('after'));
    const state = stateWithSelection(doc, 1, 0);
    const { ok, next } = run(deleteTable(editorSchema), state);
    expect(ok).toBe(true);
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.child(0).textContent).toBe('before');
    expect(next.doc.child(1).textContent).toBe('after');
    expect(next.selection.from).toBeGreaterThan(0);
  });

  it('replaces a sole table with an empty paragraph so the doc stays valid', () => {
    const state = stateWithSelection(docWith(sampleTable()), 0, 0);
    const { next } = run(deleteTable(editorSchema), state);
    expect(next.doc.childCount).toBe(1);
    expect(next.doc.firstChild?.type.name).toBe('paragraph');
  });

  it('declines outside a table', () => {
    const base = EditorState.create({ schema: editorSchema, doc: docWith(paragraph('x')) });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1)));
    expect(run(deleteTable(editorSchema), state).ok).toBe(false);
  });
});
