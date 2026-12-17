/**
 * List commands for the Z-Notes editor (N13).
 *
 * Bullet / ordered / task list buttons are true toggles: when the selection is
 * already inside the same kind of list, the command lifts the selected list
 * items back to plain paragraphs (`liftListItem`); otherwise it wraps the
 * selected blocks with `wrapInList` from prosemirror-schema-list. Tab /
 * Shift-Tab sink and lift the enclosing list item; both list shapes are tried
 * so nested task items work too.
 */
import { liftListItem, sinkListItem, wrapInList } from 'prosemirror-schema-list';
import type { NodeType, Schema } from 'prosemirror-model';
import type { Command, EditorState } from 'prosemirror-state';
import { withMotionKind } from '../motionMeta';

/** Whether the selection starts or ends inside a node of `type`. */
function selectionInside(state: EditorState, type: NodeType): boolean {
  const { $from, $to } = state.selection;
  for (const $pos of [$from, $to]) {
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      if ($pos.node(depth).type === type) return true;
    }
  }
  return false;
}

/** Toggle a list kind: lift out of the same list, otherwise wrap. */
function toggleList(listType: NodeType, itemType: NodeType): Command {
  const command: Command = (state, dispatch, view) => {
    if (selectionInside(state, listType)) {
      return liftListItem(itemType)(state, dispatch, view);
    }
    return wrapInList(listType)(state, dispatch, view);
  };
  return withMotionKind(command, 'list');
}

export function toggleBulletList(schema: Schema): Command {
  return toggleList(schema.nodes.bullet_list, schema.nodes.list_item);
}

export function toggleOrderedList(schema: Schema): Command {
  return toggleList(schema.nodes.ordered_list, schema.nodes.list_item);
}

export function toggleTaskList(schema: Schema): Command {
  return toggleList(schema.nodes.task_list, schema.nodes.task_item);
}

/** Tab: indent the current list item one level (plain list first, then task). */
export function sinkList(schema: Schema): Command {
  return (state, dispatch, view) => {
    if (sinkListItem(schema.nodes.list_item)(state, dispatch, view)) return true;
    return sinkListItem(schema.nodes.task_item)(state, dispatch, view);
  };
}

/** Shift-Tab: outdent the current list item one level. */
export function liftList(schema: Schema): Command {
  return (state, dispatch, view) => {
    if (liftListItem(schema.nodes.list_item)(state, dispatch, view)) return true;
    return liftListItem(schema.nodes.task_item)(state, dispatch, view);
  };
}
