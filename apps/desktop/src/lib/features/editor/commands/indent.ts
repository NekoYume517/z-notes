/**
 * List indentation commands for the rich editor.
 *
 * Markdown only has native indentation for list (and blockquote) structure, so
 * "increase / decrease indent" works on bullet, ordered and task list items and
 * never writes leading spaces in front of ordinary paragraphs. Both commands
 * reuse `prosemirror-schema-list`'s sink / lift transforms.
 *
 * Multi-item selections that start at the first item would be rejected by
 * `sinkListItem` as a whole (the first item has no previous sibling to nest
 * under). We keep that first item in place and sink the remaining selected
 * items under it instead, matching how mainstream Markdown editors treat a
 * partial selection.
 */
import type { NodeType, Schema } from 'prosemirror-model';
import type { Command, EditorState, Transaction } from 'prosemirror-state';
import { TextSelection } from 'prosemirror-state';
import { liftListItem, sinkListItem } from 'prosemirror-schema-list';
import { withMotionKind } from '../motionMeta';

function itemTypes(schema: Schema): NodeType[] {
  return [schema.nodes.list_item, schema.nodes.task_item];
}

/** Range covering the selected items of one list kind, or null outside lists. */
function itemRange(state: EditorState, itemType: NodeType) {
  const { $from, $to } = state.selection;
  return $from.blockRange(
    $to,
    (node) => node.childCount > 0 && node.firstChild?.type === itemType,
  );
}

/** Whether the selection/endpoints sit inside a bullet, ordered or task list. */
export function selectionInsideList(state: EditorState, schema: Schema): boolean {
  return itemTypes(schema).some((type) => itemRange(state, type) !== null);
}

/**
 * Sink the selected list items one level. `sinkListItem` handles every case
 * where the first selected item has a previous sibling; when the range starts
 * at the first item we narrow the selection to the following items and sink
 * those instead.
 */
function sinkItem(itemType: NodeType): Command {
  return (state, dispatch, view) => {
    if (sinkListItem(itemType)(state, dispatch, view)) return true;
    const range = itemRange(state, itemType);
    if (!range || range.startIndex !== 0 || range.endIndex <= 1) return false;

    const secondItemStart = range.start + range.parent.child(0).nodeSize;
    // list_item / task_item both start with a paragraph: content inside the
    // item starts one position in, inline text inside the paragraph one more.
    const from = secondItemStart + 2;
    const to = state.selection.to;
    if (from > to) return false;

    const selection = TextSelection.create(state.doc, from, to);
    const narrowed = state.apply(state.tr.setSelection(selection));
    if (!dispatch) return sinkListItem(itemType)(narrowed);

    let inner: Transaction | undefined;
    const ok = sinkListItem(
      itemType,
    )(
      narrowed,
      (tr) => {
        inner = tr;
      },
      view,
    );
    if (!ok || !inner) return false;

    const tr = state.tr;
    for (const step of inner.steps) tr.step(step);
    tr.setSelection(
      TextSelection.between(
        tr.doc.resolve(inner.selection.from),
        tr.doc.resolve(inner.selection.to),
      ),
    );
    dispatch(tr.scrollIntoView());
    return true;
  };
}

/** Increase list nesting by one level (only available inside lists). */
export function indentBlock(schema: Schema): Command {
  const [listItem, taskItem] = itemTypes(schema);
  const command: Command = (state, dispatch, view) => {
    if (sinkItem(listItem)(state, dispatch, view)) return true;
    return sinkItem(taskItem)(state, dispatch, view);
  };
  return withMotionKind(command, 'indent');
}

/** Decrease list nesting by one level (only available inside lists). */
export function outdentBlock(schema: Schema): Command {
  const [listItem, taskItem] = itemTypes(schema);
  const command: Command = (state, dispatch, view) => {
    if (liftListItem(listItem)(state, dispatch, view)) return true;
    return liftListItem(taskItem)(state, dispatch, view);
  };
  return withMotionKind(command, 'indent');
}

/** Why indent is unavailable right now, or null when it can run. */
export function indentUnavailableReason(state: EditorState, schema: Schema): string | null {
  if (indentBlock(schema)(state)) return null;
  return selectionInsideList(state, schema) ? '第一项无法缩进' : '仅在列表中可用';
}

/** Why outdent is unavailable right now, or null when it can run. */
export function outdentUnavailableReason(state: EditorState, schema: Schema): string | null {
  if (outdentBlock(schema)(state)) return null;
  return selectionInsideList(state, schema) ? '当前无法减少缩进' : '仅在列表中可用';
}
