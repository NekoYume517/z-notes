/**
 * Task-item commands for the Z-Notes editor (N13).
 *
 * `toggleTaskChecked` flips the `checked` attribute on the nearest enclosing
 * `task_item`; it powers Ctrl+Enter and the node view's checkbox.
 */
import type { Schema } from 'prosemirror-model';
import type { Command } from 'prosemirror-state';

export function toggleTaskChecked(schema: Schema): Command {
  return (state, dispatch) => {
    const { $from } = state.selection;
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      const node = $from.node(depth);
      if (node.type === schema.nodes.task_item) {
        if (dispatch) {
          const pos = $from.before(depth);
          dispatch(
            state.tr.setNodeMarkup(pos, undefined, {
              ...node.attrs,
              checked: node.attrs.checked !== true,
            }),
          );
        }
        return true;
      }
    }
    return false;
  };
}
