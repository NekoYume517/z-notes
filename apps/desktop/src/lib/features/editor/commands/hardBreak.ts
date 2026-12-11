/**
 * Shift+Enter soft line break (N95).
 *
 * The schema models newlines inside a block as an inline `hard_break` node
 * (the Markdown serializer writes them back as the source's line breaks).
 * `insertHardBreak` inserts one at the selection when the enclosing textblock
 * actually allows it, so Shift+Enter is a soft break in a paragraph or heading
 * but stays inert in a code block (which handles Enter itself via
 * `newlineInCode`).
 */
import type { Schema } from 'prosemirror-model';
import type { Command } from 'prosemirror-state';

export function insertHardBreak(schema: Schema): Command {
  return (state, dispatch) => {
    const breakType = schema.nodes.hard_break;
    if (!breakType) return false;
    const { selection } = state;
    if (!selection.empty) {
      // A soft break never replaces a selection; that would silently drop text.
      return false;
    }
    const { $from } = selection;
    const parent = $from.parent;
    if (!parent.isTextblock) return false;
    // Only where the schema permits an inline hard_break (not a code block).
    if (!parent.type.contentMatch.matchType(breakType)) return false;
    if (dispatch) {
      dispatch(state.tr.replaceSelectionWith(breakType.create()).scrollIntoView());
    }
    return true;
  };
}
