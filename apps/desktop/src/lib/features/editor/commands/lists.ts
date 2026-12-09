/**
 * List commands for the Z-Notes editor (N13).
 *
 * Bullet / ordered / task lists wrap the current block with `wrapInList` from
 * prosemirror-schema-list. Tab / Shift-Tab sink and lift the enclosing list
 * item; both list shapes are tried so nested task items work too.
 */
import { liftListItem, sinkListItem, wrapInList } from 'prosemirror-schema-list';
import type { Schema } from 'prosemirror-model';
import type { Command } from 'prosemirror-state';

export function toggleBulletList(schema: Schema): Command {
  return wrapInList(schema.nodes.bullet_list);
}

export function toggleOrderedList(schema: Schema): Command {
  return wrapInList(schema.nodes.ordered_list);
}

export function toggleTaskList(schema: Schema): Command {
  return wrapInList(schema.nodes.task_list);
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
