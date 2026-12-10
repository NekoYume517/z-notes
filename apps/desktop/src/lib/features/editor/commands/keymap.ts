/**
 * Keyboard shortcut map for the Z-Notes editor (N13).
 *
 * `buildKeymap` returns a `Record<string, Command>` ready to hand to
 * prosemirror-keymap. Modifier strings use ProseMirror's `Mod-` prefix, which
 * resolves to Ctrl on Windows/Linux and Cmd on macOS.
 *
 * Shortcuts:
 *   Mod-b / Mod-i / Mod-u        bold / italic / strike
 *   Mod-k                        toggle link (unlink inside one, else ask
 *                                the host to open its insert-link dialog)
 *   Mod-Shift-1 … Mod-Shift-6    heading level 1 … 6
 *   Mod-Shift-7 / 8 / 9          ordered / bullet / task list
 *   Tab / Shift-Tab              sink / lift list item
 *   Mod-Enter                    toggle the enclosing task item's checkbox
 *   Mod-z / Mod-Shift-z          undo / redo
 */
import { undo, redo } from 'prosemirror-history';
import { splitListItem } from 'prosemirror-schema-list';
import type { Schema } from 'prosemirror-model';
import type { Command } from 'prosemirror-state';

import { setHeading, toggleBlockquote, toggleCodeBlock } from './block';
import { toggleBulletList, toggleOrderedList, toggleTaskList, sinkList, liftList } from './lists';
import { toggleBold, toggleItalic, toggleStrike, toggleLink } from './marks';
import { toggleTaskChecked } from './task';

/** Try each command in order; the first that returns true wins. */
function first(cmds: Command[]): Command {
  return (state, dispatch, view) => {
    for (const cmd of cmds) {
      if (cmd(state, dispatch, view)) return true;
    }
    return false;
  };
}

/**
 * Every shortcut the editor guarantees. Kept exported so tests can pin the
 * contract without duplicating the string literals.
 */
export const REQUIRED_KEYMAP_KEYS = [
  'Mod-b',
  'Mod-i',
  'Mod-u',
  'Mod-k',
  'Mod-Shift-1',
  'Mod-Shift-2',
  'Mod-Shift-3',
  'Mod-Shift-4',
  'Mod-Shift-5',
  'Mod-Shift-6',
  'Mod-Shift-7',
  'Mod-Shift-8',
  'Mod-Shift-9',
  'Tab',
  'Shift-Tab',
  'Mod-Enter',
] as const;

/** Host hooks the keymap needs; omitted in pure command tests. */
export interface KeymapHandlers {
  /** Ctrl/Cmd-K outside a link: open the editor's insert-link prompt. */
  onInsertLink?: () => void;
}

export function buildKeymap(
  schema: Schema,
  handlers: KeymapHandlers = {},
): Record<string, Command> {
  return {
    'Mod-b': toggleBold(schema),
    'Mod-i': toggleItalic(schema),
    // Ctrl+U is offered as the strikethrough accelerator (the schema models
    // `strike`, not underline).
    'Mod-u': toggleStrike(schema),
    'Mod-k': toggleLink(schema, handlers.onInsertLink),
    'Mod-Shift-1': setHeading(schema, 1),
    'Mod-Shift-2': setHeading(schema, 2),
    'Mod-Shift-3': setHeading(schema, 3),
    'Mod-Shift-4': setHeading(schema, 4),
    'Mod-Shift-5': setHeading(schema, 5),
    'Mod-Shift-6': setHeading(schema, 6),
    'Mod-Shift-7': toggleOrderedList(schema),
    'Mod-Shift-8': toggleBulletList(schema),
    'Mod-Shift-9': toggleTaskList(schema),
    'Mod-Shift-b': toggleBlockquote(schema),
    'Mod-Shift-c': toggleCodeBlock(schema),
    Tab: sinkList(schema),
    'Shift-Tab': liftList(schema),
    'Mod-Enter': toggleTaskChecked(schema),
    'Mod-z': undo,
    'Mod-Shift-z': redo,
    'Mod-y': redo,
    Enter: first([
      splitListItem(schema.nodes.list_item),
      splitListItem(schema.nodes.task_item),
    ]),
  };
}
