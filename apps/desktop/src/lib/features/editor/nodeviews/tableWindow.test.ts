import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import {
  COL_OFF_CLASS,
  COLUMN_WINDOW_MIN_COLUMNS,
  DEFAULT_ROW_ESTIMATE,
  ROW_BUFFER_PX,
  ROW_OFF_CLASS,
  ROW_SPACER_CLASS,
  WIDE_TABLE_COLUMNS,
  createTableNodeView,
  visibleColumnRange,
  visibleRowRange,
} from './table';
import { editorSchema } from '../schema';

function paragraph(text: string) {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}
function cell(text: string, header: boolean) {
  return editorSchema.node(header ? 'table_header' : 'table_cell', null, [paragraph(text)]);
}
function bigTable(rows: number, cols: number) {
  const rowNodes = [];
  for (let r = 0; r < rows; r += 1) {
    rowNodes.push(
      editorSchema.node(
        'table_row',
        null,
        Array.from({ length: cols }, (_, c) => cell(`r${r}c${c}`, r === 0)),
      ),
    );
  }
  return editorSchema.node('table', null, rowNodes);
}

const views: Array<{ destroy?: () => void }> = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.destroy?.();
  document.body.innerHTML = '';
});

describe('visible window range helpers', () => {
  it('finds a buffered contiguous row window and clamps at the edges', () => {
    const heights = Array.from({ length: 100 }, () => 30);
    expect(visibleRowRange(heights, 0, 600, 90)).toEqual({ start: 0, end: 23 });
    expect(visibleRowRange(heights, 1500, 2100, 90)).toEqual({ start: 46, end: 73 });
    expect(visibleRowRange(heights, 2900, 3500, 90)).toEqual({ start: 93, end: 99 });
    expect(visibleRowRange([], 0, 600)).toEqual({ start: 0, end: -1 });
    expect(visibleRowRange(heights, 0, 600, ROW_BUFFER_PX).start).toBe(0);
  });

  it('finds a buffered contiguous column window for horizontal scroll positions', () => {
    const widths = Array.from({ length: 50 }, () => 160);
    expect(visibleColumnRange(widths, 0, 720, 160)).toEqual({ start: 0, end: 5 });
    expect(visibleColumnRange(widths, 3200, 720, 160)).toEqual({ start: 18, end: 25 });
    expect(visibleColumnRange([], 0, 720)).toEqual({ start: 0, end: -1 });
  });

  it('keeps thresholds aligned with the wide table layout', () => {
    expect(COLUMN_WINDOW_MIN_COLUMNS).toBe(WIDE_TABLE_COLUMNS);
    expect(DEFAULT_ROW_ESTIMATE).toBeGreaterThan(20);
  });
});

describe('table viewport windowing DOM', () => {
  it('hides offscreen rows and inserts height-carrying spacer rows on first layout', async () => {
    const scroller = document.createElement('div');
    scroller.className = 'editor-scroll';
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', { value: 0, writable: true, configurable: true });
    document.body.appendChild(scroller);

    const node = bigTable(60, 3);
    let state = EditorState.create({
      schema: editorSchema,
      doc: editorSchema.node('doc', null, [node]),
    });
    const view = {
      editable: true,
      dom: scroller,
      get state() {
        return state;
      },
      dispatch(tr: typeof state.tr) {
        state = state.apply(tr);
      },
    } as unknown as EditorView;
    const nodeView = createTableNodeView(node, view, () => 0);
    views.push(nodeView);
    scroller.appendChild(nodeView.dom);
    const tbody = nodeView.contentDOM as HTMLElement;
    for (let r = 0; r < 60; r += 1) {
      const tr = document.createElement('tr');
      for (let c = 0; c < 3; c += 1) {
        const td = document.createElement(r === 0 ? 'th' : 'td');
        td.textContent = `r${r}c${c}`;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    const realRows = Array.from(tbody.children).filter(
      (el) => !el.classList.contains(ROW_SPACER_CLASS),
    );
    expect(realRows).toHaveLength(60);
    expect(realRows[0].classList.contains(ROW_OFF_CLASS)).toBe(false);
    expect(realRows[59].classList.contains(ROW_OFF_CLASS)).toBe(true);
    const spacers = Array.from(tbody.children).filter((el) =>
      el.classList.contains(ROW_SPACER_CLASS),
    );
    expect(spacers).toHaveLength(2);
    expect(tbody.firstElementChild).toBe(spacers[0]);
    expect(tbody.lastElementChild).toBe(spacers[1]);
    expect(parseFloat((spacers[1] as HTMLElement).style.height)).toBeGreaterThan(0);
  });
});


function textPos(doc: PMNode, needle: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.isText && node.text === needle) {
      found = pos + 1;
      return false;
    }
    return true;
  });
  return found;
}

interface WindowHost {
  scroller: HTMLElement;
  scroll: HTMLElement;
  tbody: HTMLElement;
  dispatch: ReturnType<typeof vi.fn>;
  state: () => EditorState;
  nodeView: ReturnType<typeof createTableNodeView>;
}

