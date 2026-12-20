/**
 * Table feature integration through a mounted Editor:
 * floating table toolbar visibility/commands, typing in cells, Tab safety,
 * HTML table paste, and drag-resizing committed into the document.
 */
import { flushSync, mount, tick, unmount } from './testEditor';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [new DOMRect(8, 20, 40, 18)] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(8, 20, 40, 18);
}
if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}
if (typeof window !== 'undefined') {
  window.scrollBy = () => {};
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorView } from 'prosemirror-view';

import Editor from './Editor';
import { editorSchema } from './schema';
import { cellTextPosition } from './commands/table';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  docs: PMNode[];
  instance: {
    scrollToPosition?: (pos: number) => void;
    typeText?: (text: string) => void;
    selectRange?: (a: number, b: number) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function paragraph(text = ''): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function cell(text: string, header: boolean): PMNode {
  return editorSchema.node(header ? 'table_header' : 'table_cell', null, [
    paragraph(text),
  ]);
}

function table(attrs: Record<string, unknown> = {}): PMNode {
  return editorSchema.node('table', attrs, [
    editorSchema.node('table_row', null, [cell('A', true), cell('B', true)]),
    editorSchema.node('table_row', null, [cell('1', false), cell('2', false)]),
  ]);
}

function mountEditor(initialDoc: PMNode): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const docs: PMNode[] = [];
  const instance = mount(Editor as never, {
    target,
    props: {
      initialDoc,
      onchange: (doc: PMNode) => docs.push(doc),
    } as never,
  });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  if (!surface) throw new Error('editor surface not mounted');
  const harness: Harness = {
    target,
    surface,
    docs,
    instance: instance as never,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function pointer(type: string, init: MouseEventInit = {}): MouseEvent {
  return new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
}

describe('table commands in the mounted editor', () => {
  it('never shows a floating table toolbar when the caret enters a table', () => {
    const doc = editorSchema.nodes.doc.create(null, [paragraph('before'), table()]);
    const h = mountEditor(doc);
    const tablePos = doc.child(0).nodeSize;
    h.instance.selectRange!(1, 1);
    expect(h.target.querySelector('[data-table-toolbar]')).toBeNull();

    const cellPos = cellTextPosition(tablePos, table(), 0, 0);
    h.instance.selectRange!(cellPos, cellPos);
    flushSync();
    expect(h.target.querySelector('[data-table-toolbar]')).toBeNull();
  });

  it('runs insert-row-below and delete-table from the context menu', () => {
    const doc = editorSchema.nodes.doc.create(null, [table()]);
    const h = mountEditor(doc);
    const cellPos = cellTextPosition(0, table(), 0, 1);
    const spy = vi.spyOn(EditorView.prototype, 'posAtCoords').mockImplementation(() => ({
      pos: cellPos,
      inside: cellPos,
      affinity: 0,
    }));
    try {
      h.instance.selectRange!(cellPos, cellPos);
      flushSync();
      const openMenu = () => {
        flushSync(() => {
          h.surface.dispatchEvent(
            new MouseEvent('contextmenu', {
              bubbles: true,
              cancelable: true,
              clientX: 80,
              clientY: 90,
            }),
          );
        });
      };
      const clickCommand = (id: string) => {
        const button = h.target.querySelector<HTMLButtonElement>(
          `[data-context-command="${id}"]`,
        );
        expect(button).not.toBeNull();
        flushSync(() => button!.click());
      };

      openMenu();
      clickCommand('insert-row-below');
      expect(h.surface.querySelectorAll('table tr')).toHaveLength(3);
      expect(h.surface.querySelectorAll('table th')).toHaveLength(2);
      expect(h.surface.querySelectorAll('table td')).toHaveLength(4);
      expect(h.docs.length).toBeGreaterThan(0);
      expect(() => h.docs[h.docs.length - 1].check()).not.toThrow();

      openMenu();
      clickCommand('delete-table');
      expect(h.surface.querySelector('table')).toBeNull();
      expect(h.target.querySelector('[data-table-toolbar]')).toBeNull();
      expect(() => h.docs[h.docs.length - 1].check()).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps cell typing and Tab working inside a table', () => {
    const doc = editorSchema.nodes.doc.create(null, [table()]);
    const h = mountEditor(doc);
    const cellPos = cellTextPosition(0, table(), 1, 0);
    h.instance.selectRange!(cellPos, cellPos);
    h.instance.typeText!('X');
    flushSync();
    expect(h.surface.querySelectorAll('table td')[0].textContent).toBe('X1');

    const before = h.docs[h.docs.length - 1];
    flushSync(() => {
      h.surface.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
      );
    });
    expect(h.docs[h.docs.length - 1] ?? before).toBeTruthy();
    expect(h.surface.querySelectorAll('table tr')).toHaveLength(2);
    expect(() => (h.docs[h.docs.length - 1] ?? before).check()).not.toThrow();
  });

  it('pastes an HTML table into an editable table with headers and cells', async () => {
    const h = mountEditor(editorSchema.nodes.doc.create(null, [paragraph('')]));
    h.instance.selectRange!(1, 1);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    const html =
      '<table><thead><tr><th>H1</th><th>H2</th></tr></thead>' +
      '<tbody><tr><td>C1</td><td>C2</td></tr></tbody></table>';
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [],
        getData: (type: string) => (type === 'text/html' ? html : type === 'text/plain' ? '' : ''),
        setData: () => {},
        clearData: () => {},
      },
    });
    flushSync(() => {
      h.surface.dispatchEvent(event);
    });
    await tick();
    flushSync();
    expect(h.surface.querySelectorAll('table th')).toHaveLength(2);
    expect(h.surface.querySelectorAll('table td')).toHaveLength(2);
    expect(h.surface.textContent).toContain('H1');
    expect(h.surface.textContent).toContain('C1');
  });
});

