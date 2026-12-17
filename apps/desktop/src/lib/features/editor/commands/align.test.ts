import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection, type Command } from 'prosemirror-state';

import { editorSchema } from '../schema';
import {
  TABLE_ALIGN_OPTIONS,
  TEXT_ALIGN_OPTIONS,
  effectiveAlign,
  effectiveValign,
  normalizeCellAlign,
  normalizeValign,
  tableAlignOptionFromCommand,
} from '../alignment';
import {
  alignUnavailableReason,
  alignmentStateAt,
  alignmentTargetPositions,
  setTableAlignmentCommand,
  setTableValignCommand,
  setTextAlignmentCommand,
} from './align';
import { findTableContext, insertColumnRight } from './table';
import { computeActiveState } from '../editorActive';

type Align = 'left' | 'center' | 'right' | null;

function paragraph(text = '', align: Align = null): PMNode {
  return editorSchema.node(
    'paragraph',
    { align },
    text ? [editorSchema.text(text)] : [],
  );
}

function heading(level: number, text: string): PMNode {
  return editorSchema.node('heading', { level }, [editorSchema.text(text)]);
}

function cell(
  text: string,
  header: boolean,
  align: Align = null,
  valign: 'top' | 'middle' | 'bottom' | null = null,
): PMNode {
  return editorSchema.node(
    header ? 'table_header' : 'table_cell',
    { align, valign },
    [paragraph(text)],
  );
}

function table(): PMNode {
  return editorSchema.node('table', null, [
    editorSchema.node('table_row', null, [cell('A', true), cell('B', true)]),
    editorSchema.node('table_row', null, [cell('1', false), cell('2', false)]),
    editorSchema.node('table_row', null, [cell('3', false), cell('4', false)]),
  ]);
}

function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

function stateOf(document: PMNode, from: number, to = from): EditorState {
  const base = EditorState.create({ schema: editorSchema, doc: document });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, from, to)));
}

function run(state: EditorState, command: Command): EditorState {
  let next = state;
  command(state, (tr) => {
    next = state.apply(tr);
  });
  return next;
}

/** Position inside the first cell's paragraph text (row, col, offset). */
function cellTextPos(document: PMNode, row: number, col: number, offset = 1): number {
  const tableNode = document.firstChild!;
  let pos = 1; // inside table content? doc child starts at 0; table content at 1
  for (let r = 0; r < row; r += 1) pos += tableNode.child(r).nodeSize;
  pos += 1; // into row
  const rowNode = tableNode.child(row);
  for (let c = 0; c < col; c += 1) pos += rowNode.child(c).nodeSize;
  pos += 1; // into cell
  pos += 1; // into paragraph
  return pos + offset;
}

describe('alignment model', () => {
  it('exposes three text options and nine unique table-cell options in row order', () => {
    expect(TEXT_ALIGN_OPTIONS.map((option) => option.id)).toEqual([
      'align-left',
      'align-center',
      'align-right',
    ]);
    expect(TEXT_ALIGN_OPTIONS.map((option) => option.label)).toEqual(['左对齐', '居中', '右对齐']);
    expect(TABLE_ALIGN_OPTIONS).toHaveLength(9);
    expect(new Set(TABLE_ALIGN_OPTIONS.map((option) => option.id)).size).toBe(9);
    expect(new Set(TABLE_ALIGN_OPTIONS.map((option) => option.icon)).size).toBe(9);
    expect(TABLE_ALIGN_OPTIONS.map((option) => [option.align, option.valign])).toEqual([
      ['left', 'top'],
      ['center', 'top'],
      ['right', 'top'],
      ['left', 'middle'],
      ['center', 'middle'],
      ['right', 'middle'],
      ['left', 'bottom'],
      ['center', 'bottom'],
      ['right', 'bottom'],
    ]);
    expect(TABLE_ALIGN_OPTIONS[0].label).toBe('左上对齐');
    expect(TABLE_ALIGN_OPTIONS[4].label).toBe('居中对齐');
    expect(TABLE_ALIGN_OPTIONS[8].title).toBe('表格右下对齐');
    expect(tableAlignOptionFromCommand('table-align-center-bottom')?.valign).toBe('bottom');
    expect(tableAlignOptionFromCommand('align-center')).toBeNull();
    expect(tableAlignOptionFromCommand('callout-info')).toBeNull();
  });

  it('normalises defaults: left/middle are the null defaults', () => {
    expect(normalizeCellAlign('left')).toBeNull();
    expect(normalizeCellAlign('center')).toBe('center');
    expect(normalizeCellAlign('right')).toBe('right');
    expect(normalizeValign('middle')).toBeNull();
    expect(normalizeValign('top')).toBe('top');
    expect(normalizeValign('bottom')).toBe('bottom');
    expect(effectiveAlign(null)).toBe('left');
    expect(effectiveAlign('center')).toBe('center');
    expect(effectiveValign(null)).toBe('middle');
    expect(effectiveValign('bottom')).toBe('bottom');
  });
});

