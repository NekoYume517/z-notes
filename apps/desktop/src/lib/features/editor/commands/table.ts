/**
 * Table structure commands for the Z-Notes editor.
 *
 * Every command is a pure ProseMirror `Command` operating on the table that
 * encloses the current selection:
 *
 *  - insert a row above / below, or a column left / right;
 *  - delete the current row / column, or the whole table.
 *
 * Invariants kept after every structural edit:
 *  - the first row always holds `table_header` cells and every later row holds
 *    `table_cell` cells (inserting above or deleting the first row re-types the
 *    cells, preserving their content and alignment);
 *  - every row has at least one cell and the table has at least one row, so
 *    deleting the last row/column removes the whole table instead of creating
 *    an invalid document;
 *  - per-column widths / per-row heights on the table layout stay aligned with
 *    their cells (insert pushes `null`, delete splices the entry out);
 *  - the selection lands in a sensible cell of the updated table (the new cell
 *    after an insert, the adjacent cell after a delete).
 */
import type { Node as PMNode, Schema } from 'prosemirror-model';
import { TextSelection, type Command, type EditorState } from 'prosemirror-state';

import {
  normalizeColWidths,
  normalizeRowHeights,
  type DimensionList,
} from '../tableLayout';

export interface TableContext {
  /** Depth of the `table` node in `$from` (1 = direct child of doc). */
  tableDepth: number;
  /** Position immediately before the table node. */
  tablePos: number;
  table: PMNode;
  rowIndex: number;
  colIndex: number;
  row: PMNode;
  cell: PMNode;
  rowCount: number;
  colCount: number;
}

/** Locate the innermost table containing the selection start. */
export function findTableContext(state: EditorState): TableContext | null {
  const { $from } = state.selection;
  let tableDepth = -1;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.name === 'table') {
      tableDepth = depth;
      break;
    }
  }
  if (tableDepth < 1) return null;
  const table = $from.node(tableDepth);
  // A real caret inside a table sits below a row and a cell.
  const rowDepth = tableDepth + 1;
  if (rowDepth > $from.depth) return null;
  if ($from.node(rowDepth).type.name !== 'table_row') return null;
  const cellDepth = tableDepth + 2;
  if (cellDepth > $from.depth) return null;
  const cellType = $from.node(cellDepth).type.name;
  if (cellType !== 'table_cell' && cellType !== 'table_header') return null;

  const rowIndex = $from.index(tableDepth);
  const colIndex = $from.index(rowDepth);
  if (rowIndex < 0 || rowIndex >= table.childCount) return null;
  const row = table.child(rowIndex);
  if (colIndex < 0 || colIndex >= row.childCount) return null;
  return {
    tableDepth,
    tablePos: $from.before(tableDepth),
    table,
    rowIndex,
    colIndex,
    row,
    cell: row.child(colIndex),
    rowCount: table.childCount,
    colCount: columnCountOf(table),
  };
}

function columnCountOf(table: PMNode): number {
  let count = 0;
  table.forEach((row) => {
    if (row.childCount > count) count = row.childCount;
  });
  return Math.max(1, count);
}

/* -------------------------------------------------------------------------- */
/* Row / cell construction                                                     */
/* -------------------------------------------------------------------------- */

function collectRows(table: PMNode): PMNode[] {
  const rows: PMNode[] = [];
  table.forEach((row) => rows.push(row));
  return rows;
}

function cellTypeFor(schema: Schema, rowIndex: number, headerRow = true) {
  return headerRow && rowIndex === 0 ? schema.nodes.table_header : schema.nodes.table_cell;
}

function retypeCell(schema: Schema, cell: PMNode, rowIndex: number, headerRow = true): PMNode {
  const type = cellTypeFor(schema, rowIndex, headerRow);
  if (cell.type === type) return cell;
  return type.create(
    { align: cell.attrs.align ?? null, valign: cell.attrs.valign ?? null },
    cell.content,
    cell.marks,
  );
}

/**
 * Rebuild a table's rows so the first row holds headers (when the table has a
 * header row) and every other row holds body cells, preserving content and
 * alignment.
 */
function normalizeRows(schema: Schema, rows: readonly PMNode[], headerRow = true): PMNode[] {
  return rows.map((row, rowIndex) => {
    const type = cellTypeFor(schema, rowIndex, headerRow);
    const cells: PMNode[] = [];
    row.forEach((cell) => cells.push(retypeCell(schema, cell, rowIndex, headerRow)));
    // Every row needs at least one cell; a valid input is already non-empty.
    if (cells.length === 0) {
      cells.push(type.create(null, [schema.nodes.paragraph.create()]));
    }
    return schema.nodes.table_row.create(row.attrs, cells, row.marks);
  });
}

