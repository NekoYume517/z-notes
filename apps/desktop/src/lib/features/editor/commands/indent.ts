/**
 * Indent / outdent commands for the rich editor.
 *
 * Two contexts, one pair of commands:
 *  - inside a list item (bullet / ordered / task), indentation changes the
 *    list level via `sinkListItem` / `liftListItem` (the existing Tab /
 *    Shift-Tab behaviour);
 *  - otherwise top-level paragraphs and headings carry an `indent` attribute
 *    (0..MAX_BLOCK_INDENT), persisted as two leading spaces per level in
 *    Markdown.
 */
import type { Node as PMNode, Schema } from 'prosemirror-model';
import type { Command, EditorState } from 'prosemirror-state';
import { liftList, sinkList } from './lists';

/** Maximum paragraph/heading indent level (two spaces per level in source). */
export const MAX_BLOCK_INDENT = 6;

function selectionInsideList(state: EditorState, schema: Schema): boolean {
  for (const $pos of [state.selection.$from, state.selection.$to]) {
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      const type = $pos.node(depth).type;
      if (type === schema.nodes.list_item || type === schema.nodes.task_item) return true;
    }
  }
  return false;
}

interface BlockRef {
  pos: number;
  node: PMNode;
}

/** Top-level paragraphs/headings touched by the current selection. */
function selectedIndentableBlocks(state: EditorState, schema: Schema): BlockRef[] {
  const { from, to } = state.selection;
  const out: BlockRef[] = [];
  state.doc.forEach((node, offset) => {
    if (node.type !== schema.nodes.paragraph && node.type !== schema.nodes.heading) return;
    const start = offset;
    const end = offset + node.nodeSize;
    const hit = from === to ? start <= from && from < end : start < to && end > from;
    if (hit) out.push({ pos: start, node });
  });
  return out;
}

function adjustIndent(schema: Schema, delta: 1 | -1): Command {
  return (state, dispatch, view) => {
    if (selectionInsideList(state, schema)) {
      return delta > 0
        ? sinkList(schema)(state, dispatch, view)
        : liftList(schema)(state, dispatch, view);
    }
    const blocks = selectedIndentableBlocks(state, schema).map(({ pos, node }) => ({
      pos,
      node,
      indent: Number(node.attrs.indent ?? 0) || 0,
    }));
    const changeable = blocks.filter(({ indent }) => {
      const next = indent + delta;
      return next >= 0 && next <= MAX_BLOCK_INDENT;
    });
    if (changeable.length === 0) return false;
    if (dispatch) {
      const tr = state.tr;
      for (const { pos, node, indent } of changeable) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, indent: indent + delta });
      }
      dispatch(tr);
    }
    return true;
  };
}

/** Increase indentation by one level (paragraph/heading attr or list nesting). */
export function indentBlock(schema: Schema): Command {
  return adjustIndent(schema, 1);
}

/** Decrease indentation by one level (paragraph/heading attr or list nesting). */
export function outdentBlock(schema: Schema): Command {
  return adjustIndent(schema, -1);
}