describe('body text alignment', () => {
  it('aligns a paragraph left / center / right and resets left to the default', () => {
    const id = doc(paragraph('hello'));
    const centered = run(stateOf(id, 1), setTextAlignmentCommand('center'));
    expect(centered.doc.firstChild?.attrs.align).toBe('center');
    const right = run(stateOf(centered.doc, 1), setTextAlignmentCommand('right'));
    expect(right.doc.firstChild?.attrs.align).toBe('right');
    const left = run(stateOf(right.doc, 1), setTextAlignmentCommand('left'));
    expect(left.doc.firstChild?.attrs.align).toBeNull();
  });

  it('aligns headings and keeps their level', () => {
    const state = stateOf(doc(heading(2, 'Title')), 2);
    const next = run(state, setTextAlignmentCommand('center'));
    expect(next.doc.firstChild?.type.name).toBe('heading');
    expect(next.doc.firstChild?.attrs.level).toBe(2);
    expect(next.doc.firstChild?.attrs.align).toBe('center');
  });

  it('applies to every paragraph and heading touched by a range selection', () => {
    const document = doc(paragraph('one'), heading(1, 'two'), paragraph('three'));
    // From inside "one" to inside "three".
    const from = 1;
    const to = document.content.size - 3;
    const state = stateOf(document, from, to);
    const next = run(state, setTextAlignmentCommand('center'));
    const aligns: Array<string | null> = [];
    next.doc.forEach((child) => aligns.push(child.attrs.align ?? null));
    expect(aligns).toEqual(['center', 'center', 'center']);
    expect(alignmentTargetPositions(state)).toHaveLength(3);
  });

  it('leaves paragraphs inside list items unsupported with a clear reason', () => {
    const list = editorSchema.node('bullet_list', null, [
      editorSchema.node('list_item', null, [paragraph('item')]),
    ]);
    const state = stateOf(doc(list), 4);
    expect(setTextAlignmentCommand('center')(state)).toBe(false);
    expect(alignUnavailableReason(state)).toBe('列表中不支持段落对齐');
    expect(alignmentStateAt(state).kind).toBe('none');
    expect(alignmentTargetPositions(state)).toEqual([]);
  });

  it('does not align code blocks', () => {
    const code = editorSchema.node('code_block', null, [editorSchema.text('x')]);
    const state = stateOf(doc(code), 2);
    expect(setTextAlignmentCommand('center')(state)).toBe(false);
    expect(alignUnavailableReason(state)).toBe('当前内容不支持对齐');
  });

  it('reports alignment state and active keys for toolbar / context menus', () => {
    const state = stateOf(doc(paragraph('x', 'right')), 1);
    expect(alignmentStateAt(state)).toMatchObject({ kind: 'text', align: 'right' });
    const active = computeActiveState(state);
    expect(active['align-right']).toBe(true);
    expect(active['align-left']).toBe(false);
    expect(active['in-table']).toBe(false);
    expect(active['can-align']).toBe(true);
  });
});