async function mountWindowed(
  node: PMNode,
  rows: number,
  cols: number,
  options: { selection?: { row: number; col: number }; scrollTop?: number } = {},
): Promise<WindowHost> {
  const scroller = document.createElement('div');
  scroller.className = 'editor-scroll';
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
  Object.defineProperty(scroller, 'scrollTop', {
    value: options.scrollTop ?? 0,
    writable: true,
    configurable: true,
  });
  document.body.appendChild(scroller);

  const doc = editorSchema.node('doc', null, [node]);
  const selection = options.selection
    ? TextSelection.create(doc, textPos(doc, `r${options.selection.row}c${options.selection.col}`))
    : undefined;
  let state = EditorState.create({ schema: editorSchema, doc, selection });
  const dispatch = vi.fn((tr: Parameters<EditorState['apply']>[0]) => {
    state = state.apply(tr);
  });
  const view = {
    editable: true,
    dom: scroller,
    get state() {
      return state;
    },
    dispatch,
  } as unknown as EditorView;
  const nodeView = createTableNodeView(node, view, () => 0);
  views.push(nodeView);
  scroller.appendChild(nodeView.dom);
  const scroll = nodeView.dom.querySelector<HTMLElement>('.znote-table-scroll')!;
  Object.defineProperty(scroll, 'clientWidth', { value: 400, configurable: true });
  scroll.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  const table = nodeView.dom.querySelector('table')!;
  table.getBoundingClientRect = () => new DOMRect(0, 0, cols * 160, rows * 33);
  const tbody = nodeView.contentDOM as HTMLElement;
  for (let r = 0; r < rows; r += 1) {
    const tr = document.createElement('tr');
    for (let c = 0; c < cols; c += 1) {
      const td = document.createElement(r === 0 ? 'th' : 'td');
      td.textContent = `r${r}c${c}`;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  return { scroller, scroll, tbody, dispatch, state: () => state, nodeView };
}

describe('table window selection protection', () => {
  it('keeps the selected cell rendered while scrolling horizontally on a tall table', async () => {
    const node = bigTable(100, 100);
    const host = await mountWindowed(node, 100, 100, {
      selection: { row: 70, col: 5 },
      scrollTop: 2000,
    });
    const rows = Array.from(host.tbody.children).filter(
      (el) => !el.classList.contains(ROW_SPACER_CLASS),
    ) as HTMLElement[];
    const selectedCell = Array.from(rows[70].children).filter(
      (el) => !el.classList.contains('znote-table-col-spacer'),
    )[5] as HTMLElement;
    // Put a live DOM selection inside the cell, like a focused editor.
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.setStart(selectedCell.firstChild!, 1);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    const selectionBefore = host.state().selection.from;

    for (const left of [1200, 2400, 3600, 5000]) {
      host.scroll.scrollLeft = left;
      host.scroll.dispatchEvent(new Event('scroll'));
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(selectedCell.classList.contains(COL_OFF_CLASS)).toBe(false);
      expect(rows[70].classList.contains(ROW_OFF_CLASS)).toBe(false);
      expect(host.scroller.scrollTop).toBe(2000);
      expect(host.state().selection.from).toBe(selectionBefore);
      expect(host.dispatch).not.toHaveBeenCalled();
      expect(window.getSelection()!.anchorNode).toBeTruthy();
      expect(selectedCell.contains(window.getSelection()!.anchorNode)).toBe(true);
    }
    // Off-window cells are still windowed out; the colgroup preserves the
    // full table width including the protected column.
    const offCells = host.tbody.querySelectorAll(`.${COL_OFF_CLASS}`).length;
    expect(offCells).toBeGreaterThan(0);
    const colWidths = Array.from(host.nodeView.dom.querySelectorAll<HTMLTableColElement>('colgroup col'))
      .map((col) => Number.parseFloat(col.style.width));
    expect(colWidths.reduce((sum, width) => sum + width, 0)).toBe(100 * 160);
    expect(colWidths).toContain(160);
  });

  it('keeps the selected row rendered while scrolling vertically and never dispatches or refocuses', async () => {
    const node = bigTable(100, 100);
    const host = await mountWindowed(node, 100, 100, {
      selection: { row: 5, col: 5 },
      scrollTop: 0,
    });
    const rows = Array.from(host.tbody.children).filter(
      (el) => !el.classList.contains(ROW_SPACER_CLASS),
    ) as HTMLElement[];
    const selectionBefore = host.state().selection.from;
    const activeBefore = document.activeElement;
    host.scroller.scrollTop = 2500;
    host.scroller.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(rows[5].classList.contains(ROW_OFF_CLASS)).toBe(false);
    expect(rows[30].classList.contains(ROW_OFF_CLASS)).toBe(true);
    expect(host.scroller.scrollTop).toBe(2500);
    expect(host.state().selection.from).toBe(selectionBefore);
    expect(host.dispatch).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(activeBefore);
    const spacers = Array.from(host.tbody.children).filter((el) =>
      el.classList.contains(ROW_SPACER_CLASS),
    ) as HTMLElement[];
    expect(spacers.length).toBeGreaterThanOrEqual(2);
    const spacerHeights = spacers.map((el) => Number.parseFloat(el.style.height || '0'));
    expect(spacerHeights.some((height) => height > 0)).toBe(true);
  });

  it('windows a 100x100 table to a small rendered cell set', async () => {
    const node = bigTable(100, 100);
    const host = await mountWindowed(node, 100, 100, { scrollTop: 0 });
    const rows = Array.from(host.tbody.children).filter(
      (el) => !el.classList.contains(ROW_SPACER_CLASS),
    ) as HTMLElement[];
    const hiddenRows = rows.filter((row) => row.classList.contains(ROW_OFF_CLASS));
    expect(hiddenRows.length).toBeGreaterThanOrEqual(60);
    let renderedCells = 0;
    for (const row of rows) {
      if (row.classList.contains(ROW_OFF_CLASS)) continue;
      for (const cell of Array.from(row.children)) {
        if (
          cell.classList.contains('znote-table-col-spacer') ||
          cell.classList.contains(COL_OFF_CLASS)
        ) {
          continue;
        }
        renderedCells += 1;
      }
    }
    expect(renderedCells).toBeGreaterThan(0);
    expect(renderedCells).toBeLessThanOrEqual(400);
    const cols = host.nodeView.dom.querySelectorAll('colgroup col');
    expect(cols.length).toBeLessThanOrEqual(12);
  });
});
