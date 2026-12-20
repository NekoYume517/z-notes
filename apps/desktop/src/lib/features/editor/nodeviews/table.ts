/**
 * Node view for `table`.
 *
 * Keeps the existing table DOM (`<table>` + `<colgroup>` + ProseMirror-owned
 * `<tbody>` contentDOM + resize handles) and adds viewport windowing for big
 * tables:
 *
 *  - wide tables (>= WIDE_TABLE_COLUMNS columns) use `table-layout: fixed`
 *    with explicit pixel `<col>` widths and horizontal scrolling;
 *  - tall tables (>= ROW_WINDOW_MIN_ROWS rows) render only rows near the
 *    vertical viewport: offscreen rows are hidden with `display: none` and two
 *    spacer rows carry cached measured heights so the scroll height and row
 *    positions stay stable;
 *  - wide tables likewise keep only columns near the horizontal scroll
 *    position: offscreen cells are `display: none` and spacer cells/columns
 *    preserve the original horizontal offsets;
 *  - selection / find / keyboard navigation reveal the focused row/column
 *    synchronously before ProseMirror syncs the DOM selection.
 *
 * Every row/cell node stays in the DOM and ProseMirror's model is untouched,
 * so editing, selection, copy, undo and Markdown save work as before.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { AllSelection } from 'prosemirror-state';
import type { EditorView, NodeView } from 'prosemirror-view';

import {
  DEFAULT_COL_WIDTH,
  DEFAULT_ROW_HEIGHT,
  clampColumnWidth,
  clampRowHeight,
  fitColumnWidths,
  hasDimensionValues,
  normalizeColWidths,
  normalizeRowHeights,
  sameDimensionList,
} from '../tableLayout';
import {
  createTableResizeController,
  type TableResizeChange,
  type TableResizeController,
  type PointerEventLike,
} from './tableResize';

/** Hit zone width/height centred on the border line (±6px on each side). */
const HANDLE_SIZE = 12;
const HANDLE_HALF = HANDLE_SIZE / 2;

/** Tables with at least this many columns use fixed layout + horizontal scroll. */
export const WIDE_TABLE_COLUMNS = 16;
export const ROW_WINDOW_MIN_ROWS = 40;
export const COLUMN_WINDOW_MIN_COLUMNS = WIDE_TABLE_COLUMNS;
export const ROW_BUFFER_PX = 180;
export const COLUMN_BUFFER_PX = 160;
export const DEFAULT_ROW_ESTIMATE = 33;
/** Rows/columns rendered before the first real geometry measurement. */
const INITIAL_WINDOW_ROWS = 30;
const INITIAL_WINDOW_COLUMNS = 10;

export const ROW_OFF_CLASS = 'znote-row-off';
export const COL_OFF_CLASS = 'znote-col-off';
export const ROW_SPACER_CLASS = 'znote-table-row-spacer';
export const COL_SPACER_CLASS = 'znote-table-col-spacer';

/** Contiguous row range `[start, end]` intersecting the buffered viewport. */
export function visibleRowRange(
  heights: readonly number[],
  viewTop: number,
  viewBottom: number,
  bufferPx: number = ROW_BUFFER_PX,
): { start: number; end: number } {
  const count = heights.length;
  if (count === 0) return { start: 0, end: -1 };
  const top = viewTop - bufferPx;
  const bottom = viewBottom + bufferPx;
  let y = 0;
  let start = -1;
  let end = -1;
  for (let i = 0; i < count; i += 1) {
    const next = y + Math.max(0.5, heights[i]);
    if (next >= top && y <= bottom) {
      if (start < 0) start = i;
      end = i;
    }
    if (y > bottom) break;
    y = next;
  }
  if (start < 0) return { start: 0, end: 0 };
  return { start, end };
}

/** Contiguous column range `[start, end]` intersecting the horizontal viewport. */
export function visibleColumnRange(
  widths: readonly number[],
  scrollLeft: number,
  clientWidth: number,
  bufferPx: number = COLUMN_BUFFER_PX,
): { start: number; end: number } {
  const count = widths.length;
  if (count === 0) return { start: 0, end: -1 };
  const left = Math.max(0, scrollLeft) - bufferPx;
  const right = Math.max(0, scrollLeft) + Math.max(1, clientWidth) + bufferPx;
  let x = 0;
  let start = -1;
  let end = -1;
  for (let i = 0; i < count; i += 1) {
    const next = x + Math.max(1, widths[i]);
    if (next >= left && x <= right) {
      if (start < 0) start = i;
      end = i;
    }
    if (x > right) break;
    x = next;
  }
  if (start < 0) return { start: 0, end: 0 };
  return { start, end };
}

interface WindowController {
  getPos: () => number | undefined;
  revealPosition: (doc: PMNode, pos: number) => void;
}

const controllersByView = new WeakMap<EditorView, Set<WindowController>>();

function registerController(view: EditorView | null, controller: WindowController): void {
  if (!view) return;
  let set = controllersByView.get(view);
  if (!set) {
    set = new Set();
    controllersByView.set(view, set);
  }
  set.add(controller);
}

function unregisterController(view: EditorView | null, controller: WindowController): void {
  if (!view) return;
  controllersByView.get(view)?.delete(controller);
}

/** Reveal the table cells containing a document position (selection/find). */
export function revealTablePosition(
  view: EditorView | null | undefined,
  doc: PMNode,
  pos: number,
): void {
  if (!view) return;
  const set = controllersByView.get(view);
  if (!set || set.size === 0) return;
  for (const controller of set) {
    try {
      controller.revealPosition(doc, pos);
    } catch {
      // Detached / stale table view.
    }
  }
}

/** Reveal table cells for selection endpoints before ProseMirror syncs DOM selection. */
export function revealTableSelection(
  view: EditorView | null | undefined,
  doc: PMNode,
  selection: { from: number; to: number; anchor: number; head: number; empty: boolean },
): void {
  if (!view) return;
  if (selection instanceof AllSelection) return;
  if (selection.to - selection.from > 1_500) return;
  revealTablePosition(view, doc, selection.head);
  if (!selection.empty && selection.anchor !== selection.head) {
    revealTablePosition(view, doc, selection.anchor);
  }
}

function columnCountOf(node: PMNode): number {
  let count = 0;
  node.forEach((row) => {
    if (row.childCount > count) count = row.childCount;
  });
  return count;
}

function rowElements(tbody: HTMLElement): HTMLElement[] {
  return Array.from(tbody.children).filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement &&
      child.tagName === 'TR' &&
      !child.classList.contains(ROW_SPACER_CLASS),
  );
}

function realCells(row: HTMLElement): HTMLElement[] {
  const cells: HTMLElement[] = [];
  for (const child of Array.from(row.children)) {
    if (
      child instanceof HTMLElement &&
      (child.tagName === 'TD' || child.tagName === 'TH') &&
      !child.classList.contains(COL_SPACER_CLASS)
    ) {
      cells.push(child);
    }
  }
  return cells;
}

/**
 * Minimal node view for `table_row`: style-attribute edits on the row (height,
 * owned by the table node view) are not document changes.
 */
export function createTableRowNodeView(node: PMNode): NodeView {
  let current = node;
  const tr = document.createElement('tr');
  return {
    dom: tr,
    contentDOM: tr,
    update(nextNode: PMNode): boolean {
      if (nextNode.type !== current.type) return false;
      current = nextNode;
      return true;
    },
    ignoreMutation(mutation): boolean {
      if (mutation.type === 'attributes') return true;
      if (mutation.type === 'childList') {
        const nodes = [...Array.from(mutation.addedNodes), ...Array.from(mutation.removedNodes)];
        if (
          nodes.length > 0 &&
          nodes.every((n) => n instanceof HTMLElement && n.classList.contains(COL_SPACER_CLASS))
        ) {
          return true;
        }
      }
      return false;
    },
    stopEvent(): boolean {
      return false;
    },
  };
}