describe('table cell alignment (3 × 3)', () => {
  it('sets both horizontal and vertical alignment on the current cell', () => {
    const document = doc(table());
    const pos = cellTextPos(document, 1, 0);
    const state = stateOf(document, pos);
    const next = run(state, setTableAlignmentCommand('center', 'top'));
    const cellNode = next.doc.firstChild!.child(1).child(0);
    expect(cellNode.attrs.align).toBe('center');
    expect(cellNode.attrs.valign).toBe('top');
    // Other cells are untouched.
    expect(next.doc.firstChild!.child(1).child(1).attrs.valign).toBeNull();
    expect(next.doc.firstChild!.child(2).child(0).attrs.align).toBeNull();
  });

  it('keeps the axes independent: horizontal preserves vertical and vice versa', () => {
    const document = doc(table());
    const pos = cellTextPos(document, 1, 1);
    let state = stateOf(document, pos);
    state = run(state, setTableAlignmentCommand('right', 'bottom'));
    state = run(state, setTextAlignmentCommand('center'));
    let cellNode = state.doc.firstChild!.child(1).child(1);
    expect(cellNode.attrs.align).toBe('center');
    expect(cellNode.attrs.valign).toBe('bottom');
    state = run(state, setTableValignCommand('top'));
    cellNode = state.doc.firstChild!.child(1).child(1);
    expect(cellNode.attrs.align).toBe('center');
    expect(cellNode.attrs.valign).toBe('top');
    state = run(state, setTableValignCommand('middle'));
    cellNode = state.doc.firstChild!.child(1).child(1);
    expect(cellNode.attrs.valign).toBeNull();
    state = run(state, setTextAlignmentCommand('left'));
    cellNode = state.doc.firstChild!.child(1).child(1);
    expect(cellNode.attrs.align).toBeNull();
    expect(cellNode.attrs.valign).toBeNull();
  });

  it('applies the nine options to the current cell only when the caret is collapsed', () => {
    const document = doc(table());
    const pos = cellTextPos(document, 2, 1);
    for (const option of TABLE_ALIGN_OPTIONS) {
      let state = stateOf(document, pos);
      state = run(state, setTableAlignmentCommand(option.align, option.valign));
      const cellNode = state.doc.firstChild!.child(2).child(1);
      expect([cellNode.attrs.align ?? 'left', cellNode.attrs.valign ?? 'middle']).toEqual([
        option.align,
        option.valign === 'top' || option.valign === 'bottom' ? option.valign : 'middle',
      ]);
    }
  });

  it('commands decline outside a table', () => {
    const state = stateOf(doc(paragraph('x')), 1);
    expect(setTableAlignmentCommand('center', 'top')(state)).toBe(false);
    expect(setTableValignCommand('bottom')(state)).toBe(false);
  });

  it('reports table alignment state and active keys', () => {
    const document = doc(table());
    const pos = cellTextPos(document, 1, 1);
    const state = stateOf(document, pos);
    let current = run(state, setTableAlignmentCommand('right', 'bottom'));
    const active = computeActiveState(current);
    expect(active['in-table']).toBe(true);
    expect(active['align-right']).toBe(true);
    expect(active['valign-bottom']).toBe(true);
    expect(active['valign-middle']).toBe(false);
    expect(alignmentStateAt(current)).toEqual({
      kind: 'table',
      align: 'right',
      valign: 'bottom',
      reason: null,
    });
    current = run(current, setTableValignCommand('top'));
    expect(computeActiveState(current)['valign-top']).toBe(true);
  });

  it('inserting a column copies the neighbour cell align and valign', () => {
    const document = doc(table());
    // Inserting right of the last column copies that column's cell settings.
    const pos = cellTextPos(document, 1, 1);
    let state = stateOf(document, pos);
    state = run(state, setTableAlignmentCommand('center', 'top'));
    state = run(state, setTableValignCommand('top'));
    expect(findTableContext(state)).not.toBeNull();
    let next = state;
    insertColumnRight(editorSchema)(state, (tr) => {
      next = state.apply(tr);
    });
    const row = next.doc.firstChild!.child(1);
    // New column inserted right of the current cell copies its alignment.
    expect(row.child(2).attrs.align).toBe('center');
    expect(row.child(2).attrs.valign).toBe('top');
  });
});
