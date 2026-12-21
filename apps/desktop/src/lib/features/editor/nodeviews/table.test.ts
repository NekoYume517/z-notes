import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, type Transaction } from 'prosemirror-state';
import type { EditorView, NodeView } from 'prosemirror-view';

import { editorSchema } from '../schema';
import { WIDE_TABLE_COLUMNS, createTableNodeView } from './table';

function paragraph(text = ''): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function cell(text: string, header: boolean): PMNode {
  return editorSchema.node(header ? 'table_header' : 'table_cell', null, [paragraph(text)]);
}

function tableNode(attrs: Record<string, unknown> = {}): PMNode {
  return editorSchema.node('table', attrs, [
    editorSchema.node('table_row', null, [cell('A', true), cell('B', true)]),
    editorSchema.node('table_row', null, [cell('1', false), cell('2', false)]),
  ]);
}

function hostFor(node: PMNode, editable = true) {
  let state = EditorState.create({
    schema: editorSchema,
    doc: editorSchema.nodes.doc.create(null, [node]),
  });
  const view = {
    editable,
    get state() {
      return state;
    },
    dispatch(transaction: Transaction) {
      state = state.apply(transaction);
    },
  } as unknown as EditorView;
  return { view, state: () => state };
}

function appendRows(nodeView: NodeView): HTMLElement {
  const tbody = nodeView.contentDOM as HTMLElement;
  const table = nodeView.dom.querySelector('table')!;
  const sourceRows = Array.from(table.querySelectorAll('thead tr'));
  void sourceRows;
  // Mirror the table node's 2x2 shape into the contentDOM (ProseMirror does
  // this in the real editor; the unit-test host has no view integration).
  for (let r = 0; r < 2; r += 1) {
    const tr = document.createElement('tr');
    for (let c = 0; c < 2; c += 1) {
      const td = document.createElement(r === 0 ? 'th' : 'td');
      td.textContent = `${r},${c}`;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  return tbody;
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const views: NodeView[] = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.destroy?.();
  document.body.className = '';
});

function mountView(node: PMNode, editable = true) {
  const host = hostFor(node, editable);
  const nodeView = createTableNodeView(node, host.view, () => 0);
  views.push(nodeView);
  return { ...host, nodeView };
}

function pointer(type: string, init: MouseEventInit = {}): MouseEvent {
  return new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
}

function drag(
  handle: Element,
  onMove: (event: MouseEvent) => void,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): void {
  handle.dispatchEvent(pointer('pointerdown', { clientX: fromX, clientY: fromY }));
  const move = pointer('pointermove', { clientX: toX, clientY: toY });
  window.dispatchEvent(move);
  onMove(move);
  window.dispatchEvent(pointer('pointerup', { clientX: toX, clientY: toY }));
}

describe('table node view DOM', () => {
  it('wraps the table in a scroll container with colgroup, contentDOM tbody and handles', () => {
    const { nodeView } = mountView(tableNode());
    expect(nodeView.dom.classList.contains('znote-table-wrap')).toBe(true);
    const scroll = nodeView.dom.querySelector('.znote-table-scroll');
    expect(scroll).not.toBeNull();
    expect(scroll?.querySelector('table')).not.toBeNull();
    expect(nodeView.contentDOM?.tagName).toBe('TBODY');
    expect(nodeView.dom.querySelector('colgroup')).not.toBeNull();

    const colHandles = nodeView.dom.querySelectorAll<HTMLElement>('.znote-col-handle');
    const rowHandles = nodeView.dom.querySelectorAll<HTMLElement>('.znote-row-handle');
    expect(colHandles).toHaveLength(2);
    expect(rowHandles).toHaveLength(2);
    expect(colHandles[0].getAttribute('role')).toBe('separator');
    expect(colHandles[0].getAttribute('aria-orientation')).toBe('vertical');
    expect(colHandles[0].getAttribute('aria-label')).toBe('调整第 1 列宽度');
    expect(colHandles[0].getAttribute('title')).toBe('拖动调整列宽');
    expect(colHandles[1].getAttribute('aria-label')).toBe('调整第 2 列宽度');
    expect(rowHandles[0].getAttribute('aria-orientation')).toBe('horizontal');
    expect(rowHandles[0].getAttribute('aria-label')).toBe('调整第 1 行高度');
    expect(rowHandles[0].getAttribute('title')).toBe('拖动调整行高');
  });

  it('applies stored column widths and row heights to the rendered table', async () => {
    const { nodeView } = mountView(tableNode({ colWidths: [120, 200], rowHeights: [44, 60] }));
    const table = nodeView.dom.querySelector('table')!;
    const cols = Array.from(nodeView.dom.querySelectorAll<HTMLTableColElement>('colgroup col'));
    expect(cols.map((col) => col.style.width)).toEqual(['120px', '200px']);
    expect(table.style.tableLayout).toBe('fixed');
    expect(table.style.width).toBe('320px');
    expect(nodeView.dom.dataset.sized).toBe('true');

    const tbody = appendRows(nodeView);
    await settle();
    const rows = Array.from(tbody.querySelectorAll('tr'));
    expect(rows.map((row) => row.style.height)).toEqual(['44px', '60px']);
  });

  it('keeps an unsized table at the plain full-width layout', () => {
    const { nodeView } = mountView(tableNode());
    const table = nodeView.dom.querySelector('table')!;
    expect(table.style.width).toBe('');
    expect(table.style.tableLayout).toBe('');
    expect(nodeView.dom.dataset.sized).toBeUndefined();
    expect(nodeView.dom.querySelectorAll('colgroup col')).toHaveLength(0);
  });
});

describe('table node view resizing', () => {
  it('previews column widths live and commits one transaction on pointerup', () => {
    const node = tableNode({ colWidths: [120, 200] });
    const { nodeView, state } = mountView(node);
    const handle = nodeView.dom.querySelectorAll<HTMLElement>('.znote-col-handle')[0];
    const table = nodeView.dom.querySelector('table')!;

    handle.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 10 }));
    expect(document.body.classList.contains('znote-table-resizing-col')).toBe(true);
    window.dispatchEvent(pointer('pointermove', { clientX: 150, clientY: 10 }));
    const cols = Array.from(nodeView.dom.querySelectorAll<HTMLTableColElement>('colgroup col'));
    expect(cols.map((col) => col.style.width)).toEqual(['170px', '200px']);
    expect(table.style.width).toBe('370px');
    // Still the old document attribute during preview.
    expect(state().doc.firstChild!.attrs.colWidths).toEqual([120, 200]);
    window.dispatchEvent(pointer('pointerup', { clientX: 150, clientY: 10 }));

    expect(state().doc.firstChild!.attrs.colWidths).toEqual([170, 200]);
    expect(document.body.classList.contains('znote-table-resizing-col')).toBe(false);
  });

  it('clamps a column drag to 60px and still commits the new width', () => {
    const node = tableNode({ colWidths: [120, 200] });
    const { nodeView, state } = mountView(node);
    const handle = nodeView.dom.querySelectorAll<HTMLElement>('.znote-col-handle')[0];
    drag(handle, () => {}, 200, 0, -400, 0);
    expect(state().doc.firstChild!.attrs.colWidths).toEqual([60, 200]);
  });

  it('drags a row height and commits rowHeights with the 32px minimum', () => {
    const node = tableNode();
    const { nodeView, state } = mountView(node);
    const tbody = appendRows(nodeView);
    const handle = nodeView.dom.querySelectorAll<HTMLElement>('.znote-row-handle')[0];
    // Default fallback height in jsdom (no layout) is 36px.
    handle.dispatchEvent(pointer('pointerdown', { clientX: 0, clientY: 100 }));
    window.dispatchEvent(pointer('pointermove', { clientX: 0, clientY: 130 }));
    expect((tbody.children[0] as HTMLElement).style.height).toBe('66px');
    expect(state().doc.firstChild!.attrs.rowHeights).toBeNull();
    window.dispatchEvent(pointer('pointerup', { clientX: 0, clientY: 130 }));
    expect(state().doc.firstChild!.attrs.rowHeights).toEqual([66]);

    const second = mountView(node);
    appendRows(second.nodeView);
    const handle2 = second.nodeView.dom.querySelectorAll<HTMLElement>('.znote-row-handle')[1];
    handle2.dispatchEvent(pointer('pointerdown', { clientX: 0, clientY: 100 }));
    window.dispatchEvent(pointer('pointermove', { clientX: 0, clientY: -500 }));
    window.dispatchEvent(pointer('pointerup', { clientX: 0, clientY: -500 }));
    expect(second.state().doc.firstChild!.attrs.rowHeights).toEqual([null, 32]);
  });

  it('restores the committed layout on pointercancel (column and row)', async () => {
    const node = tableNode({ colWidths: [120, 200], rowHeights: [44, 60] });
    const { nodeView, state } = mountView(node);
    const tbody = appendRows(nodeView);
    await settle();

    const colHandle = nodeView.dom.querySelectorAll<HTMLElement>('.znote-col-handle')[0];
    colHandle.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 0 }));
    window.dispatchEvent(pointer('pointermove', { clientX: 180, clientY: 0 }));
    expect(nodeView.dom.querySelector('table')!.style.width).toBe('400px');
    window.dispatchEvent(pointer('pointercancel'));
    expect(nodeView.dom.querySelector('table')!.style.width).toBe('320px');
    const cols = Array.from(nodeView.dom.querySelectorAll<HTMLTableColElement>('colgroup col'));
    expect(cols.map((col) => col.style.width)).toEqual(['120px', '200px']);
    expect(state().doc.firstChild!.attrs.colWidths).toEqual([120, 200]);
    expect(document.body.classList.contains('znote-table-resizing')).toBe(false);

    const rowHandle = nodeView.dom.querySelectorAll<HTMLElement>('.znote-row-handle')[0];
    rowHandle.dispatchEvent(pointer('pointerdown', { clientX: 0, clientY: 100 }));
    window.dispatchEvent(pointer('pointermove', { clientX: 0, clientY: 160 }));
    expect((tbody.children[0] as HTMLElement).style.height).toBe('104px');
    window.dispatchEvent(pointer('pointercancel'));
    expect((tbody.children[0] as HTMLElement).style.height).toBe('44px');
    expect(state().doc.firstChild!.attrs.rowHeights).toEqual([44, 60]);
  });

  it('disables handle hit-testing during a text-selection drag without breaking handle resizing', () => {
    const { nodeView, state } = mountView(tableNode({ colWidths: [120, 200] }));
    const tbody = appendRows(nodeView);
    document.body.appendChild(nodeView.dom);
    try {
      const cell = tbody.querySelector('td') as HTMLElement;
      const handle = nodeView.dom.querySelectorAll<HTMLElement>('.znote-col-handle')[0];

      // Primary-button press on cell text starts a possible selection drag:
      // the body class turns the empty handle strips' pointer-events off.
      cell.dispatchEvent(pointer('pointerdown', { clientX: 50, clientY: 20 }));
      expect(document.body.classList.contains('znote-table-selecting')).toBe(true);
      window.dispatchEvent(pointer('pointerup', { clientX: 50, clientY: 20 }));
      expect(document.body.classList.contains('znote-table-selecting')).toBe(false);

      // Pointer cancel and window blur also clear the guard.
      cell.dispatchEvent(pointer('pointerdown', { clientX: 50, clientY: 20 }));
      window.dispatchEvent(pointer('pointercancel'));
      expect(document.body.classList.contains('znote-table-selecting')).toBe(false);
      cell.dispatchEvent(pointer('pointerdown', { clientX: 50, clientY: 20 }));
      window.dispatchEvent(new Event('blur'));
      expect(document.body.classList.contains('znote-table-selecting')).toBe(false);

      // Non-primary buttons never start a selection drag.
      cell.dispatchEvent(pointer('pointerdown', { button: 2, clientX: 50, clientY: 20 }));
      expect(document.body.classList.contains('znote-table-selecting')).toBe(false);

      // Pressing the handle itself skips the guard, so resize still works.
      handle.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 10 }));
      expect(document.body.classList.contains('znote-table-selecting')).toBe(false);
      expect(document.body.classList.contains('znote-table-resizing-col')).toBe(true);
      window.dispatchEvent(pointer('pointermove', { clientX: 160, clientY: 10 }));
      expect(nodeView.dom.querySelector('table')!.style.width).toBe('380px');
      window.dispatchEvent(pointer('pointerup', { clientX: 160, clientY: 10 }));
      expect(state().doc.firstChild!.attrs.colWidths).toEqual([180, 200]);
      expect(document.body.classList.contains('znote-table-selecting')).toBe(false);
    } finally {
      nodeView.dom.remove();
    }

    // The CSS rule turns both handle kinds' pointer events off while selecting.
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(here, '../Editor.css'), 'utf8');
    expect(css).toMatch(
      /body\.znote-table-selecting\s+\.znote-surface\s+\.znote-col-handle,\s*body\.znote-table-selecting\s+\.znote-surface\s+\.znote-row-handle\s*\{[^}]*pointer-events:\s*none/,
    );
  });

  it('does not commit a click without a drag and refuses read-only views', () => {
    const { nodeView, state } = mountView(tableNode({ colWidths: [120, 200] }));
    const handle = nodeView.dom.querySelectorAll<HTMLElement>('.znote-col-handle')[0];
    handle.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 0 }));
    window.dispatchEvent(pointer('pointerup', { clientX: 100, clientY: 0 }));
    expect(state().doc.firstChild!.attrs.colWidths).toEqual([120, 200]);

    const readonly = mountView(tableNode(), false);
    const roHandle = readonly.nodeView.dom.querySelectorAll<HTMLElement>('.znote-col-handle')[0];
    roHandle.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 0 }));
    expect(document.body.classList.contains('znote-table-resizing')).toBe(false);
    window.dispatchEvent(pointer('pointermove', { clientX: 180, clientY: 0 }));
    window.dispatchEvent(pointer('pointerup', { clientX: 180, clientY: 0 }));
    expect(readonly.state().doc.firstChild!.attrs.colWidths).toBeNull();
  });

  it('applies updated attributes when ProseMirror calls update()', () => {
    const node = tableNode({ colWidths: [120, 200] });
    const { nodeView } = mountView(node);
    const next = node.type.create({ colWidths: [150, 150], rowHeights: [50] }, node.content);
    const update = nodeView.update as (node: PMNode) => boolean;
    expect(update.call(nodeView, next)).toBe(true);
    const cols = Array.from(nodeView.dom.querySelectorAll<HTMLTableColElement>('colgroup col'));
    expect(cols.map((col) => col.style.width)).toEqual(['150px', '150px']);
    expect(nodeView.dom.querySelector('table')!.style.width).toBe('300px');
  });

  it('keeps stored pixel widths and overflows a narrower container for horizontal scrolling', async () => {
    const node = tableNode({ colWidths: [400, 400] });
    const { nodeView } = mountView(node);
    const scroll = nodeView.dom.querySelector<HTMLElement>('.znote-table-scroll')!;
    let available = 400;
    Object.defineProperty(scroll, 'clientWidth', {
      configurable: true,
      get: () => available,
    });
    window.dispatchEvent(new Event('resize'));
    await settle();

    const table = nodeView.dom.querySelector('table')!;
    // Never squeezed proportionally to 100%: the table stays 800px wide and
    // the scroll container pans horizontally instead.
    expect(table.style.width).toBe('800px');
    expect(table.style.tableLayout).toBe('fixed');
    const cols = Array.from(nodeView.dom.querySelectorAll<HTMLTableColElement>('colgroup col'));
    expect(cols.map((col) => col.style.width)).toEqual(['400px', '400px']);

    // Widening the pane keeps the same pixel layout (no percent reflow).
    available = 1000;
    window.dispatchEvent(new Event('resize'));
    await settle();
    expect(table.style.width).toBe('800px');
    const restored = Array.from(nodeView.dom.querySelectorAll<HTMLTableColElement>('colgroup col'));
    expect(restored.map((col) => col.style.width)).toEqual(['400px', '400px']);
    expect(node.attrs.colWidths).toEqual([400, 400]);

    // Dragging a column wider past the container keeps the pixel width too.
    const handle = nodeView.dom.querySelectorAll<HTMLElement>('.znote-col-handle')[0];
    available = 400;
    drag(handle, () => {}, 400, 0, 520, 0);
    expect(nodeView.dom.querySelector('table')!.style.width).toBe('920px');
    const afterDrag = Array.from(nodeView.dom.querySelectorAll<HTMLTableColElement>('colgroup col'));
    expect(afterDrag.map((col) => col.style.width)).toEqual(['520px', '400px']);
  });

  it('lets a touch swipe scroll instead of resizing and only resizes after a long press', async () => {
    vi.useFakeTimers();
    try {
      const node = tableNode({ colWidths: [120, 200] });
      const { nodeView, state } = mountView(node);
      const handle = nodeView.dom.querySelectorAll<HTMLElement>('.znote-col-handle')[0];
      const table = nodeView.dom.querySelector('table')!;
      const touch = (type: string, init: MouseEventInit = {}) => {
        const event = pointer(type, init);
        Object.defineProperty(event, 'pointerType', { value: 'touch' });
        Object.defineProperty(event, 'pointerId', { value: 7 });
        return event;
      };

      // Touch press on the border strip: no resize yet, scrolling stays possible.
      const down = touch('pointerdown', { clientX: 100, clientY: 10 });
      handle.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(false);
      expect(document.body.classList.contains('znote-table-resizing')).toBe(false);
      expect(table.style.width).toBe('320px');

      // Swiping past the tolerance cancels the pending long press.
      window.dispatchEvent(touch('pointermove', { clientX: 100, clientY: 40 }));
      vi.advanceTimersByTime(1000);
      expect(document.body.classList.contains('znote-table-resizing')).toBe(false);
      window.dispatchEvent(touch('pointerup', { clientX: 100, clientY: 40 }));
      expect(state().doc.firstChild!.attrs.colWidths).toEqual([120, 200]);

      // A second press held past the long-press delay activates the resize.
      handle.dispatchEvent(touch('pointerdown', { clientX: 100, clientY: 10 }));
      vi.advanceTimersByTime(500);
      expect(document.body.classList.contains('znote-table-resizing-col')).toBe(true);
      const move = touch('pointermove', { clientX: 150, clientY: 10 });
      window.dispatchEvent(move);
      expect(table.style.width).toBe('370px');
      const cols = Array.from(nodeView.dom.querySelectorAll<HTMLTableColElement>('colgroup col'));
      expect(cols.map((col) => col.style.width)).toEqual(['170px', '200px']);
      window.dispatchEvent(touch('pointerup', { clientX: 150, clientY: 10 }));
      expect(state().doc.firstChild!.attrs.colWidths).toEqual([170, 200]);
      expect(document.body.classList.contains('znote-table-resizing-col')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets the table scroll horizontally on touch and keeps handle strips pan-friendly in CSS', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(here, '../Editor.css'), 'utf8');
    expect(css).toMatch(
      /\.znote-surface\s+\.znote-table-scroll\s*\{[^}]*overflow-x:\s*auto[^}]*touch-action:\s*pan-x\s+pan-y/,
    );
    expect(css).toMatch(/\.znote-surface\s+\.znote-table-scroll\s*\{[^}]*-webkit-overflow-scrolling:\s*touch/);
    expect(css).toMatch(
      /\.znote-surface\s+\.znote-col-handle,\s*\.znote-surface\s+\.znote-row-handle\s*\{[^}]*touch-action:\s*pan-x\s+pan-y/,
    );
    expect(css).not.toMatch(
      /\.znote-surface\s+\.znote-col-handle,\s*\.znote-surface\s+\.znote-row-handle\s*\{[^}]*touch-action:\s*none/,
    );
    expect(css).toMatch(
      /body\.znote-table-resizing\s+\.znote-surface\s+\.znote-table-scroll[^{]*\{[^}]*touch-action:\s*none/,
    );
  });

  it('uses slim 12px border strips so small cells stay editable', async () => {
    const { nodeView } = mountView(tableNode({ colWidths: [120, 200] }));
    const tbody = appendRows(nodeView);
    const scroll = nodeView.dom.querySelector<HTMLElement>('.znote-table-scroll')!;
    const table = nodeView.dom.querySelector('table')!;
    const rows = Array.from(tbody.querySelectorAll('tr'));
    const cells = Array.from(tbody.querySelectorAll('td, th'));
    Object.defineProperty(scroll, 'clientLeft', { value: 0, configurable: true });
    Object.defineProperty(scroll, 'scrollLeft', { value: 0, configurable: true });
    Object.defineProperty(scroll, 'scrollTop', { value: 0, configurable: true });
    scroll.getBoundingClientRect = () => new DOMRect(100, 200, 320, 100);
    table.getBoundingClientRect = () => new DOMRect(100, 200, 320, 100);
    rows[0].getBoundingClientRect = () => new DOMRect(100, 200, 320, 50);
    rows[1].getBoundingClientRect = () => new DOMRect(100, 250, 320, 50);
    cells[0].getBoundingClientRect = () => new DOMRect(100, 200, 120, 50);
    cells[1].getBoundingClientRect = () => new DOMRect(220, 200, 200, 50);
    cells[2].getBoundingClientRect = () => new DOMRect(100, 250, 120, 50);
    cells[3].getBoundingClientRect = () => new DOMRect(220, 250, 200, 50);
    window.dispatchEvent(new Event('resize'));
    await settle();

    const colHandles = Array.from(nodeView.dom.querySelectorAll<HTMLElement>('.znote-col-handle'));
    const rowHandles = Array.from(nodeView.dom.querySelectorAll<HTMLElement>('.znote-row-handle'));
    // 12px strip centred on the border: 6px into each side.
    expect(colHandles.map((handle) => handle.style.left)).toEqual(['114px', '314px']);
    expect(rowHandles.map((handle) => handle.style.top)).toEqual(['44px', '94px']);

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(here, '../Editor.css'), 'utf8');
    expect(css).toMatch(/\.znote-surface\s+\.znote-col-handle\s*\{[^}]*width:\s*12px/);
    expect(css).toMatch(/\.znote-surface\s+\.znote-row-handle\s*\{[^}]*height:\s*12px/);
    expect(css).not.toMatch(/\.znote-surface\s+\.znote-col-handle\s*\{[^}]*width:\s*32px/);
    expect(css).not.toMatch(/\.znote-surface\s+\.znote-row-handle\s*\{[^}]*height:\s*32px/);
  });

  it('reveals only the resize handle whose border strip is hovered', async () => {
    const { nodeView } = mountView(tableNode({ colWidths: [120, 200] }));
    const tbody = appendRows(nodeView);
    const wrap = nodeView.dom as HTMLElement;
    const colHandles = Array.from(nodeView.dom.querySelectorAll<HTMLElement>('.znote-col-handle'));
    const rowHandles = Array.from(nodeView.dom.querySelectorAll<HTMLElement>('.znote-row-handle'));
    const move = (target: EventTarget, type = 'pointermove') => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    };
    const hot = (elements: HTMLElement[]) => elements.map((el) => el.dataset.hot ?? null);

    // Hovering the interior of a cell shows nothing.
    const cell = tbody.querySelectorAll('tr')[1].children[1] as HTMLElement;
    move(cell);
    expect(hot(colHandles)).toEqual([null, null]);
    expect(hot(rowHandles)).toEqual([null, null]);

    // Entering a column border strip lights up only that border line.
    move(colHandles[1]);
    expect(hot(colHandles)).toEqual([null, 'true']);
    expect(hot(rowHandles)).toEqual([null, null]);

    move(colHandles[0]);
    expect(hot(colHandles)).toEqual(['true', null]);
    expect(hot(rowHandles)).toEqual([null, null]);

    // Entering a row border strip lights up only that row line.
    move(rowHandles[0]);
    expect(hot(colHandles)).toEqual([null, null]);
    expect(hot(rowHandles)).toEqual(['true', null]);

    // Moving back into the cell interior clears the highlight; leaving does too.
    move(cell);
    expect(hot(colHandles)).toEqual([null, null]);
    expect(hot(rowHandles)).toEqual([null, null]);
    move(colHandles[0]);
    expect(hot(colHandles)).toEqual(['true', null]);
    move(wrap, 'pointerleave');
    expect(hot(colHandles)).toEqual([null, null]);
    expect(hot(rowHandles)).toEqual([null, null]);
  });
});