describe('table resizing in the mounted editor', () => {
  it('renders column/row handles and commits a column drag to the document', async () => {
    const doc = editorSchema.nodes.doc.create(null, [
      table({ colWidths: [120, 200], rowHeights: [44, 60] }),
    ]);
    const h = mountEditor(doc);
    await tick();
    flushSync();
    const wrap = h.surface.querySelector<HTMLElement>('.znote-table-wrap');
    expect(wrap).not.toBeNull();
    expect(h.surface.querySelectorAll('.znote-col-handle')).toHaveLength(2);
    expect(h.surface.querySelectorAll('.znote-row-handle')).toHaveLength(2);
    const tableEl = h.surface.querySelector('table')!;
    expect(tableEl.style.tableLayout).toBe('fixed');
    expect(tableEl.style.width).toBe('320px');
    const cols = Array.from(h.surface.querySelectorAll<HTMLTableColElement>('colgroup col'));
    expect(cols.map((col) => col.style.width)).toEqual(['120px', '200px']);

    const handle = h.surface.querySelectorAll<HTMLElement>('.znote-col-handle')[0];
    const docsBeforeDrag = h.docs.length;
    flushSync(() => {
      handle.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 20 }));
      window.dispatchEvent(pointer('pointermove', { clientX: 160, clientY: 20 }));
    });
    expect(h.surface.querySelector('table')!.style.width).toBe('380px');
    expect(h.docs.length).toBe(docsBeforeDrag);
    flushSync(() => {
      window.dispatchEvent(pointer('pointerup', { clientX: 160, clientY: 20 }));
    });
    const latest = h.docs[h.docs.length - 1];
    expect(latest.firstChild!.attrs.colWidths).toEqual([180, 200]);
    expect(() => latest.check()).not.toThrow();
    await tick();
    flushSync();
    const after = h.surface.querySelector('table')!;
    expect(after.style.width).toBe('380px');

    // Row drag commits rowHeights and clamps to the minimum.
    const rowHandle = h.surface.querySelectorAll<HTMLElement>('.znote-row-handle')[0];
    flushSync(() => {
      rowHandle.dispatchEvent(pointer('pointerdown', { clientX: 0, clientY: 100 }));
      window.dispatchEvent(pointer('pointermove', { clientX: 0, clientY: -500 }));
      window.dispatchEvent(pointer('pointerup', { clientX: 0, clientY: -500 }));
    });
    const latestRow = h.docs[h.docs.length - 1];
    expect(latestRow.firstChild!.attrs.rowHeights).toEqual([32, 60]);
    expect(() => latestRow.check()).not.toThrow();
  });
});

