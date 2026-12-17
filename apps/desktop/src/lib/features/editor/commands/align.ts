/**
 * Alignment commands for body text (left / center / right) and table cells
 * (left/center/right × top/middle/bottom).
 *
 *  - Text alignment applies to every paragraph / heading touched by the
 *    selection. Paragraphs inside list items are excluded (the Markdown sidecar
 *    only lives between blocks, not inside list items) and table cells use
 *    their own 9-way cell alignment instead.
 *  - Inside a table cell the horizontal command (`setTextAlignmentCommand`)
 *    targets the cell's own `align` attr and keeps its vertical alignment, so
 *    the same Ctrl+Shift+L/E/R shortcuts work in both contexts.
 *  - `setTableAlignmentCommand` sets both axes (the 3×3 grid); the two axes
 *    are independent, so callers can update either one.
 */
import type { Node as PMNode, ResolvedPos, Schema } from 'prosemirror-model';
import type { Command, EditorState, Transaction } from 'prosemirror-state';

import {
  effectiveAlign,
  effectiveValign,
  normalizeCellAlign,
  normalizeTextAlign,
  normalizeValign,
  type TableValign,
  type TextAlign,
} from '../alignment';
import { findTableContext, type TableContext } from './table';
import { markStructuralMotion } from '../motionMeta';

export interface AlignmentState {
  /** `text` for body paragraphs/headings, `table` inside a table cell. */
  kind: 'text' | 'table' | 'none';
  /** Effective horizontal alignment (default left). */
  align: TextAlign;
  /** Effective vertical alignment (default middle); only meaningful for tables. */
  valign: TableValign;
  /** Why alignment is unavailable when `kind === 'none'`. */
  reason: string | null;
}

function inListItem($from: ResolvedPos): boolean {
  for (let depth = $from.depth - 1; depth >= 1; depth -= 1) {
    const name = $from.node(depth).type.name;
    if (name === 'list_item' || name === 'task_item') return true;
  }
  return false;
}

/** Current alignment context for toolbar / menu state and enablement. */
export function alignmentStateAt(state: EditorState): AlignmentState {
  const ctx = findTableContext(state);
  if (ctx) {
    return {
      kind: 'table',
      align: effectiveAlign(ctx.cell.attrs.align),
      valign: effectiveValign(ctx.cell.attrs.valign),
      reason: null,
    };
  }
  const { $from } = state.selection;
  const parent = $from.parent;
  if (parent.type.name === 'paragraph' || parent.type.name === 'heading') {
    if (inListItem($from)) {
      return {
        kind: 'none',
        align: 'left',
        valign: 'middle',
        reason: '列表中不支持段落对齐',
      };
    }
    return {
      kind: 'text',
      align: effectiveAlign(parent.attrs.align),
      valign: 'middle',
      reason: null,
    };
  }
  return { kind: 'none', align: 'left', valign: 'middle', reason: '当前内容不支持对齐' };
}

/** Disabled reason for the text-alignment commands, or `null` when available. */
export function alignUnavailableReason(state: EditorState): string | null {
  const info = alignmentStateAt(state);
  return info.kind === 'none' ? info.reason : null;
}

interface BlockTarget {
  pos: number;
  node: PMNode;
}

/** Whether a paragraph/heading sits inside a list item or a table cell. */
function hasBlockedAncestor(doc: PMNode, blockPos: number): boolean {
  const $pos = doc.resolve(blockPos + 1);
  for (let depth = $pos.depth - 1; depth >= 1; depth -= 1) {
    const name = $pos.node(depth).type.name;
    if (
      name === 'list_item' ||
      name === 'task_item' ||
      name === 'table_cell' ||
      name === 'table_header'
    ) {
      return true;
    }
  }
  return false;
}

/** Every body paragraph / heading touched by the selection. */
export function textAlignTargets(state: EditorState): BlockTarget[] {
  const { selection, doc } = state;
  const { $from, $to } = selection;
  if (selection.empty) {
    const name = $from.parent.type.name;
    if ((name === 'paragraph' || name === 'heading') && !inListItem($from)) {
      return [{ pos: $from.before($from.depth), node: $from.parent }];
    }
    return [];
  }
  const out: BlockTarget[] = [];
  const seen = new Set<number>();
  const push = (pos: number, node: PMNode): void => {
    if (seen.has(pos)) return;
    if (node.type.name !== 'paragraph' && node.type.name !== 'heading') return;
    if (hasBlockedAncestor(doc, pos)) return;
    seen.add(pos);
    out.push({ pos, node });
  };
  const startName = $from.parent.type.name;
  if ((startName === 'paragraph' || startName === 'heading') && !inListItem($from)) {
    push($from.before($from.depth), $from.parent);
  }
  doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
    const name = node.type.name;
    if (name === 'paragraph' || name === 'heading') {
      push(pos, node);
      return false;
    }
    return true;
  });
  out.sort((a, b) => a.pos - b.pos);
  return out;
}