export function createTableNodeView(
  node: PMNode,
  view: EditorView | null,
  getPos: (() => number | undefined) | null,
): NodeView {
  let current = node;
  let destroyed = false;
  let scheduled = false;
  let observer: MutationObserver | undefined;
  let classObserver: MutationObserver | undefined;
  let editorRootObserver: MutationObserver | undefined;
  let editorRootEl: HTMLElement | null = null;

  const wrap = document.createElement('div');
  wrap.className = 'znote-table-wrap';

  const scroll = document.createElement('div');
  scroll.className = 'znote-table-scroll';

  const table = document.createElement('table');
  const colgroup = document.createElement('colgroup');
  const tbody = document.createElement('tbody');
  table.append(colgroup, tbody);

  const handles = document.createElement('div');
  handles.className = 'znote-table-handles';
  scroll.append(table, handles);
  wrap.append(scroll);

  const colHandles: HTMLElement[] = [];
  const rowHandles: HTMLElement[] = [];

  /* ---------------------------------------------------------------------- */
  /* State                                                                   */
  /* ---------------------------------------------------------------------- */

  let rowsCount = current.childCount;
  let colsCount = columnCountOf(current);
  let wide = colsCount >= WIDE_TABLE_COLUMNS;
  let storedRowHeights: Array<number | null> | null = normalizeRowHeights(current.attrs.rowHeights);
  let layoutColWidths: number[] = [];
  let layoutColChars: string[] | null = null;
  let layoutSized = false;
  let rowHeightsMeasured: Array<number | null> = [];
  let defaultRowHeight = 0;
  let rowsCache: HTMLElement[] | null = null;
  let rowWindowActive = false;
  let colWindowActive = false;
  let currentRowStart = 0;
  let currentRowEnd = Math.max(0, rowsCount - 1);
  let currentColStart = 0;
  let currentColEnd = Math.max(0, colsCount - 1);
  let rowSpacerTop: HTMLTableRowElement | null = null;
  let rowSpacerBottom: HTMLTableRowElement | null = null;
  let suppressTableObserver = false;
  let windowFrame: number | null = null;
  let lastScrollLeft = -1;
  let lastRootScrollTop = -1;
  let lastRootClientHeight = -1;
  let lastScrollClientWidth = -1;
  let rootScroller: HTMLElement | null = null;
  let scrollListenersBound = false;
  let rowsNeedHeightApply = false;
  let columnsDirty = false;
  let hotCol: number | null = null;
  let hotRow: number | null = null;
  let handlesSynced = false;
  let handleSyncTimer: ReturnType<typeof setTimeout> | undefined;

  const controller: WindowController = {
    getPos: () => getPos?.(),
    revealPosition: (doc, pos) => revealPosition(doc, pos),
  };
  registerController(view, controller);

  const pmDomObserver = (): { stopped?: <R>(cb: () => R) => R } | null => {
    if (!view) return null;
    const candidate = (view as unknown as {
      domObserver?: { stopped?: <R>(cb: () => R) => R };
    }).domObserver;
    return candidate ?? null;
  };

  /** Run DOM mutations without ProseMirror / local observers seeing them. */
  let stopDepth = 0;
  function withStopped<T>(fn: () => T): T {
    if (stopDepth > 0) {
      stopDepth += 1;
      suppressTableObserver = true;
      try {
        return fn();
      } finally {
        stopDepth -= 1;
        suppressTableObserver = stopDepth > 0;
        try {
          observer?.takeRecords();
        } catch {
          // Disconnected.
        }
      }
    }
    const run = (): T => {
      stopDepth += 1;
      suppressTableObserver = true;
      try {
        return fn();
      } finally {
        stopDepth -= 1;
        suppressTableObserver = false;
        try {
          observer?.takeRecords();
        } catch {
          // Disconnected.
        }
      }
    };
    const pm = pmDomObserver();
    if (pm && typeof pm.stopped === 'function') return pm.stopped(run);
    return run();
  }

  function getRows(): HTMLElement[] {
    if (!rowsCache) rowsCache = rowElements(tbody);
    return rowsCache;
  }

  function ensureRowState(): void {
    const rows = getRows();
    if (rowHeightsMeasured.length !== rows.length) {
      const next = new Array<number | null>(rows.length).fill(null);
      const shared = Math.min(rowHeightsMeasured.length, rows.length);
      for (let i = 0; i < shared; i += 1) next[i] = rowHeightsMeasured[i];
      rowHeightsMeasured = next;
    }
  }

  function effectiveRowHeight(index: number): number {
    const stored = storedRowHeights?.[index];
    if (typeof stored === 'number' && stored > 0) return stored;
    const measured = rowHeightsMeasured[index];
    if (typeof measured === 'number' && measured > 0) return measured;
    return defaultRowHeight > 0 ? defaultRowHeight : DEFAULT_ROW_ESTIMATE;
  }

  function rowHeightList(count: number): number[] {
    const heights = new Array<number>(count);
    for (let i = 0; i < count; i += 1) heights[i] = effectiveRowHeight(i);
    return heights;
  }

  function sumHeights(heights: readonly number[], start: number, end: number): number {
    let total = 0;
    for (let i = start; i < end; i += 1) total += heights[i] ?? 0;
    return total;
  }

  function sumColumnWidths(widths: readonly number[], start: number, end: number): number {
    let total = 0;
    for (let i = start; i < end; i += 1) total += widths[i] ?? 0;
    return total;
  }

  function ensureRowSpacers(): void {
    if (typeof document === 'undefined') return;
    const make = (): HTMLTableRowElement => {
      const tr = document.createElement('tr');
      tr.className = ROW_SPACER_CLASS;
      tr.setAttribute('aria-hidden', 'true');
      const td = document.createElement('td');
      td.className = 'znote-table-spacer-cell';
      tr.appendChild(td);
      return tr;
    };
    if (!rowSpacerTop) rowSpacerTop = make();
    if (!rowSpacerBottom) rowSpacerBottom = make();
  }

  function removeRowSpacers(): void {
    rowSpacerTop?.remove();
    rowSpacerBottom?.remove();
    rowSpacerTop = null;
    rowSpacerBottom = null;
  }

  function syncSpacerRows(columnSpan: number): void {
    if (!rowSpacerTop || !rowSpacerBottom) return;
    if (tbody.firstChild !== rowSpacerTop) tbody.insertBefore(rowSpacerTop, tbody.firstChild);
    if (tbody.lastChild !== rowSpacerBottom) tbody.appendChild(rowSpacerBottom);
    for (const tr of [rowSpacerTop, rowSpacerBottom]) {
      const td = tr.firstElementChild as HTMLTableCellElement | null;
      if (td && td.colSpan !== columnSpan) td.colSpan = columnSpan;
    }
  }

  function setRowSpacerHeights(top: number, bottom: number): void {
    if (!rowSpacerTop || !rowSpacerBottom) return;
    const apply = (tr: HTMLTableRowElement, height: number): void => {
      const value = `${Math.max(0, Math.round(height * 1000) / 1000)}px`;
      if (tr.style.height !== value) tr.style.height = value;
      const td = tr.firstElementChild as HTMLElement | null;
      if (td && td.style.height !== value) td.style.height = value;
    };
    apply(rowSpacerTop, top);
    apply(rowSpacerBottom, bottom);
  }

  function setRowDisplayed(index: number, displayed: boolean): void {
    const row = getRows()[index];
    if (!row) return;
    if (displayed) row.classList.remove(ROW_OFF_CLASS);
    else row.classList.add(ROW_OFF_CLASS);
  }

  function ensureCellSpacer(row: HTMLElement, side: 'left' | 'right'): HTMLElement {
    const existing = row.querySelector<HTMLElement>(
      `:scope > .${COL_SPACER_CLASS}[data-side="${side}"]`,
    );
    if (existing) return existing;
    const td = document.createElement('td');
    td.className = COL_SPACER_CLASS;
    td.dataset.side = side;
    td.setAttribute('aria-hidden', 'true');
    td.setAttribute('contenteditable', 'false');
    if (side === 'left') row.insertBefore(td, row.firstChild);
    else row.appendChild(td);
    return td;
  }

  function removeCellSpacers(row: HTMLElement): void {
    for (const child of Array.from(row.children)) {
      if (child instanceof HTMLElement && child.classList.contains(COL_SPACER_CLASS)) {
        child.remove();
      }
    }
  }

  function syncSpacerCell(row: HTMLElement, side: 'left' | 'right', width: number): void {
    const existing = row.querySelector<HTMLElement>(
      `:scope > .${COL_SPACER_CLASS}[data-side="${side}"]`,
    );
    if (width > 0) {
      const spacer = existing ?? ensureCellSpacer(row, side);
      const value = `${width}px`;
      if (spacer.style.width !== value) spacer.style.width = value;
    } else if (existing) {
      existing.remove();
    }
  }

  /** Apply current column window to one row. */
  function applyColumnsToRow(row: HTMLElement, leftWidth: number, rightWidth: number): void {
    const cells = realCells(row);
    if (!colWindowActive) {
      for (const cell of cells) cell.classList.remove(COL_OFF_CLASS);
      removeCellSpacers(row);
      return;
    }
    for (let c = 0; c < cells.length; c += 1) {
      const off = c < currentColStart || c > currentColEnd;
      if (off) cells[c].classList.add(COL_OFF_CLASS);
      else cells[c].classList.remove(COL_OFF_CLASS);
    }
    syncSpacerCell(row, 'left', leftWidth);
    syncSpacerCell(row, 'right', rightWidth);
  }

  function layoutColumnSpan(): number {
    if (!colWindowActive) return Math.max(1, colsCount);
    const left = sumColumnWidths(layoutColWidths, 0, currentColStart) > 0 ? 1 : 0;
    const right = sumColumnWidths(layoutColWidths, currentColEnd + 1, colsCount) > 0 ? 1 : 0;
    return Math.max(1, currentColEnd - currentColStart + 1 + left + right);
  }

  function renderColgroup(leftWidth: number, rightWidth: number): void {
    while (colgroup.firstChild) colgroup.removeChild(colgroup.firstChild);
    if (!layoutSized) {
      table.style.tableLayout = '';
      table.style.width = '';
      delete wrap.dataset.sized;
      delete wrap.dataset.wide;
      return;
    }
    if (wide) {
      wrap.dataset.wide = 'true';
      const addCol = (widthPx: number, original: number | null): void => {
        const col = document.createElement('col');
        col.style.width = `${widthPx}px`;
        if (original !== null) col.dataset.col = String(original);
        colgroup.appendChild(col);
      };
      if (colWindowActive) {
        if (leftWidth > 0) addCol(leftWidth, null);
        for (let c = currentColStart; c <= currentColEnd; c += 1) {
          addCol(layoutColWidths[c] ?? DEFAULT_COL_WIDTH, c);
        }
        if (rightWidth > 0) addCol(rightWidth, null);
      } else {
        for (let c = 0; c < colsCount; c += 1) {
          addCol(layoutColWidths[c] ?? DEFAULT_COL_WIDTH, c);
        }
      }
      table.style.tableLayout = 'fixed';
      table.style.width = `${sumColumnWidths(layoutColWidths, 0, colsCount)}px`;
      wrap.dataset.sized = 'true';
      return;
    }
    delete wrap.dataset.wide;
    if (layoutColChars) {
      for (let c = 0; c < colsCount; c += 1) {
        const col = document.createElement('col');
        col.style.width = layoutColChars[c] ?? '0%';
        col.dataset.col = String(c);
        colgroup.appendChild(col);
      }
    } else {
      for (let c = 0; c < colsCount; c += 1) {
        const col = document.createElement('col');
        col.style.width = `${layoutColWidths[c] ?? DEFAULT_COL_WIDTH}px`;
        col.dataset.col = String(c);
        colgroup.appendChild(col);
      }
    }
    table.style.tableLayout = 'fixed';
    table.style.width = layoutColChars ? '100%' : `${sumColumnWidths(layoutColWidths, 0, colsCount)}px`;
    wrap.dataset.sized = 'true';
  }

  /* ---------------------------------------------------------------------- */
  /* Handles                                                                 */
  /* ---------------------------------------------------------------------- */

  function setHot(col: number | null, row: number | null): void {
    if (col !== hotCol) {
      if (hotCol !== null) delete colHandles[hotCol]?.dataset.hot;
      if (col !== null && colHandles[col]) colHandles[col].dataset.hot = 'true';
      hotCol = col;
    }
    if (row !== hotRow) {
      if (hotRow !== null) delete rowHandles[hotRow]?.dataset.hot;
      if (row !== null && rowHandles[row]) rowHandles[row].dataset.hot = 'true';
      hotRow = row;
    }
  }

  function clearHot(): void {
    setHot(null, null);
  }

  function makeHandle(kind: 'col' | 'row', index: number): HTMLElement {
    const el = document.createElement('div');
    el.className = kind === 'col' ? 'znote-col-handle' : 'znote-row-handle';
    el.setAttribute('role', 'separator');
    el.setAttribute('aria-orientation', kind === 'col' ? 'vertical' : 'horizontal');
    el.setAttribute('aria-label', kind === 'col' ? `调整第 ${index + 1} 列宽度` : `调整第 ${index + 1} 行高度`);
    el.setAttribute('title', kind === 'col' ? '拖动调整列宽' : '拖动调整行高');
    el.draggable = false;
    if (kind === 'col') el.dataset.col = String(index);
    else el.dataset.row = String(index);
    return el;
  }

  function syncHandleElements(): void {
    syncHandleList(colHandles, 'col', colsCount);
    syncHandleList(rowHandles, 'row', rowsCount);
  }

  function syncHandleList(list: HTMLElement[], kind: 'col' | 'row', count: number): void {
    if (list.length === count) {
      for (let i = 0; i < count; i += 1) {
        if (list[i].dataset[kind] !== String(i)) {
          list[i].dataset[kind] = String(i);
          list[i].setAttribute(
            'aria-label',
            kind === 'col' ? `调整第 ${i + 1} 列宽度` : `调整第 ${i + 1} 行高度`,
          );
        }
      }
      return;
    }
    while (list.length > count) list.pop()?.remove();
    while (list.length < count) {
      const created = makeHandle(kind, list.length);
      handles.appendChild(created);
      list.push(created);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Layout                                                                  */
  /* ---------------------------------------------------------------------- */

  function computeColumnLayout(override: readonly number[] | null): {
    widths: number[];
    chars: string[] | null;
    sized: boolean;
  } {
    const cols = colsCount;
    const wideTable = cols >= WIDE_TABLE_COLUMNS;
    if (override === null) {
      const normalized = normalizeColWidths(current.attrs.colWidths);
      if ((!hasDimensionValues(normalized) || cols === 0) && !wideTable) {
        return { widths: [], chars: null, sized: false };
      }
      const widths: number[] = [];
      for (let i = 0; i < cols; i += 1) {
        const stored = normalized?.[i];
        widths.push(typeof stored === 'number' ? clampColumnWidth(stored) : DEFAULT_COL_WIDTH);
      }
      if (wideTable) return { widths, chars: null, sized: true };
      return { widths, chars: fitColumnWidths(widths, scroll.clientWidth), sized: true };
    }
    const widths: number[] = [];
    for (let i = 0; i < cols; i += 1) {
      widths.push(clampColumnWidth(override[i] ?? DEFAULT_COL_WIDTH));
    }
    if (wideTable) return { widths, chars: null, sized: true };
    return { widths, chars: fitColumnWidths(widths, scroll.clientWidth), sized: true };
  }

  function applyColumnWidthsOverride(widths: readonly number[] | null): void {
    const layout = computeColumnLayout(widths);
    layoutSized = layout.sized;
    layoutColWidths = layout.widths;
    layoutColChars = layout.chars;
    wide = colsCount >= WIDE_TABLE_COLUMNS;
    const leftWidth = colWindowActive ? sumColumnWidths(layoutColWidths, 0, currentColStart) : 0;
    const rightWidth = colWindowActive
      ? sumColumnWidths(layoutColWidths, currentColEnd + 1, colsCount)
      : 0;
    withStopped(() => {
      renderColgroup(leftWidth, rightWidth);
      if (colWindowActive) {
        const rows = getRows();
        const from = rowWindowActive ? currentRowStart : 0;
        const to = rowWindowActive ? currentRowEnd : rows.length - 1;
        for (let i = from; i <= to && i < rows.length; i += 1) {
          if (!rows[i].classList.contains(ROW_OFF_CLASS)) {
            applyColumnsToRow(rows[i], leftWidth, rightWidth);
          }
        }
      }
    });
  }

  function applyRowHeightsOverride(rowIndex: number | null, height: number | null): void {
    const rows = getRows();
    withStopped(() => {
      if (rowIndex !== null && height !== null) {
        const row = rows[rowIndex];
        if (row) row.style.height = `${clampRowHeight(height)}px`;
        return;
      }
      const heights = storedRowHeights;
      for (let i = 0; i < rows.length; i += 1) {
        const stored = heights?.[i];
        const value = typeof stored === 'number' ? `${stored}px` : '';
        if (rows[i].style.height !== value) rows[i].style.height = value;
      }
    });
  }

  function applyTableLayout(): void {
    applyColumnWidthsOverride(null);
    applyRowHeightsOverride(null, null);
  }

  /* ---------------------------------------------------------------------- */
  /* Viewport window                                                         */
  /* ---------------------------------------------------------------------- */

  function revealPosition(doc: PMNode, pos: number): void {
    if (destroyed || !getPos) return;
    const tablePos = getPos();
    if (typeof tablePos !== 'number') return;
    if (pos < tablePos || pos > tablePos + current.nodeSize) return;
    let row = 0;
    let col = 0;
    try {
      const inside = Math.max(tablePos + 1, Math.min(pos, tablePos + current.nodeSize - 1));
      const $pos = doc.resolve(inside);
      for (let depth = 1; depth <= $pos.depth; depth += 1) {
        if ($pos.node(depth).type.name === 'table') {
          row = $pos.index(depth);
          col = $pos.depth > depth + 1 ? $pos.index(depth + 1) : 0;
          break;
        }
      }
    } catch {
      return;
    }
    row = Math.max(0, Math.min(rowsCount - 1, row));
    col = Math.max(0, Math.min(colsCount - 1, col));
    const rowNeedsReveal =
      rowsCount >= ROW_WINDOW_MIN_ROWS && (!rowWindowActive || row < currentRowStart || row > currentRowEnd);
    const colNeedsReveal =
      wide &&
      colsCount >= COLUMN_WINDOW_MIN_COLUMNS &&
      (!colWindowActive || col < currentColStart || col > currentColEnd);
    if (rowNeedsReveal || colNeedsReveal) {
      updateWindows({ row, col });
    }
    // Bring the focused column into the horizontal table viewport (find,
    // Tab/arrow navigation, search jumps, remote carets).
    if (wide && layoutColWidths.length > 0 && scroll.clientWidth > 0) {
      const cellLeft = sumColumnWidths(layoutColWidths, 0, col);
      const cellWidth = layoutColWidths[col] ?? DEFAULT_COL_WIDTH;
      const viewLeft = scroll.scrollLeft;
      const viewRight = viewLeft + scroll.clientWidth;
      if (cellLeft < viewLeft) scroll.scrollLeft = cellLeft;
      else if (cellLeft + cellWidth > viewRight) {
        scroll.scrollLeft = cellLeft + cellWidth - scroll.clientWidth;
      }
    }
  }

  function scheduleWindowUpdate(): void {
    if (destroyed || windowFrame !== null) return;
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16) as unknown as number;
    windowFrame = raf(() => {
      windowFrame = null;
      updateWindows();
    });
  }

  function ensureScroller(): HTMLElement | null {
    if (!rootScroller) {
      const candidate =
        scroll.closest<HTMLElement>('.editor-scroll') ??
        (view?.dom as HTMLElement | null)?.closest?.<HTMLElement>('.editor-scroll') ??
        null;
      if (candidate) {
        rootScroller = candidate;
        if (!scrollListenersBound && !destroyed) {
          candidate.addEventListener('scroll', onViewportScroll, { passive: true });
          scroll.addEventListener('scroll', onViewportScroll, { passive: true });
          scrollListenersBound = true;
        }
        if (!editorRootEl && typeof MutationObserver !== 'undefined') {
          const root = candidate.closest<HTMLElement>('.znote-editor');
          if (root) {
            editorRootEl = root;
            editorRootObserver = new MutationObserver(() => {
              if (destroyed) return;
              scheduleWindowUpdate();
              scheduleSync();
            });
            try {
              editorRootObserver.observe(root, { attributes: true, attributeFilter: ['class'] });
            } catch {
              // Best effort.
            }
          }
        }
      }
    }
    return rootScroller;
  }

  function onViewportScroll(): void {
    if (destroyed) return;
    const rootTop = rootScroller ? rootScroller.scrollTop : -1;
    const rootHeight = rootScroller ? rootScroller.clientHeight : -1;
    if (
      rootTop === lastRootScrollTop &&
      rootHeight === lastRootClientHeight &&
      scroll.scrollLeft === lastScrollLeft &&
      scroll.clientWidth === lastScrollClientWidth
    ) {
      return;
    }
    lastRootScrollTop = rootTop;
    lastRootClientHeight = rootHeight;
    lastScrollLeft = scroll.scrollLeft;
    lastScrollClientWidth = scroll.clientWidth;
    scheduleWindowUpdate();
  }

  /**
   * Apply a conservative initial window without reading any layout geometry.
   * Runs as soon as ProseMirror has appended the row DOM, before first paint,
   * so the first real layout never measures all rows/cells of a huge table.
   */
  function applyInitialWindow(): void {
    if (destroyed || !ensureScroller()) return;
    const rows = getRows();
    if (rows.length === 0 || rows.length !== rowsCount) return;
    ensureRowState();
    const windowsRows = rowsCount >= ROW_WINDOW_MIN_ROWS;
    const windowsCols = wide && colsCount >= COLUMN_WINDOW_MIN_COLUMNS;
    if (!windowsRows && !windowsCols) return;
    withStopped(() => {
      if (windowsCols) {
        colWindowActive = true;
        currentColStart = 0;
        currentColEnd = Math.min(colsCount - 1, INITIAL_WINDOW_COLUMNS - 1);
        columnsDirty = false;
      }
      if (windowsRows) {
        rowWindowActive = true;
        currentRowStart = 0;
        currentRowEnd = Math.min(rowsCount - 1, INITIAL_WINDOW_ROWS - 1);
        ensureRowSpacers();
        for (let i = 0; i < rows.length; i += 1) {
          if (i >= currentRowStart && i <= currentRowEnd) rows[i].classList.remove(ROW_OFF_CLASS);
          else rows[i].classList.add(ROW_OFF_CLASS);
        }
      } else {
        currentRowStart = 0;
        currentRowEnd = rowsCount - 1;
      }
      const leftWidth = colWindowActive ? sumColumnWidths(layoutColWidths, 0, currentColStart) : 0;
      const rightWidth = colWindowActive
        ? sumColumnWidths(layoutColWidths, currentColEnd + 1, colsCount)
        : 0;
      renderColgroup(leftWidth, rightWidth);
      const span = layoutColumnSpan();
      if (rowWindowActive) syncSpacerRows(span);
      const from = rowWindowActive ? currentRowStart : 0;
      const to = rowWindowActive ? currentRowEnd : rowsCount - 1;
      for (let i = from; i <= to && i < rows.length; i += 1) {
        applyColumnsToRow(rows[i], leftWidth, rightWidth);
      }
      if (rowWindowActive) {
        const heights = rowHeightList(rowsCount);
        setRowSpacerHeights(
          sumHeights(heights, 0, currentRowStart),
          sumHeights(heights, currentRowEnd + 1, rowsCount),
        );
      }
    });
    scheduleWindowUpdate();
    scheduleSync();
  }

  function updateWindows(force?: { row?: number; col?: number }): void {
    if (destroyed) return;
    ensureScroller();
    const rows = getRows();
    if (rows.length === 0 || rows.length !== rowsCount) return;
    ensureRowState();
    const eligibleRows = rowsCount >= ROW_WINDOW_MIN_ROWS && rootScroller !== null;
    const eligibleCols = wide && colsCount >= COLUMN_WINDOW_MIN_COLUMNS;
    if (!eligibleRows && !eligibleCols) return;

    let scrollerHeight = 0;
    let scrollerRect: DOMRect | null = null;
    let canRows = false;
    let canCols = false;
    let horizontalWidth = 0;
    try {
      if (eligibleRows && rootScroller && typeof rootScroller.getBoundingClientRect === 'function') {
        scrollerRect = rootScroller.getBoundingClientRect();
        scrollerHeight = rootScroller.clientHeight;
        canRows = scrollerRect.height > 0 && scrollerHeight > 0;
      }
      if (eligibleCols) {
        horizontalWidth = scroll.clientWidth;
        const rect = scroll.getBoundingClientRect();
        canCols = horizontalWidth > 0 && rect.width > 0;
      }
    } catch {
      return;
    }
    if ((eligibleRows && !canRows) || (eligibleCols && !canCols)) {
      // No measurable viewport yet (hidden tab / jsdom): keep the current
      // window rather than materialising the whole table.
      if (rowWindowActive || colWindowActive) return;
    }

    let rowRange = { start: 0, end: rowsCount - 1 };
    let colRange = { start: 0, end: colsCount - 1 };
    let anchorRowIndex = -1;
    let anchorTop = 0;
    if (canRows && rootScroller && scrollerRect) {
      const scrollTop = rootScroller.scrollTop;
      const tableRect = table.getBoundingClientRect();
      const tableTop = tableRect.top - scrollerRect.top + scrollTop;
      const heights = rowHeightList(rowsCount);
      if (typeof force?.row === 'number') {
        const target = Math.max(0, Math.min(rowsCount - 1, force.row));
        const perRow = Math.max(18, defaultRowHeight > 0 ? defaultRowHeight : DEFAULT_ROW_ESTIMATE);
        const span = Math.max(12, Math.ceil((scrollerHeight + ROW_BUFFER_PX * 2) / perRow));
        rowRange = {
          start: Math.max(0, target - Math.min(span, 18)),
          end: Math.min(rowsCount - 1, target + Math.min(span, 18)),
        };
      } else {
        rowRange = visibleRowRange(
          heights,
          scrollTop - tableTop,
          scrollTop + scrollerHeight - tableTop,
        );
      }
      if (rowWindowActive) {
        const from = Math.max(currentRowStart, rowRange.start);
        const to = Math.min(currentRowEnd, rowRange.end);
        for (let i = from; i <= to; i += 1) {
          const row = rows[i];
          if (row && !row.classList.contains(ROW_OFF_CLASS)) {
            const rect = row.getBoundingClientRect();
            if (rect.bottom > scrollerRect.top + 2 && rect.top < scrollerRect.bottom) {
              anchorRowIndex = i;
              anchorTop = rect.top - scrollerRect.top;
              break;
            }
          }
        }
      }
    }
    if (canCols) {
      colRange = visibleColumnRange(layoutColWidths, scroll.scrollLeft, horizontalWidth);
      if (typeof force?.col === 'number') {
        const target = Math.max(0, Math.min(colsCount - 1, force.col));
        if (target < colRange.start) colRange.start = target;
        if (target > colRange.end) colRange.end = target;
      }
    }

    const nextRowActive = canRows || (rowWindowActive && eligibleRows && !canRows);
    const nextColActive = canCols || (colWindowActive && eligibleCols && !canCols);
    if (!canRows && !rowWindowActive) rowRange = { start: 0, end: rowsCount - 1 };
    if (!canCols && !colWindowActive) colRange = { start: 0, end: colsCount - 1 };
    // Hysteresis: when the desired window is already contained in the
    // rendered window (and the rendered window is not oversized), keep the
    // current DOM window so initial mount / small scrolls do not add rows that
    // force another layout.
    if (rowWindowActive && nextRowActive && force?.row === undefined) {
      const desiredSize = rowRange.end - rowRange.start + 1;
      const currentSize = currentRowEnd - currentRowStart + 1;
      if (
        rowRange.start >= currentRowStart &&
        rowRange.end <= currentRowEnd &&
        currentSize <= desiredSize + 16
      ) {
        rowRange = { start: currentRowStart, end: currentRowEnd };
      }
    }
    if (colWindowActive && nextColActive && force?.col === undefined) {
      const desiredSize = colRange.end - colRange.start + 1;
      const currentSize = currentColEnd - currentColStart + 1;
      if (
        colRange.start >= currentColStart &&
        colRange.end <= currentColEnd &&
        currentSize <= desiredSize + 4
      ) {
        colRange = { start: currentColStart, end: currentColEnd };
      }
    }
    const prevRowActive = rowWindowActive;
    const prevRowStart = currentRowStart;
    const prevRowEnd = currentRowEnd;
    const prevColActive = colWindowActive;
    const prevColStart = currentColStart;
    const prevColEnd = currentColEnd;
    const rowChanged =
      nextRowActive !== prevRowActive ||
      (nextRowActive && (rowRange.start !== prevRowStart || rowRange.end !== prevRowEnd));
    const colChanged =
      nextColActive !== prevColActive ||
      (nextColActive && (colRange.start !== prevColStart || colRange.end !== prevColEnd));

    // Measure rows that are about to be hidden (only rows currently displayed
    // by an active window; the initial activation uses estimates instead).
    const hideRanges: Array<{ from: number; to: number }> = [];
    if (rowChanged && prevRowActive && nextRowActive) {
      if (rowRange.start > prevRowStart) {
        hideRanges.push({ from: prevRowStart, to: Math.min(rowRange.start, prevRowEnd + 1) });
      }
      if (rowRange.end < prevRowEnd) {
        hideRanges.push({ from: Math.max(rowRange.end + 1, prevRowStart), to: prevRowEnd + 1 });
      }
    }
    for (const { from, to } of hideRanges) {
      for (let i = from; i < to; i += 1) {
        const row = rows[i];
        if (!row || row.classList.contains(ROW_OFF_CLASS)) continue;
        const height = row.getBoundingClientRect().height;
        if (height > 0) rowHeightsMeasured[i] = Math.round(height * 1000) / 1000;
      }
    }

    const newlyShown: number[] = [];
    if (rowChanged && nextRowActive) {
      if (!prevRowActive) {
        for (let i = rowRange.start; i <= rowRange.end; i += 1) newlyShown.push(i);
      } else {
        const from = Math.min(rowRange.start, rowRange.end);
        const to = Math.max(rowRange.start, rowRange.end);
        if (rowRange.start < prevRowStart) {
          for (let i = rowRange.start; i < prevRowStart && i <= to; i += 1) newlyShown.push(i);
        }
        if (rowRange.end > prevRowEnd) {
          for (let i = Math.max(prevRowEnd + 1, from); i <= rowRange.end; i += 1) newlyShown.push(i);
        }
      }
    }

    const needDomWork =
      rowChanged ||
      colChanged ||
      columnsDirty ||
      (nextRowActive && !rowSpacerTop) ||
      (prevRowActive && !nextRowActive);
    if (needDomWork) {
      withStopped(() => {
        // Update state before DOM helpers read it.
        rowWindowActive = nextRowActive;
        colWindowActive = nextColActive;
        currentRowStart = nextRowActive ? rowRange.start : 0;
        currentRowEnd = nextRowActive ? rowRange.end : rowsCount - 1;
        currentColStart = nextColActive ? colRange.start : 0;
        currentColEnd = nextColActive ? colRange.end : colsCount - 1;
        columnsDirty = false;

        if (nextRowActive && rowChanged) {
          ensureRowSpacers();
          if (!prevRowActive) {
            for (let i = 0; i < rows.length; i += 1) {
              setRowDisplayed(i, i >= currentRowStart && i <= currentRowEnd);
            }
          } else {
            for (let i = 0; i < rows.length; i += 1) {
              if (i >= currentRowStart && i <= currentRowEnd) setRowDisplayed(i, true);
            }
            for (let i = 0; i < rows.length; i += 1) {
              if (!(i >= currentRowStart && i <= currentRowEnd)) setRowDisplayed(i, false);
            }
          }
        } else if (!nextRowActive && prevRowActive) {
          removeRowSpacers();
          for (let i = 0; i < rows.length; i += 1) setRowDisplayed(i, true);
        }

        const leftWidth = nextColActive ? sumColumnWidths(layoutColWidths, 0, currentColStart) : 0;
        const rightWidth = nextColActive
          ? sumColumnWidths(layoutColWidths, currentColEnd + 1, colsCount)
          : 0;
        if (nextRowActive) syncSpacerRows(layoutColumnSpan());
        if (colChanged || columnsDirty || (colWindowActive && nextColActive && leftWidth !== 0)) {
          renderColgroup(leftWidth, rightWidth);
        }
        if (colChanged || columnsDirty) {
          if (nextColActive) {
            const from = nextRowActive ? currentRowStart : 0;
            const to = nextRowActive ? currentRowEnd : rowsCount - 1;
            for (let i = from; i <= to && i < rows.length; i += 1) {
              if (!rows[i].classList.contains(ROW_OFF_CLASS)) {
                applyColumnsToRow(rows[i], leftWidth, rightWidth);
              }
            }
          } else {
            // Column windowing off: clean every row (rows currently displayed
            // or hidden), including any leftover spacer cells.
            for (const row of rows) {
              applyColumnsToRow(row, 0, 0);
            }
          }
        } else if (rowChanged && nextRowActive) {
          if (nextColActive || prevColActive) {
            for (const index of newlyShown) {
              const row = rows[index];
              if (row) applyColumnsToRow(row, leftWidth, rightWidth);
            }
          }
        }

        if (nextRowActive) {
          const heights = rowHeightList(rowsCount);
          setRowSpacerHeights(
            sumHeights(heights, 0, currentRowStart),
            sumHeights(heights, currentRowEnd + 1, rowsCount),
          );
        }
      });
    }

    if (nextRowActive) {
      let heightsChanged = false;
      const measured: number[] = [];
      const from = currentRowStart;
      const to = currentRowEnd;
      for (let i = from; i <= to; i += 1) {
        const row = rows[i];
        if (!row || row.classList.contains(ROW_OFF_CLASS)) continue;
        const height = row.getBoundingClientRect().height;
        if (height > 0) {
          measured.push(height);
          const rounded = Math.round(height * 1000) / 1000;
          if (!(typeof storedRowHeights?.[i] === 'number') && rowHeightsMeasured[i] !== rounded) {
            rowHeightsMeasured[i] = rounded;
            heightsChanged = true;
          }
        }
      }
      if (defaultRowHeight === 0 && measured.length > 0) {
        const sorted = measured.slice().sort((a, b) => a - b);
        defaultRowHeight = sorted[Math.floor(sorted.length / 2)] ?? DEFAULT_ROW_ESTIMATE;
        heightsChanged = true;
      }
      if (heightsChanged || rowChanged) {
        if (heightsChanged) {
          withStopped(() => {
            const heights = rowHeightList(rowsCount);
            setRowSpacerHeights(
              sumHeights(heights, 0, currentRowStart),
              sumHeights(heights, currentRowEnd + 1, rowsCount),
            );
          });
        }
        if (anchorRowIndex >= 0 && rootScroller && scrollerRect && !force) {
          const rect = rows[anchorRowIndex]?.getBoundingClientRect();
          if (rect) {
            const delta = rect.top - scrollerRect.top - anchorTop;
            if (Math.abs(delta) >= 0.5) rootScroller.scrollTop += delta;
          }
        }
      }
    }

    lastRootScrollTop = rootScroller?.scrollTop ?? -1;
    lastRootClientHeight = rootScroller?.clientHeight ?? -1;
    lastScrollLeft = scroll.scrollLeft;
    lastScrollClientWidth = horizontalWidth;
    if (rowChanged || colChanged) scheduleSync();
  }

  /* ---------------------------------------------------------------------- */
  /* Overlay handle positions                                                */
  /* ---------------------------------------------------------------------- */

  function syncPositions(): void {
    if (destroyed) return;
    // Never force a full-table layout before the initial viewport window has
    // hidden offscreen rows/columns (20k cells take ~700 ms to lay out once).
    // The window update schedules another sync as soon as it is applied.
    if (rowsCount >= ROW_WINDOW_MIN_ROWS && rootScroller !== null && !rowWindowActive) return;
    if (wide && colsCount >= COLUMN_WINDOW_MIN_COLUMNS && rootScroller !== null && !colWindowActive) {
      const rect = scroll.getBoundingClientRect();
      if (rect.width > 0 && scroll.clientWidth > 0) return;
    }
    // Wait for the lazy-block controller's first pass before measuring handle
    // geometry, so its class/style pass and our layout share one reflow.
    if (editorRootEl && !editorRootEl.classList.contains('lazy-controlled')) return;
    const rows = getRows();
    if (rows.length === 0) return;
    const scrollRect = scroll.getBoundingClientRect();
    const tableRect = table.getBoundingClientRect();
    const baseLeft = scrollRect.left + scroll.clientLeft - scroll.scrollLeft;
    const baseTop = scrollRect.top + scroll.clientTop - scroll.scrollTop;
    const colTop = tableRect.top - baseTop;
    const tableHeight = tableRect.height;
    const colCount = colHandles.length;
    const rowCount = rowHandles.length;
    const colPositions = new Array<number | null>(colCount).fill(null);
    const rowPositions = new Array<number | null>(rowCount).fill(null);
    const rowLeft = tableRect.left - baseLeft;
    const tableWidth = tableRect.width;

    // Read phase.
    if (colCount > 0) {
      let sampleRow: HTMLElement | null = null;
      const startRow = rowWindowActive ? currentRowStart : 0;
      const endRow = rowWindowActive ? currentRowEnd : rows.length - 1;
      for (let i = startRow; i <= endRow && !sampleRow; i += 1) {
        const row = rows[i];
        if (row && !row.classList.contains(ROW_OFF_CLASS)) sampleRow = row;
      }
      if (sampleRow) {
        const cells = realCells(sampleRow);
        const from = colWindowActive ? currentColStart : 0;
        const to = colWindowActive ? currentColEnd : colCount - 1;
        for (let c = from; c <= to && c < colCount; c += 1) {
          const cell = cells[c];
          if (!cell) continue;
          const rect = cell.getBoundingClientRect();
          if (rect.width > 0 || rect.height > 0) {
            colPositions[c] = rect.right - baseLeft - HANDLE_HALF;
          }
        }
      } else if (wide && layoutSized) {
        let x = 0;
        for (let c = 0; c < colCount; c += 1) {
          x += layoutColWidths[c] ?? DEFAULT_COL_WIDTH;
          colPositions[c] = x - HANDLE_HALF;
        }
      }
    }
    if (rowCount > 0) {
      const startRow = rowWindowActive ? currentRowStart : 0;
      const endRow = rowWindowActive ? Math.min(currentRowEnd, rows.length - 1) : rows.length - 1;
      for (let r = startRow; r <= endRow; r += 1) {
        const row = rows[r];
        if (!row || row.classList.contains(ROW_OFF_CLASS)) continue;
        const rect = row.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        rowPositions[r] = rect.bottom - baseTop - HANDLE_HALF;
      }
    }

    // Write phase (no layout reads).
    for (let c = 0; c < colCount; c += 1) {
      const handle = colHandles[c];
      const left = colPositions[c];
      const visible = left !== null;
      if (handle.dataset.off === 'true') {
        if (visible) delete handle.dataset.off;
      } else if (!visible) {
        handle.dataset.off = 'true';
      }
      if (visible && left !== null) {
        handle.style.left = `${left}px`;
        handle.style.top = `${colTop}px`;
        handle.style.height = `${tableHeight}px`;
      }
    }
    for (let r = 0; r < rowCount; r += 1) {
      const handle = rowHandles[r];
      const top = rowPositions[r];
      const visible = top !== null;
      if (handle.dataset.off === 'true') {
        if (visible) delete handle.dataset.off;
      } else if (!visible) {
        handle.dataset.off = 'true';
      }
      if (visible && top !== null) {
        handle.style.top = `${top}px`;
        handle.style.left = `${rowLeft}px`;
        handle.style.width = `${tableWidth}px`;
      }
    }
  }

  function scheduleSync(): void {
    if (destroyed || scheduled) return;
    scheduled = true;
    const run = (): void => {
      scheduled = false;
      if (destroyed) return;
      if (!resizeController.isDragging() && rowsNeedHeightApply) {
        rowsNeedHeightApply = false;
        applyRowHeightsOverride(null, null);
      }
      if (colHandles.length !== colsCount || rowHandles.length !== rowsCount) {
        syncHandleElements();
      }
      if (rootScroller !== null && !handlesSynced) {
        // Real browser layout: wait until after the first paint (or first
        // pointer interaction) before measuring handle geometry so mounting a
        // huge table does not force an extra synchronous reflow.
        if (handleSyncTimer === undefined) {
          handleSyncTimer = setTimeout(() => {
            handleSyncTimer = undefined;
            if (destroyed) return;
            handlesSynced = true;
            scheduleSync();
          }, 120);
        }
        return;
      }
      syncPositions();
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else void Promise.resolve().then(run);
  }

  /* ---------------------------------------------------------------------- */
  /* Drag sizing                                                             */
  /* ---------------------------------------------------------------------- */

  function columnWidth(col: number): number {
    if (wide && layoutSized) {
      const value = layoutColWidths[col];
      if (typeof value === 'number' && value > 0) return clampColumnWidth(value);
    }
    const rows = getRows();
    for (const row of rows) {
      if (row.classList.contains(ROW_OFF_CLASS)) continue;
      const cell = realCells(row)[col];
      const width = cell?.getBoundingClientRect().width ?? 0;
      if (width > 0) return clampColumnWidth(width);
    }
    const stored = normalizeColWidths(current.attrs.colWidths);
    const value = stored?.[col];
    if (typeof value === 'number' && value > 0) return clampColumnWidth(value);
    return DEFAULT_COL_WIDTH;
  }

  function currentColumnWidths(): number[] {
    const widths: number[] = [];
    for (let c = 0; c < colsCount; c += 1) widths.push(columnWidth(c));
    return widths;
  }

  function currentRowHeight(index: number): number {
    const stored = storedRowHeights?.[index];
    const measured = rowHeightsMeasured[index];
    if (typeof measured === 'number' && measured > 0) return clampRowHeight(measured);
    const row = getRows()[index];
    const rectHeight = row && !row.classList.contains(ROW_OFF_CLASS) ? row.getBoundingClientRect().height : 0;
    if (rectHeight > 0) return clampRowHeight(rectHeight);
    if (typeof stored === 'number' && stored > 0) return clampRowHeight(stored);
    return DEFAULT_ROW_HEIGHT;
  }

  /* ---------------------------------------------------------------------- */
  /* Drag callbacks                                                          */
  /* ---------------------------------------------------------------------- */

  function previewChange(change: TableResizeChange): void {
    if (change.axis === 'column') applyColumnWidthsOverride(change.sizes);
    else applyRowHeightsOverride(change.index, change.sizes[0]);
    scheduleSync();
  }

  function cancelChange(): void {
    applyTableLayout();
    scheduleSync();
  }

  function commitChange(change: TableResizeChange): void {
    const pos = getPos?.();
    if (view === null || pos === undefined) {
      cancelChange();
      return;
    }
    const latest = view.state.doc.nodeAt(pos);
    if (!latest || latest.type !== current.type) {
      cancelChange();
      return;
    }
    const attrs: Record<string, unknown> = { ...latest.attrs };
    if (change.axis === 'column') {
      const nextCols = normalizeColWidths(change.sizes);
      const before = normalizeColWidths(latest.attrs.colWidths);
      if (sameDimensionList(before, nextCols)) {
        cancelChange();
        return;
      }
      attrs.colWidths = nextCols;
    } else {
      const before = normalizeRowHeights(latest.attrs.rowHeights) ?? [];
      const next = before.slice();
      while (next.length <= change.index) next.push(null);
      next[change.index] = clampRowHeight(change.sizes[0]);
      const normalized = normalizeRowHeights(next);
      if (sameDimensionList(normalizeRowHeights(latest.attrs.rowHeights), normalized)) {
        cancelChange();
        return;
      }
      attrs.rowHeights = normalized;
    }
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, attrs));
    const updated = view.state.doc.nodeAt(pos);
    if (updated && updated.type === current.type) {
      current = updated;
      storedRowHeights = normalizeRowHeights(updated.attrs.rowHeights);
      applyTableLayout();
      scheduleSync();
      scheduleWindowUpdate();
    }
  }

  const resizeController: TableResizeController = createTableResizeController({
    preview: previewChange,
    commit: commitChange,
    cancel: cancelChange,
    onDragStateChange(axis) {
      if (axis === null) {
        delete wrap.dataset.resizing;
        clearHot();
      } else {
        wrap.dataset.resizing = axis;
      }
    },
  });

  function editable(): boolean {
    if (view === null) return false;
    return (view as unknown as { editable?: boolean }).editable !== false;
  }

  function startColumnDrag(event: PointerEventLike, index: number): void {
    if (!editable()) return;
    const widths = currentColumnWidths();
    if (index >= widths.length) return;
    if (resizeController.start('column', index, event, widths)) setHot(index, null);
  }

  function startRowDrag(event: PointerEventLike, index: number): void {
    if (!editable()) return;
    if (index >= rowsCount) return;
    if (resizeController.start('row', index, event, [currentRowHeight(index)])) setHot(null, index);
  }

  function onHandlePointerDown(event: Event): void {
    handlesSynced = true;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const handle = target.closest('.znote-col-handle, .znote-row-handle');
    if (!(handle instanceof HTMLElement)) return;
    const pointer = event as unknown as PointerEventLike;
    if (handle.dataset.col !== undefined) startColumnDrag(pointer, Number(handle.dataset.col));
    else if (handle.dataset.row !== undefined) startRowDrag(pointer, Number(handle.dataset.row));
  }

  handles.addEventListener('pointerdown', onHandlePointerDown);

  function onPointerMove(event: Event): void {
    if (destroyed || resizeController.isDragging()) return;
    if (!handlesSynced) {
      handlesSynced = true;
      scheduleSync();
    }
    const target = event.target;
    if (target instanceof Element) {
      const handle = target.closest('.znote-col-handle, .znote-row-handle');
      if (handle instanceof HTMLElement && handles.contains(handle)) {
        if (handle.classList.contains('znote-col-handle')) setHot(Number(handle.dataset.col), null);
        else setHot(null, Number(handle.dataset.row));
        return;
      }
    }
    clearHot();
  }

  function onPointerLeave(): void {
    if (destroyed || resizeController.isDragging()) return;
    clearHot();
  }

  wrap.addEventListener('pointermove', onPointerMove);
  wrap.addEventListener('pointerleave', onPointerLeave);

  function onContainerResize(): void {
    if (destroyed) return;
    ensureScroller();
    const width = scroll.clientWidth;
    if (width === lastScrollClientWidth) return;
    lastScrollClientWidth = width;
    if (width === 0) return;
    if (!resizeController.isDragging()) applyTableLayout();
    scheduleSync();
    scheduleWindowUpdate();
  }

  function onWindowResize(): void {
    if (destroyed) return;
    if (!resizeController.isDragging()) applyTableLayout();
    scheduleSync();
    scheduleWindowUpdate();
  }
  if (typeof window !== 'undefined') window.addEventListener('resize', onWindowResize);

  let resizeObserver: ResizeObserver | undefined;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => onContainerResize());
    resizeObserver.observe(scroll);
  }

  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver((records) => {
      if (suppressTableObserver || destroyed) return;
      let realChange = false;
      for (const record of records) {
        const nodes = [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)];
        if (nodes.length > 0 && nodes.every((n) => n instanceof HTMLElement && n.classList.contains(ROW_SPACER_CLASS))) {
          continue;
        }
        realChange = true;
      }
      if (!realChange && records.length > 0 && tbody.isConnected) {
        // Spacer-only mutations were already handled internally.
        return;
      }
      rowsCache = null;
      ensureRowState();
      rowsNeedHeightApply = true;
      const scroller = ensureScroller();
      const rows = getRows();
      if (rows.length > 0 && rows.length === rowsCount && scroller !== null) {
        const uninitialized =
          !rowWindowActive && rowsCount >= ROW_WINDOW_MIN_ROWS
            ? true
            : !colWindowActive && wide && colsCount >= COLUMN_WINDOW_MIN_COLUMNS;
        if (uninitialized) applyInitialWindow();
      }
      scheduleSync();
      scheduleWindowUpdate();
    });
    observer.observe(tbody, { childList: true });
    classObserver = new MutationObserver(() => {
      if (destroyed) return;
      scheduleWindowUpdate();
      scheduleSync();
    });
    try {
      classObserver.observe(wrap, { attributes: true, attributeFilter: ['class'] });
    } catch {
      // Best effort.
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Initial render + NodeView API                                           */
  /* ---------------------------------------------------------------------- */

  let lastCols = colsCount;
  let lastRows = rowsCount;
  let lastColWidths = normalizeColWidths(current.attrs.colWidths);
  let lastRowHeights = storedRowHeights;
  let lastHeaderRow = current.attrs.headerRow;

  ensureScroller();

  applyColumnWidthsOverride(null);
  syncHandleElements();
  function syncHeaderRow(): void {
    if (current.attrs.headerRow === false) table.dataset.headerRow = 'false';
    else delete table.dataset.headerRow;
  }
  syncHeaderRow();
  scheduleSync();
  scheduleWindowUpdate();

  return {
    dom: wrap,
    contentDOM: tbody,
    update(nextNode: PMNode): boolean {
      if (nextNode.type !== current.type) return false;
      const nextCols = columnCountOf(nextNode);
      const nextRows = nextNode.childCount;
      const nextColWidths = normalizeColWidths(nextNode.attrs.colWidths);
      const nextRowHeights = normalizeRowHeights(nextNode.attrs.rowHeights);
      const prevRowHeights = lastRowHeights;
      const structureChanged = nextCols !== lastCols || nextRows !== lastRows;
      const layoutChanged =
        structureChanged ||
        !sameDimensionList(lastColWidths, nextColWidths) ||
        !sameDimensionList(lastRowHeights, nextRowHeights);
      const headerChanged = nextNode.attrs.headerRow !== lastHeaderRow;
      current = nextNode;
      lastCols = nextCols;
      lastRows = nextRows;
      lastColWidths = nextColWidths;
      lastRowHeights = nextRowHeights;
      lastHeaderRow = nextNode.attrs.headerRow;
      rowsCount = nextRows;
      colsCount = nextCols;
      wide = colsCount >= WIDE_TABLE_COLUMNS;
      if (headerChanged) syncHeaderRow();
      if (!sameDimensionList(prevRowHeights, nextRowHeights)) {
        storedRowHeights = nextRowHeights;
        rowsNeedHeightApply = true;
      }
      if (structureChanged) {
        rowsCache = null;
        if (rowHeightsMeasured.length !== nextRows) {
          const nextMeasured = new Array<number | null>(nextRows).fill(null);
          const shared = Math.min(rowHeightsMeasured.length, nextRows);
          for (let i = 0; i < shared; i += 1) nextMeasured[i] = rowHeightsMeasured[i];
          rowHeightsMeasured = nextMeasured;
        }
        rowsNeedHeightApply = true;
        columnsDirty = true;
      }
      if (layoutChanged) {
        storedRowHeights = nextRowHeights;
        if (!resizeController.isDragging()) applyTableLayout();
        syncHandleElements();
        scheduleSync();
        scheduleWindowUpdate();
      } else {
        scheduleSync();
      }
      return true;
    },
    stopEvent(event: Event): boolean {
      if (resizeController.isDragging()) return true;
      const target = event.target;
      return target instanceof Node && handles.contains(target);
    },
    ignoreMutation(mutation): boolean {
      if (mutation.type === 'attributes') return true;
      const target = mutation.target;
      if (target === tbody) {
        if (mutation instanceof MutationRecord) {
          const nodes = [...Array.from(mutation.addedNodes), ...Array.from(mutation.removedNodes)];
          if (
            nodes.length > 0 &&
            nodes.every((n) => n instanceof HTMLElement && n.classList.contains(ROW_SPACER_CLASS))
          ) {
            return true;
          }
        }
        return false;
      }
      if (tbody.contains(target)) {
        if (mutation instanceof MutationRecord) {
          const nodes = [...Array.from(mutation.addedNodes), ...Array.from(mutation.removedNodes)];
          if (
            nodes.length > 0 &&
            nodes.every((n) => n instanceof HTMLElement && n.classList.contains(COL_SPACER_CLASS))
          ) {
            return true;
          }
        }
        return false;
      }
      return true;
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      unregisterController(view, controller);
      if (scrollListenersBound) {
        scrollListenersBound = false;
        rootScroller?.removeEventListener('scroll', onViewportScroll);
        scroll.removeEventListener('scroll', onViewportScroll);
      }
      if (windowFrame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(windowFrame);
      }
      windowFrame = null;
      if (handleSyncTimer !== undefined) {
        clearTimeout(handleSyncTimer);
        handleSyncTimer = undefined;
      }
      observer?.disconnect();
      observer = undefined;
      classObserver?.disconnect();
      classObserver = undefined;
      editorRootObserver?.disconnect();
      editorRootObserver = undefined;
      if (typeof window !== 'undefined') window.removeEventListener('resize', onWindowResize);
      resizeObserver?.disconnect();
      resizeObserver = undefined;
      handles.removeEventListener('pointerdown', onHandlePointerDown);
      wrap.removeEventListener('pointermove', onPointerMove);
      wrap.removeEventListener('pointerleave', onPointerLeave);
      resizeController.dispose();
      while (colHandles.length > 0) colHandles.pop()?.remove();
      while (rowHandles.length > 0) rowHandles.pop()?.remove();
      removeRowSpacers();
    },
  };
}