describe('wide table layout', () => {
  function wideTable(cols: number, cellText = 'v'): PMNode {
    const header = editorSchema.nodes.table_row.create(
      null,
      Array.from({ length: cols }, (_, c) => cell(`C${c}`, true)),
    );
    const body = editorSchema.nodes.table_row.create(
      null,
      Array.from({ length: cols }, (_, c) => cell(`${cellText}${c}`, false)),
    );
    return editorSchema.node('table', {}, [header, body]);
  }

  it('uses fixed column layout with explicit widths for wide tables without stored widths', () => {
    const node = wideTable(WIDE_TABLE_COLUMNS);
    const { nodeView } = mountView(node);
    const table = nodeView.dom.querySelector('table')!;
    expect(nodeView.dom.dataset.wide).toBe('true');
    expect(table.style.tableLayout).toBe('fixed');
    expect(table.style.width).toBe(`${WIDE_TABLE_COLUMNS * 160}px`);
    const cols = Array.from(nodeView.dom.querySelectorAll('col'));
    expect(cols).toHaveLength(WIDE_TABLE_COLUMNS);
    expect(cols[0].style.width).toBe('160px');
  });

  it('skips rebuilding colgroup and handles when only cell content changes', () => {
    const node = wideTable(20, 'a');
    const { nodeView } = mountView(node);
    const firstCol = nodeView.dom.querySelector('col');
    const firstHandle = nodeView.dom.querySelector('.znote-col-handle');
    const next = wideTable(20, 'b');
    expect(nodeView.update?.(next, [], undefined as never)).toBe(true);
    expect(nodeView.dom.querySelector('col')).toBe(firstCol);
    expect(nodeView.dom.querySelector('.znote-col-handle')).toBe(firstHandle);
  });
});