function emptyCell(
  schema: Schema,
  rowIndex: number,
  align: string | null = null,
  valign: string | null = null,
  headerRow = true,
): PMNode {
  return cellTypeFor(schema, rowIndex, headerRow).create({ align, valign }, [
    schema.nodes.paragraph.create(),
  ]);
}

function makeRow(
  schema: Schema,
  rowIndex: number,
  cols: number,
  align: string | null = null,
  headerRow = true,
): PMNode {
  const cells: PMNode[] = [];
  for (let c = 0; c < cols; c += 1) cells.push(emptyCell(schema, rowIndex, align, null, headerRow));
  return schema.nodes.table_row.create(null, cells);
}

function tableWith(schema: Schema, rows: PMNode[], attrs: Record<string, unknown>): PMNode {
  return schema.nodes.table.create(attrs, rows);
}

function headerRowOf(table: PMNode): boolean {
  return table.attrs.headerRow !== false;
}

function layoutAttrs(
  table: PMNode,
  overrides: { colWidths?: DimensionList | null; rowHeights?: DimensionList | null; headerRow?: boolean },
): Record<string, unknown> {
  return {
    colWidths: overrides.colWidths !== undefined ? overrides.colWidths : (table.attrs.colWidths ?? null),
    rowHeights: overrides.rowHeights !== undefined ? overrides.rowHeights : (table.attrs.rowHeights ?? null),
    headerRow: overrides.headerRow !== undefined ? overrides.headerRow : headerRowOf(table),
  };
}

/** Insert/delete entries in a dimension list, keeping auto entries as null. */
function spliceDimension(
  raw: unknown,
  normalize: (value: unknown) => DimensionList | null,
  index: number,
  deleteCount: number,
  insert: Array<number | null>,
): DimensionList | null {
  const current = normalize(raw);
  // An untouched layout stays untouched: inserting a row/column into a table
  // without stored row heights / column widths must not switch it to sized.
  if (current === null) return null;
  const next = current.slice();
  const at = Math.max(0, index);
  while (next.length < at) next.push(null);
  next.splice(at, deleteCount, ...insert);
  return normalize(next);
}

/* -------------------------------------------------------------------------- */
/* Selection placement                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Text position at the start of the first block inside cell (row, col).
 *
 * Positions allocated: table content starts at `tablePos + 1`, a row's cells
 * start one further, a cell's content one further, and the first inline
 * position inside that block is one more again.
 */
export function cellTextPosition(
  tablePos: number,
  table: PMNode,
  rowIndex: number,
  colIndex: number,
): number {
  const r = Math.max(0, Math.min(rowIndex, table.childCount - 1));
  let pos = tablePos + 1;
  for (let i = 0; i < r; i += 1) pos += table.child(i).nodeSize;
  pos += 1; // into the row
  const row = table.child(r);
  const c = Math.max(0, Math.min(colIndex, row.childCount - 1));
  for (let i = 0; i < c; i += 1) pos += row.child(i).nodeSize;
  pos += 1; // into the cell
  pos += 1; // into the cell's first block
  return pos;
}

function replaceTable(
  ctx: TableContext,
  newTable: PMNode,
  targetRow: number,
  targetCol: number,
): Command {
  return (state, dispatch) => {
    if (dispatch) {
      const tr = state.tr.replaceWith(
        ctx.tablePos,
        ctx.tablePos + ctx.table.nodeSize,
        newTable,
      );
      const raw = cellTextPosition(ctx.tablePos, newTable, targetRow, targetCol);
      const pos = Math.max(0, Math.min(raw, tr.doc.content.size));
      tr.setSelection(TextSelection.near(tr.doc.resolve(pos), 1)).scrollIntoView();
      dispatch(tr);
    }
    return true;
  };
}

function removeTable(schema: Schema, ctx: TableContext): Command {
  return (state, dispatch) => {
    if (dispatch) {
      const tr = state.tr;
      const parent = state.selection.$from.node(ctx.tableDepth - 1);
      const onlyChild = parent.childCount === 1;
      if (onlyChild) {
        // Keep the document valid (doc/blockquote/cell require block+): an
        // empty table becomes an empty paragraph.
        tr.replaceWith(
          ctx.tablePos,
          ctx.tablePos + ctx.table.nodeSize,
          schema.nodes.paragraph.create(),
        );
        const pos = Math.min(ctx.tablePos + 1, tr.doc.content.size);
        tr.setSelection(TextSelection.near(tr.doc.resolve(pos), 1));
      } else {
        tr.delete(ctx.tablePos, ctx.tablePos + ctx.table.nodeSize);
        const pos = Math.min(ctx.tablePos, tr.doc.content.size);
        tr.setSelection(TextSelection.near(tr.doc.resolve(pos), -1));
      }
      dispatch(tr);
    }
    return true;
  };
}

