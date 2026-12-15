/**
 * Node view for `table`.
 *
 * Renders the existing table structure inside a horizontally scrollable
 * wrapper and adds:
 *
 *  - a `<colgroup>` driven by the table's `colWidths` attribute (switching to
 *    a fixed table layout with an explicit pixel width once any width is
 *    stored, so the table scrolls inside the editor instead of breaking the
 *    column);
 *  - per-row heights from `rowHeights` applied as row `height` (a minimum in
 *    CSS table layout: taller content still expands the row rather than being
 *    clipped);
 *  - drag handles on every column's right border and every row's bottom border.
 *    A drag previews sizes on the DOM; pointerup commits one transaction that
 *    updates the table node's layout attributes, and pointercancel / Escape /
 *    view destruction restores the committed layout.
 *
 * The ProseMirror-managed content stays in `<tbody>` (`contentDOM`); the
 * colgroup and overlay handles live outside it, so selection, typing, paste
 * and undo keep working through ProseMirror's normal DOM mapping.
 */
import type { Node as PMNode } from 'prosemirror-model';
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

const HANDLE_SIZE = 7;

function columnCountOf(node: PMNode): number {
  let count = 0;
  node.forEach((row) => {
    if (row.childCount > count) count = row.childCount;
  });
  return count;
}

function rowElements(tbody: HTMLElement): HTMLElement[] {
  return Array.from(tbody.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement && child.tagName === 'TR',
  );
}