/** Position before the current cell node of a table context. */
function cellPosOf(ctx: TableContext): number {
  let pos = ctx.tablePos + 1;
  for (let r = 0; r < ctx.rowIndex; r += 1) pos += ctx.table.child(r).nodeSize;
  pos += 1;
  for (let c = 0; c < ctx.colIndex; c += 1) pos += ctx.row.child(c).nodeSize;
  return pos;
}

/** Every cell touched by the selection inside the current table. */
function cellTargets(state: EditorState, ctx: TableContext): BlockTarget[] {
  const out: BlockTarget[] = [];
  const seen = new Set<number>();
  const push = (pos: number, node: PMNode): void => {
    if (seen.has(pos)) return;
    seen.add(pos);
    out.push({ pos, node });
  };
  push(cellPosOf(ctx), ctx.cell);
  const tableStart = ctx.tablePos;
  const tableEnd = ctx.tablePos + ctx.table.nodeSize;
  const from = Math.max(state.selection.from, tableStart);
  const to = Math.min(state.selection.to, tableEnd);
  if (to > from) {
    state.doc.nodesBetween(from, to, (node, pos) => {
      const name = node.type.name;
      if (name === 'table_cell' || name === 'table_header') {
        push(pos, node);
        return false;
      }
      if (name === 'table' || name === 'table_row') return true;
      return false;
    });
  }
  return out.sort((a, b) => a.pos - b.pos);
}

export interface CellAlignmentChange {
  align?: TextAlign;
  valign?: TableValign;
}

/**
 * Apply a horizontal and/or vertical alignment change to every selected cell
 * in the current table. Omitted axes are preserved.
 */
function applyCellAlignment(
  state: EditorState,
  dispatch: ((tr: Transaction) => void) | undefined,
  change: CellAlignmentChange,
  ctx?: TableContext | null,
): boolean {
  const context = ctx ?? findTableContext(state);
  if (!context) return false;
  const targets = cellTargets(state, context);
  if (targets.length === 0) return false;
  const nextAttrs = (cell: PMNode): Record<string, unknown> => {
    const attrs: Record<string, unknown> = { ...cell.attrs };
    if (change.align !== undefined) attrs.align = normalizeCellAlign(change.align);
    if (change.valign !== undefined) attrs.valign = normalizeValign(change.valign);
    return attrs;
  };
  const changed = targets.filter((target) => {
    const attrs = nextAttrs(target.node);
    return (
      attrs.align !== (target.node.attrs.align ?? null) ||
      attrs.valign !== (target.node.attrs.valign ?? null)
    );
  });
  if (dispatch && changed.length > 0) {
    const tr = state.tr;
    for (const target of changed) tr.setNodeMarkup(target.pos, undefined, nextAttrs(target.node));
    markStructuralMotion(tr, 'align');
    dispatch(tr);
  }
  return true;
}

/** Doc positions of the blocks/cells an alignment command would change. */
export function alignmentTargetPositions(state: EditorState): number[] {
  const ctx = findTableContext(state);
  if (ctx) return cellTargets(state, ctx).map((target) => target.pos);
  return textAlignTargets(state).map((target) => target.pos);
}

/**
 * Horizontal alignment command shared by shortcuts, toolbar, context menu and
 * slash menu: aligns body paragraphs/headings, or the current table cell(s)
 * horizontally (preserving vertical alignment) when inside a table.
 */
export function setTextAlignmentCommand(align: TextAlign): Command {
  return (state, dispatch) => {
    const ctx = findTableContext(state);
    if (ctx) return applyCellAlignment(state, dispatch, { align }, ctx);
    const targets = textAlignTargets(state);
    if (targets.length === 0) return false;
    const value = normalizeTextAlign(align);
    const changed = targets.filter((target) => (target.node.attrs.align ?? null) !== value);
    if (dispatch && changed.length > 0) {
      const tr = state.tr;
      for (const target of changed) {
        tr.setNodeMarkup(target.pos, undefined, { ...target.node.attrs, align: value });
      }
      markStructuralMotion(tr, 'align');
      dispatch(tr);
    }
    return true;
  };
}

/** Set both horizontal and vertical alignment on the selected table cell(s). */
export function setTableAlignmentCommand(align: TextAlign, valign: TableValign): Command {
  return (state, dispatch) => applyCellAlignment(state, dispatch, { align, valign });
}

/** Set only the vertical alignment on the selected table cell(s). */
export function setTableValignCommand(valign: TableValign): Command {
  return (state, dispatch) => applyCellAlignment(state, dispatch, { valign });
}

/** True when the schema's table cells carry a `valign` attribute. */
export function supportsCellValign(schema: Schema): boolean {
  const cell = schema.nodes.table_cell;
  return cell !== undefined && Object.prototype.hasOwnProperty.call(cell.spec.attrs ?? {}, 'valign');
}