/* -------------------------------------------------------------------------- */
/* Row commands                                                                */
/* -------------------------------------------------------------------------- */

function insertRowAt(schema: Schema, where: 'above' | 'below'): Command {
  return (state, dispatch) => {
    const ctx = findTableContext(state);
    if (!ctx) return false;
    const headerRow = headerRowOf(ctx.table);
    const insertIndex = where === 'above' ? ctx.rowIndex : ctx.rowIndex + 1;
    const rows = collectRows(ctx.table);
    const fresh = makeRow(schema, insertIndex, ctx.colCount, null, headerRow);
    const nextRows = normalizeRows(
      schema,
      [...rows.slice(0, insertIndex), fresh, ...rows.slice(insertIndex)],
      headerRow,
    );
    const rowHeights = spliceDimension(
      ctx.table.attrs.rowHeights,
      normalizeRowHeights,
      insertIndex,
      0,
      [null],
    );
    const nextTable = tableWith(schema, nextRows, layoutAttrs(ctx.table, { rowHeights }));
    return replaceTable(ctx, nextTable, insertIndex, ctx.colIndex)(state, dispatch);
  };
}

export function insertRowAbove(schema: Schema): Command {
  return insertRowAt(schema, 'above');
}

export function insertRowBelow(schema: Schema): Command {
  return insertRowAt(schema, 'below');
}

export function deleteRow(schema: Schema): Command {
  return (state, dispatch) => {
    const ctx = findTableContext(state);
    if (!ctx) return false;
    if (ctx.rowCount <= 1) return removeTable(schema, ctx)(state, dispatch);
    const rows = collectRows(ctx.table).filter((_, index) => index !== ctx.rowIndex);
    const nextRows = normalizeRows(schema, rows, headerRowOf(ctx.table));
    const rowHeights = spliceDimension(
      ctx.table.attrs.rowHeights,
      normalizeRowHeights,
      ctx.rowIndex,
      1,
      [],
    );
    const nextTable = tableWith(schema, nextRows, layoutAttrs(ctx.table, { rowHeights }));
    const targetRow = Math.min(ctx.rowIndex, nextRows.length - 1);
    return replaceTable(ctx, nextTable, targetRow, ctx.colIndex)(state, dispatch);
  };
}

/* -------------------------------------------------------------------------- */
/* Column commands                                                             */
/* -------------------------------------------------------------------------- */

function insertColumnAt(schema: Schema, where: 'left' | 'right'): Command {
  return (state, dispatch) => {
    const ctx = findTableContext(state);
    if (!ctx) return false;
    const headerRow = headerRowOf(ctx.table);
    const insertCol = where === 'left' ? ctx.colIndex : ctx.colIndex + 1;
    const rows = collectRows(ctx.table);
    const nextRawRows: PMNode[] = rows.map((row, rowIndex) => {
      const cells: PMNode[] = [];
      row.forEach((cell) => cells.push(cell));
      const at = Math.min(insertCol, cells.length);
      const neighbor = cells[Math.min(at, cells.length - 1)];
      const align = neighbor && typeof neighbor.attrs.align === 'string' ? neighbor.attrs.align : null;
      const valign = neighbor && typeof neighbor.attrs.valign === 'string' ? neighbor.attrs.valign : null;
      cells.splice(at, 0, emptyCell(schema, rowIndex, align, valign, headerRow));
      return schema.nodes.table_row.create(row.attrs, cells, row.marks);
    });
    const nextRows = normalizeRows(schema, nextRawRows, headerRow);
    const colWidths = spliceDimension(
      ctx.table.attrs.colWidths,
      normalizeColWidths,
      insertCol,
      0,
      [null],
    );
    const nextTable = tableWith(schema, nextRows, layoutAttrs(ctx.table, { colWidths }));
    // The inserted cell ends up at min(insertCol, row length); use its actual
    // index on the current row so ragged tables still land in the new cell.
    const targetCol = Math.min(insertCol, ctx.row.childCount);
    return replaceTable(ctx, nextTable, ctx.rowIndex, targetCol)(state, dispatch);
  };
}

export function insertColumnLeft(schema: Schema): Command {
  return insertColumnAt(schema, 'left');
}

export function insertColumnRight(schema: Schema): Command {
  return insertColumnAt(schema, 'right');
}

