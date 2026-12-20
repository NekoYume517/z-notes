import { afterEach, describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import {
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
