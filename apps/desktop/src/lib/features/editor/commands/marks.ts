/**
 * Inline mark commands for the Z-Notes editor (N13 toolbar + keymap).
 *
 * Each factory returns a ProseMirror `Command`. Bold/italic/strike/inline-code
 * reuse `toggleMark` from prosemirror-commands; the link commands are custom so
 * Ctrl+K can remove an existing link and ask the host to open its insert-link
 * dialog when the cursor is outside one.
 */
import { toggleMark } from 'prosemirror-commands';
import type { Mark, ResolvedPos, Schema } from 'prosemirror-model';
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

/**
 * Extent of the contiguous run of text carrying `mark` around a collapsed
 * cursor, or `null` when the cursor is not inside such a run.
 *
 * Ctrl+K inside a link has an empty selection, and `removeMark` on an empty
 * range does nothing — so the command has to expand to the whole linked run.
 * Adjacent children are merged only when they carry the *same* mark (a
 * different href is a separate link and must stay intact).
 */
function linkRunAround($pos: ResolvedPos, mark: Mark): { from: number; to: number } | null {
  const parent = $pos.parent;
  if (!parent.isTextblock) return null;

  const carries = (index: number): boolean => {
    const child = parent.child(index);
    return child.isText && child.marks.some((item) => item.eq(mark));
  };

  // At a child boundary `$pos.index` points after the cursor; prefer the text
  // before it when it belongs to the same link, so a cursor at the end of a
  // link still unlinks that link rather than the next, different one.
  let index = $pos.index();
  if ($pos.textOffset === 0 && index > 0 && carries(index - 1)) index -= 1;
  if (!carries(index)) return null;

  let start = index;
  let end = index;
  while (start > 0 && carries(start - 1)) start -= 1;
  while (end < parent.childCount - 1 && carries(end + 1)) end += 1;

  let from = $pos.start();
  for (let i = 0; i < start; i += 1) from += parent.child(i).nodeSize;
  let to = from;
  for (let i = start; i <= end; i += 1) to += parent.child(i).nodeSize;

  return { from, to };
}

/**
 * Remove the `link` mark from the selection, or — for a collapsed cursor — from
 * the linked run around it (Ctrl+K inside a link).
 */
export function removeLink(schema: Schema): Command {
  return (state, dispatch) => {
    const type = schema.marks.link;
    const { from, to, empty } = state.selection;

    if (!empty) {
      if (dispatch) dispatch(state.tr.removeMark(from, to, type));
      return true;
    }

    const mark = type.isInSet(state.selection.$from.marks());
    if (!mark) return false;
    const run = linkRunAround(state.selection.$from, mark);
    if (!run) return false;
    if (dispatch) dispatch(state.tr.removeMark(run.from, run.to, type));
    return true;
  };
}

/** True when the cursor sits inside a `link` mark (used to toggle in the toolbar). */
export function isSelectionInLink(state: EditorState, schema: Schema): boolean {
  const { empty, $from } = state.selection;
  if (!empty) return false;
  return schema.marks.link.isInSet($from.marks()) != null;
}

export interface LinkAtSelection {
  from: number;
  to: number;
  href: string;
  title: string | null;
  text: string;
}

/**
 * The link under the caret or selection: a collapsed caret expands to the
 * whole linked run; a non-empty selection is returned when it carries a link
 * mark throughout. `null` outside links.
 */
export function linkAtSelection(state: EditorState, schema: Schema): LinkAtSelection | null {
  const type = schema.marks.link;
  const { from, to, empty, $from } = state.selection;
  if (empty) {
    const mark = type.isInSet($from.marks());
    if (!mark) return null;
    const run = linkRunAround($from, mark);
    if (!run) return null;
    return {
      from: run.from,
      to: run.to,
      href: String(mark.attrs.href ?? ''),
      title: mark.attrs.title == null ? null : String(mark.attrs.title),
      text: state.doc.textBetween(run.from, run.to, ' '),
    };
  }
  if (!state.doc.rangeHasMark(from, to, type)) return null;
  let mark: Mark | null = null;
  state.doc.nodesBetween(from, to, (node) => {
    if (mark) return false;
    if (node.isText) mark = type.isInSet(node.marks) ?? null;
    return !mark;
  });
  if (!mark) {
    mark = type.isInSet($from.marks()) ?? null;
  }
  if (!mark) return null;
  return {
    from,
    to,
    href: String(mark.attrs.href ?? ''),
    title: mark.attrs.title == null ? null : String(mark.attrs.title),
    text: state.doc.textBetween(from, to, ' '),
  };
}

/**
 * Keymap command for Ctrl/Cmd-K: unlink when the cursor is already in a link;
 * otherwise hand control to `onInsert`, which opens the insert-link dialog.
 *
 * `onInsert` only fires on a real dispatch — a can-apply check (no dispatch)
 * must not open a dialog. Without the callback the command reports "not
 * handled", preserving the old contract for callers that only want toggling.
 */
export function toggleLink(schema: Schema, onInsert?: () => void): Command {
  return (state, dispatch, view) => {
    if (isSelectionInLink(state, schema)) {
      return removeLink(schema)(state, dispatch, view);
    }
    if (dispatch && onInsert) {
      onInsert();
      // Handled: the keymap must not let Ctrl+K fall through to the browser.
      return true;
    }
    return false;
  };
}
