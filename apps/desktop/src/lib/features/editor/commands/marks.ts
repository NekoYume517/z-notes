/**
 * Inline mark commands for the Z-Notes editor (N13 toolbar + keymap).
 *
 * Each factory returns a ProseMirror `Command`. Bold/italic/strike/inline-code
 * reuse `toggleMark` from prosemirror-commands; the link commands are custom so
 * the toolbar can apply a known href and the Ctrl+K handler can remove an
 * existing link.
 */
import { toggleMark } from 'prosemirror-commands';
import type { Schema } from 'prosemirror-model';
import type { Command, EditorState } from 'prosemirror-state';

export function toggleBold(schema: Schema): Command {
  return toggleMark(schema.marks.strong);
}

export function toggleItalic(schema: Schema): Command {
  return toggleMark(schema.marks.em);
}

export function toggleStrike(schema: Schema): Command {
  return toggleMark(schema.marks.strike);
}

export function toggleInlineCode(schema: Schema): Command {
  return toggleMark(schema.marks.code);
}

/** Apply a `link` mark with the given href to the current (non-empty) selection. */
export function applyLink(schema: Schema, href: string, title: string | null = null): Command {
  return (state, dispatch) => {
    const { from, to, empty } = state.selection;
    if (empty) return false;
    const mark = schema.marks.link.create({ href, title });
    if (dispatch) dispatch(state.tr.addMark(from, to, mark));
    return true;
  };
}

/** Remove any `link` mark from the current selection. */
export function removeLink(schema: Schema): Command {
  return (state, dispatch) => {
    const { from, to, empty } = state.selection;
    if (empty) return false;
    if (dispatch) dispatch(state.tr.removeMark(from, to, schema.marks.link));
    return true;
  };
}

/** True when the cursor sits inside a `link` mark (used to toggle in the toolbar). */
export function isSelectionInLink(state: EditorState, schema: Schema): boolean {
  const { empty, $from } = state.selection;
  if (!empty) return false;
  return schema.marks.link.isInSet($from.marks()) != null;
}

/**
 * Keymap command for Ctrl/Cmd-K: unlink when the cursor is already in a link,
 * otherwise report "not handled" so the editor UI can prompt for a URL.
 */
export function toggleLink(schema: Schema): Command {
  return (state, dispatch, view) => {
    if (isSelectionInLink(state, schema)) {
      return removeLink(schema)(state, dispatch, view);
    }
    return false;
  };
}