describe('table selection drags in the mounted editor', () => {
  it('marks the document as selecting on a cell press and clears it on release', async () => {
    const doc = editorSchema.nodes.doc.create(null, [table({ colWidths: [120, 200] })]);
    const h = mountEditor(doc);
    await tick();
    flushSync();
    const cell = h.surface.querySelector<HTMLElement>('table td')!;
    const handle = h.surface.querySelector<HTMLElement>('.znote-col-handle')!;
    try {
      flushSync(() => {
        cell.dispatchEvent(pointer('pointerdown', { clientX: 20, clientY: 20 }));
      });
      expect(document.body.classList.contains('znote-table-selecting')).toBe(true);
      // A handle press during a drag is not a resize: the guard class is still
      // what disables the strips' hit-testing.
      flushSync(() => {
        window.dispatchEvent(pointer('pointerup', { clientX: 20, clientY: 20 }));
      });
      expect(document.body.classList.contains('znote-table-selecting')).toBe(false);

      // Pressing a handle itself never sets the guard class.
      flushSync(() => {
        handle.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 20 }));
      });
      expect(document.body.classList.contains('znote-table-selecting')).toBe(false);
      flushSync(() => {
        window.dispatchEvent(pointer('pointerup', { clientX: 100, clientY: 20 }));
      });
    } finally {
      document.body.classList.remove('znote-table-selecting');
    }
  });
});

describe('table scrollbar pointer handling in the mounted editor', () => {
  function mockTableScroller(h: Harness): HTMLElement {
    const scroll = h.surface.querySelector<HTMLElement>('.znote-table-scroll')!;
    scroll.getBoundingClientRect = () => new DOMRect(0, 0, 400, 200);
    Object.defineProperty(scroll, 'clientWidth', { value: 400, configurable: true });
    Object.defineProperty(scroll, 'clientHeight', { value: 180, configurable: true });
    Object.defineProperty(scroll, 'scrollWidth', { value: 1600, configurable: true });
    return scroll;
  }

  it('does not focus, select or hand a table horizontal scrollbar press to ProseMirror', () => {
    const h = mountEditor(editorSchema.nodes.doc.create(null, [table()]));
    const scroll = mockTableScroller(h);
    const posAtCoords = vi.spyOn(EditorView.prototype, 'posAtCoords');
    const focusSpy = vi.spyOn(h.surface, 'focus');
    try {
      const pointerDown = pointer('pointerdown', { clientX: 100, clientY: 195 });
      flushSync(() => {
        scroll.dispatchEvent(pointerDown);
      });
      expect(pointerDown.defaultPrevented).toBe(true);
      expect(focusSpy).not.toHaveBeenCalled();

      const mouseDown = pointer('mousedown', { clientX: 100, clientY: 195 });
      flushSync(() => {
        scroll.dispatchEvent(mouseDown);
      });
      expect(mouseDown.defaultPrevented).toBe(true);
      expect(posAtCoords).not.toHaveBeenCalled();
    } finally {
      posAtCoords.mockRestore();
      focusSpy.mockRestore();
    }
  });

  it('keeps normal cell clicks focusable and selectable', () => {
    const h = mountEditor(editorSchema.nodes.doc.create(null, [table()]));
    mockTableScroller(h);
    const cell = h.surface.querySelector<HTMLElement>('table td')!;
    const focusSpy = vi.spyOn(h.surface, 'focus');
    try {
      const down = pointer('pointerdown', { clientX: 50, clientY: 50 });
      flushSync(() => {
        cell.dispatchEvent(down);
      });
      expect(down.defaultPrevented).toBe(false);
      expect(focusSpy).toHaveBeenCalled();
    } finally {
      focusSpy.mockRestore();
    }
  });
});