/**
 * Minimal node view for `table_row`.
 *
 * Its only job is to declare that style-attribute edits on the row (`height`,
 * owned by the table node view) are not document changes. Without this, the
 * browser MutationObserver reports ProseMirror's own row-height styling as a
 * structural DOM edit and triggers a sync loop.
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
      return mutation.type === 'attributes' && mutation.attributeName === 'style';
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

  /**
   * Light up only the handles for the column/row under the pointer (or the
   * single handle being hovered directly). Hovering anywhere in the table no
   * longer reveals every resize line at once — like the reading-width grip,
   * the affordance follows the pointer.
   */
  function setHot(col: number | null, row: number | null): void {
    colHandles.forEach((handle, index) => {
      if (col === index) handle.dataset.hot = 'true';
      else delete handle.dataset.hot;
    });
    rowHandles.forEach((handle, index) => {
      if (row === index) handle.dataset.hot = 'true';
      else delete handle.dataset.hot;
    });
  }

  function clearHot(): void {
    setHot(null, null);
  }

  /* ------------------------------------------------------------------------ */
  /* Handle DOM                                                                */
  /* ------------------------------------------------------------------------ */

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
    const cols = columnCountOf(current);
    const rows = current.childCount;
    syncHandleList(colHandles, 'col', cols);
    syncHandleList(rowHandles, 'row', rows);
  }

  function syncHandleList(list: HTMLElement[], kind: 'col' | 'row', count: number): void {
    while (list.length > count) {
      const removed = list.pop();
      removed?.remove();
    }
    while (list.length < count) {
      const created = makeHandle(kind, list.length);
      handles.appendChild(created);
      list.push(created);
    }
    list.forEach((el, index) => {
      const label =
        kind === 'col' ? `调整第 ${index + 1} 列宽度` : `调整第 ${index + 1} 行高度`;
      el.setAttribute('aria-label', label);
      if (kind === 'col') el.dataset.col = String(index);
      else el.dataset.row = String(index);
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Layout application                                                        */
  /* ------------------------------------------------------------------------ */

  function applyColumnWidthsOverride(widths: readonly number[] | null): void {
    while (colgroup.firstChild) colgroup.removeChild(colgroup.firstChild);
    const cols = columnCountOf(current);
    let effective: number[];
    if (widths === null) {
      const normalized = normalizeColWidths(current.attrs.colWidths);
      if (!hasDimensionValues(normalized) || cols === 0) {
        table.style.tableLayout = '';
        table.style.width = '';
        delete wrap.dataset.sized;
        return;
      }
      effective = [];
      for (let i = 0; i < cols; i += 1) {
        const stored = normalized?.[i];
        effective.push(typeof stored === 'number' ? stored : DEFAULT_COL_WIDTH);
      }
    } else {
      effective = [];
      for (let i = 0; i < cols; i += 1) {
        effective.push(clampColumnWidth(widths[i] ?? DEFAULT_COL_WIDTH));
      }
    }
    // Stored widths may have been set in a wider pane. When their total
    // exceeds the current reading width, scale the columns proportionally to
    // fit instead of showing a horizontal scrollbar under the table.
    const fitted = fitColumnWidths(effective, scroll.clientWidth);
    let total = 0;
    for (let i = 0; i < cols; i += 1) {
      const width = clampColumnWidth(effective[i]);
      if (!fitted) total += width;
      const col = document.createElement('col');
      col.style.width = fitted ? fitted[i] : `${width}px`;
      col.dataset.col = String(i);
      colgroup.appendChild(col);
    }
    table.style.tableLayout = 'fixed';
    table.style.width = fitted ? '100%' : `${total}px`;
    wrap.dataset.sized = 'true';
  }

  function applyRowHeightsOverride(rowIndex: number | null, height: number | null): void {
    const rows = rowElements(tbody);
    if (rowIndex !== null && height !== null) {
      const row = rows[rowIndex];
      if (row) row.style.height = `${clampRowHeight(height)}px`;
      return;
    }
    const heights = normalizeRowHeights(current.attrs.rowHeights);
    for (let i = 0; i < rows.length; i += 1) {
      const stored = heights?.[i];
      rows[i].style.height = typeof stored === 'number' ? `${stored}px` : '';
    }
  }

  function applyTableLayout(): void {
    applyColumnWidthsOverride(null);
    applyRowHeightsOverride(null, null);
  }

  /* ------------------------------------------------------------------------ */
  /* Overlay handle positions                                                  */
  /* ------------------------------------------------------------------------ */

  function syncPositions(): void {
    if (destroyed) return;
    const scrollRect = scroll.getBoundingClientRect();
    const tableRect = table.getBoundingClientRect();
    const baseLeft = scrollRect.left + scroll.clientLeft - scroll.scrollLeft;
    const baseTop = scrollRect.top + scroll.clientTop - scroll.scrollTop;
    const rows = rowElements(tbody);

    for (let c = 0; c < colHandles.length; c += 1) {
      const handle = colHandles[c];
      let cellRect: DOMRect | null = null;
      for (const row of rows) {
        const cell = row.children[c] as HTMLElement | undefined;
        if (!cell) continue;
        const rect = cell.getBoundingClientRect();
        if (rect.width > 0 || rect.height > 0) {
          cellRect = rect;
          break;
        }
      }
      if (!cellRect) continue;
      // Keep the hit strip just inside the table's right edge so the last
      // column's handle is never clipped by the scroll container.
      handle.style.left = `${cellRect.right - baseLeft - HANDLE_SIZE}px`;
      handle.style.top = `${tableRect.top - baseTop}px`;
      handle.style.height = `${tableRect.height}px`;
    }

    for (let r = 0; r < rowHandles.length; r += 1) {
      const handle = rowHandles[r];
      const row = rows[r];
      if (!row) continue;
      const rect = row.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      handle.style.top = `${rect.bottom - baseTop - HANDLE_SIZE}px`;
      handle.style.left = `${tableRect.left - baseLeft}px`;
      handle.style.width = `${tableRect.width}px`;
    }
  }

  function scheduleSync(): void {
    if (destroyed || scheduled) return;
    scheduled = true;
    const run = (): void => {
      scheduled = false;
      if (destroyed) return;
      if (!resizeController.isDragging()) applyRowHeightsOverride(null, null);
      syncHandleElements();
      syncPositions();
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else void Promise.resolve().then(run);
  }

  /* ------------------------------------------------------------------------ */
  /* Sizing snapshot for a drag                                                */
  /* ------------------------------------------------------------------------ */

  function columnWidth(col: number): number {
    // Prefer the rendered width: when stored widths are scaled to fit a
    // narrower pane, a drag must start from what the user actually sees.
    const rows = rowElements(tbody);
    for (const row of rows) {
      const cell = row.children[col] as HTMLElement | undefined;
      const width = cell?.getBoundingClientRect().width ?? 0;
      if (width > 0) return clampColumnWidth(width);
    }
    const stored = normalizeColWidths(current.attrs.colWidths);
    const value = stored?.[col];
    if (typeof value === 'number' && value > 0) return clampColumnWidth(value);
    return DEFAULT_COL_WIDTH;
  }

  function currentColumnWidths(): number[] {
    const cols = columnCountOf(current);
    const widths: number[] = [];
    for (let c = 0; c < cols; c += 1) widths.push(columnWidth(c));
    return widths;
  }

  function currentRowHeight(index: number): number {
    const stored = normalizeRowHeights(current.attrs.rowHeights);
    const value = stored?.[index];
    const row = rowElements(tbody)[index];
    const measured = row?.getBoundingClientRect().height ?? 0;
    if (measured > 0) return clampRowHeight(measured);
    if (typeof value === 'number' && value > 0) return clampRowHeight(value);
    return DEFAULT_ROW_HEIGHT;
  }

  /* ------------------------------------------------------------------------ */
  /* Drag callbacks                                                            */
  /* ------------------------------------------------------------------------ */

  function previewChange(change: TableResizeChange): void {
    if (change.axis === 'column') {
      applyColumnWidthsOverride(change.sizes);
    } else {
      applyRowHeightsOverride(change.index, change.sizes[0]);
    }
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
      applyTableLayout();
      scheduleSync();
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
    const candidate = view as unknown as { editable?: boolean };
    return candidate.editable !== false;
  }

  function startColumnDrag(event: PointerEventLike, index: number): void {
    if (!editable()) return;
    const widths = currentColumnWidths();
    if (index >= widths.length) return;
    const started = resizeController.start('column', index, event, widths);
    if (started) setHot(index, null);
  }

  function startRowDrag(event: PointerEventLike, index: number): void {
    if (!editable()) return;
    if (index >= current.childCount) return;
    const started = resizeController.start('row', index, event, [currentRowHeight(index)]);
    if (started) setHot(null, index);
  }

  function onHandlePointerDown(event: Event): void {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const handle = target.closest('.znote-col-handle, .znote-row-handle');
    if (!(handle instanceof HTMLElement)) return;
    const pointer = event as unknown as PointerEventLike;
    if (handle.dataset.col !== undefined) {
      startColumnDrag(pointer, Number(handle.dataset.col));
    } else if (handle.dataset.row !== undefined) {
      startRowDrag(pointer, Number(handle.dataset.row));
    }
  }

  handles.addEventListener('pointerdown', onHandlePointerDown);

  function cellUnderTarget(target: EventTarget | null): { col: number; row: number } | null {
    if (!(target instanceof Element)) return null;
    const cell = target.closest('td, th');
    if (!cell || !tbody.contains(cell)) return null;
    const rowEl = cell.closest('tr');
    if (!rowEl || !tbody.contains(rowEl)) return null;
    const row = rowElements(tbody).indexOf(rowEl as HTMLElement);
    const col = Array.from(rowEl.children).indexOf(cell as HTMLElement);
    if (row < 0 || col < 0) return null;
    return { col, row };
  }

  function onPointerMove(event: Event): void {
    if (destroyed || resizeController.isDragging()) return;
    const target = event.target;
    if (target instanceof Element) {
      const handle = target.closest('.znote-col-handle, .znote-row-handle');
      if (handle instanceof HTMLElement && handles.contains(handle)) {
        if (handle.classList.contains('znote-col-handle')) {
          setHot(Number(handle.dataset.col), null);
        } else {
          setHot(null, Number(handle.dataset.row));
        }
        return;
      }
    }
    const cell = cellUnderTarget(target);
    if (cell) setHot(cell.col, cell.row);
    else clearHot();
  }

  function onPointerLeave(): void {
    if (destroyed || resizeController.isDragging()) return;
    clearHot();
  }

  wrap.addEventListener('pointermove', onPointerMove);
  wrap.addEventListener('pointerleave', onPointerLeave);

  function onWindowResize(): void {
    if (destroyed) return;
    if (!resizeController.isDragging()) applyTableLayout();
    scheduleSync();
  }
  if (typeof window !== 'undefined') window.addEventListener('resize', onWindowResize);

  // Reading width drags / the detail drawer / window resizes change the
  // table's available width without a window resize event; re-fit the
  // columns whenever the scroll container's box changes.
  let resizeObserver: ResizeObserver | undefined;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (destroyed) return;
      if (!resizeController.isDragging()) applyTableLayout();
      scheduleSync();
    });
    resizeObserver.observe(scroll);
  }

  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => scheduleSync());
    observer.observe(tbody, { childList: true });
  }

  /* ------------------------------------------------------------------------ */
  /* Initial render + NodeView API                                             */
  /* ------------------------------------------------------------------------ */

  applyColumnWidthsOverride(null);
  syncHandleElements();
  scheduleSync();

  return {
    dom: wrap,
    contentDOM: tbody,
    update(nextNode: PMNode): boolean {
      if (nextNode.type !== current.type) return false;
      current = nextNode;
      if (!resizeController.isDragging()) {
        applyTableLayout();
      }
      syncHandleElements();
      scheduleSync();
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
      if (target === tbody) return false;
      if (tbody.contains(target)) return false;
      return true;
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      observer?.disconnect();
      observer = undefined;
      if (typeof window !== 'undefined') window.removeEventListener('resize', onWindowResize);
      resizeObserver?.disconnect();
      resizeObserver = undefined;
      handles.removeEventListener('pointerdown', onHandlePointerDown);
      wrap.removeEventListener('pointermove', onPointerMove);
      wrap.removeEventListener('pointerleave', onPointerLeave);
      resizeController.dispose();
      while (colHandles.length > 0) colHandles.pop()?.remove();
      while (rowHandles.length > 0) rowHandles.pop()?.remove();
    },
  };
}