export function deleteColumn(schema: Schema): Command {
  return (state, dispatch) => {
    const ctx = findTableContext(state);
    if (!ctx) return false;
    if (ctx.colCount <= 1) return removeTable(schema, ctx)(state, dispatch);
    const nextRawRows: PMNode[] = [];
    ctx.table.forEach((row) => {
      const cells: PMNode[] = [];
      let cellIndex = 0;
      row.forEach((cell) => {
        if (cellIndex !== ctx.colIndex) cells.push(cell);
        cellIndex += 1;
      });
      // A ragged row made empty by the deletion is dropped; a valid table
      // normally keeps at least one cell in every row.
      if (cells.length > 0) nextRawRows.push(schema.nodes.table_row.create(row.attrs, cells, row.marks));
    });
    if (nextRawRows.length === 0) return removeTable(schema, ctx)(state, dispatch);
    const nextRows = normalizeRows(schema, nextRawRows, headerRowOf(ctx.table));
    const colWidths = spliceDimension(
      ctx.table.attrs.colWidths,
      normalizeColWidths,
      ctx.colIndex,
      1,
      [],
    );
    const nextTable = tableWith(schema, nextRows, layoutAttrs(ctx.table, { colWidths }));
    const targetRow = Math.min(ctx.rowIndex, nextRows.length - 1);
    const targetCol = Math.min(ctx.colIndex, nextRows[targetRow].childCount - 1);
    return replaceTable(ctx, nextTable, targetRow, targetCol)(state, dispatch);
  };
}

export function deleteTable(schema: Schema): Command {
  return (state, dispatch) => {
    const ctx = findTableContext(state);
    if (!ctx) return false;
    return removeTable(schema, ctx)(state, dispatch);
  };
}

/** Toggle the first row between a header row and ordinary body cells. */
export function toggleTableHeader(schema: Schema): Command {
  return (state, dispatch) => {
    const ctx = findTableContext(state);
    if (!ctx) return false;
    const headerRow = !headerRowOf(ctx.table);
    const rows = collectRows(ctx.table);
    const nextRows = normalizeRows(schema, rows, headerRow);
    const nextTable = tableWith(schema, nextRows, layoutAttrs(ctx.table, { headerRow }));
    return replaceTable(ctx, nextTable, ctx.rowIndex, ctx.colIndex)(state, dispatch);
  };
}

/**
 * Tab inside a table: move to the next cell, wrap to the next row, or append
 * a new row after the last cell and move into its first cell.
 */
export function goToNextCell(schema: Schema): Command {
  return (state, dispatch) => {
    const ctx = findTableContext(state);
    if (!ctx) return false;
    let rowIndex = ctx.rowIndex;
    let colIndex = ctx.colIndex;
    if (colIndex + 1 < ctx.row.childCount) {
      colIndex += 1;
    } else if (rowIndex + 1 < ctx.rowCount) {
      rowIndex += 1;
      colIndex = 0;
    } else {
      // Last cell: append a row and land in its first cell.
      const headerRow = headerRowOf(ctx.table);
      const rows = collectRows(ctx.table);
      const fresh = makeRow(schema, ctx.rowCount, ctx.colCount, null, headerRow);
      const nextRows = normalizeRows(schema, [...rows, fresh], headerRow);
      const rowHeights = spliceDimension(
        ctx.table.attrs.rowHeights,
        normalizeRowHeights,
        ctx.rowCount,
        0,
        [null],
      );
      const nextTable = tableWith(schema, nextRows, layoutAttrs(ctx.table, { rowHeights }));
      return replaceTable(ctx, nextTable, ctx.rowCount, 0)(state, dispatch);
    }
    if (dispatch) {
      const raw = cellTextPosition(ctx.tablePos, ctx.table, rowIndex, colIndex);
      const pos = Math.max(0, Math.min(raw, state.doc.content.size));
      const tr = state.tr.setSelection(TextSelection.near(state.doc.resolve(pos), 1));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/** Shift-Tab inside a table: move to the previous cell; stay put at the first. */
export function goToPrevCell(_schema: Schema): Command {
  return (state, dispatch) => {
    const ctx = findTableContext(state);
    if (!ctx) return false;
    let rowIndex = ctx.rowIndex;
    let colIndex = ctx.colIndex;
    if (colIndex > 0) {
      colIndex -= 1;
    } else if (rowIndex > 0) {
      rowIndex -= 1;
      const prevRow = ctx.table.child(rowIndex);
      colIndex = Math.max(0, prevRow.childCount - 1);
    } else {
      rowIndex = 0;
      colIndex = 0;
    }
    if (dispatch) {
      const raw = cellTextPosition(ctx.tablePos, ctx.table, rowIndex, colIndex);
      const pos = Math.max(0, Math.min(raw, state.doc.content.size));
      const tr = state.tr.setSelection(TextSelection.near(state.doc.resolve(pos), 1));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}
