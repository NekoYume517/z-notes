import { flushSync, mount, unmount } from './testEditor';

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
if (typeof window !== 'undefined') {
  window.scrollBy = () => {};
}
if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}
if (typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.animate !== 'function') {
  (HTMLElement.prototype as unknown as { animate: () => null }).animate = () => null;
}

import { afterEach, describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import Editor from './Editor';
import { editorSchema } from './schema';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  docs: PMNode[];
  instance: {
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

function cell(text: string, header = false): PMNode {
  return editorSchema.node(header ? 'table_header' : 'table_cell', null, [paragraph(text)]);
}

function tableDoc(): PMNode {
  return editorSchema.node('doc', null, [
    editorSchema.node('table', null, [
      editorSchema.node('table_row', null, [cell('A', true), cell('B', true)]),
      editorSchema.node('table_row', null, [cell('1'), cell('')]),
    ]),
  ]);
}

function mountEditor(initialDoc: PMNode): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const docs: PMNode[] = [];
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc, onchange: (next: PMNode) => docs.push(next) } as never,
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

function press(h: Harness, key: string, init: KeyboardEventInit = {}): void {
  h.surface.focus();
  flushSync(() => {
    h.surface.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

describe('alignment keyboard shortcuts', () => {
  it('aligns body text with Ctrl+Shift+L / E / R', () => {
    const h = mountEditor(editorSchema.node('doc', null, [paragraph('hello')]));
    h.instance.selectRange!(2, 2);
    press(h, 'E', { ctrlKey: true, shiftKey: true });
    const p = h.surface.querySelector('p')!;
    expect(p.getAttribute('data-align')).toBe('center');
    expect(p.getAttribute('style') ?? '').toContain('text-align: center');

    press(h, 'R', { ctrlKey: true, shiftKey: true });
    expect(h.surface.querySelector('p')!.getAttribute('data-align')).toBe('right');

    press(h, 'L', { ctrlKey: true, shiftKey: true });
    expect(h.surface.querySelector('p')!.getAttribute('data-align')).toBeNull();
  });

  it('sets cell horizontal alignment with Ctrl+Shift+L/E/R and vertical with Ctrl+Alt+Shift+T/M/B', () => {
    const h = mountEditor(tableDoc());
    // Caret in the first body cell (row 1, col 0).
    let cellPos = -1;
    tableDoc().descendants((node, pos) => {
      if (node.type.name === 'table_cell' && cellPos < 0) cellPos = pos;
      return true;
    });
    const textPos = cellPos + 3; // into cell, into paragraph, after '1'
    h.instance.selectRange!(textPos, textPos);
    press(h, 'E', { ctrlKey: true, shiftKey: true });
    let td = h.surface.querySelectorAll('td')[0]!;
    expect(td.getAttribute('style') ?? '').toContain('text-align: center');

    press(h, 'T', { ctrlKey: true, altKey: true, shiftKey: true });
    td = h.surface.querySelectorAll('td')[0]!;
    expect(td.getAttribute('style') ?? '').toContain('vertical-align: top');
    expect(td.getAttribute('style') ?? '').toContain('text-align: center');

    press(h, 'B', { ctrlKey: true, altKey: true, shiftKey: true });
    td = h.surface.querySelectorAll('td')[0]!;
    expect(td.getAttribute('style') ?? '').toContain('vertical-align: bottom');

    press(h, 'M', { ctrlKey: true, altKey: true, shiftKey: true });
    td = h.surface.querySelectorAll('td')[0]!;
    expect(td.getAttribute('style') ?? '').not.toContain('vertical-align');
    expect(td.getAttribute('style') ?? '').toContain('text-align: center');

    press(h, 'R', { ctrlKey: true, shiftKey: true });
    td = h.surface.querySelectorAll('td')[0]!;
    expect(td.getAttribute('style') ?? '').toContain('text-align: right');
  });

  it('ignores vertical alignment shortcuts outside a table', () => {
    const h = mountEditor(editorSchema.node('doc', null, [paragraph('hello')]));
    h.instance.selectRange!(2, 2);
    press(h, 'T', { ctrlKey: true, altKey: true, shiftKey: true });
    expect(h.surface.querySelector('p')!.getAttribute('data-align')).toBeNull();
  });
});

describe('alignment slash menu inside a table cell', () => {
  it('offers the nine table-cell alignments and applies one', () => {
    const h = mountEditor(tableDoc());
    let cellPos = -1;
    tableDoc().descendants((node, pos) => {
      if (node.type.name === 'table_cell' && pos > cellPos) cellPos = pos;
      return true;
    });
    // Caret inside the last (empty) body cell's paragraph.
    const cursor = cellPos + 2;
    h.instance.selectRange!(cursor, cursor);
    flushSync(() => h.instance.typeText!('/左上'));
    flushSync();
    const ids = Array.from(h.target.querySelectorAll('[data-slash-id]')).map((el) =>
      el.getAttribute('data-slash-id'),
    );
    expect(ids).toEqual(['table-align-left-top']);
    // The text-alignment entries are replaced by the nine cell alignments in a table.
    expect(h.target.querySelector('[data-slash-id="align-center"]')).toBeNull();
    press(h, 'Enter');
    const tds = h.surface.querySelectorAll('td');
    const last = tds[tds.length - 1]!;
    expect(last.textContent).toBe('');
    expect(last.getAttribute('style') ?? '').toContain('vertical-align: top');
  });

  it('offers the three text alignments outside tables and applies 居中', () => {
    const h = mountEditor(editorSchema.node('doc', null, [paragraph('')]));
    h.instance.selectRange!(1, 1);
    flushSync(() => h.instance.typeText!('/居中'));
    flushSync();
    const ids = Array.from(h.target.querySelectorAll('[data-slash-id]')).map((el) =>
      el.getAttribute('data-slash-id'),
    );
    expect(ids).toEqual(['align-center']);
    press(h, 'Enter');
    const p = h.surface.querySelector('p')!;
    expect(p.textContent).toBe('');
    expect(p.getAttribute('data-align')).toBe('center');
  });
});
