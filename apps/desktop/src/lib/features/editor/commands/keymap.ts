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
 *   Mod-[ / Mod-]                outdent / indent list item
 *   Mod-Enter                    toggle the enclosing task item's checkbox
 *   Shift-Enter                  insert a soft line break (hard_break)
 *   Mod-z / Mod-Shift-z          undo / redo
 *
 * The remaining Enter behaviour (paragraph / heading / quote / code-block
 * newlines, empty list-item exit, block splitting) comes from
 * `prosemirror-commands`' `baseKeymap`, installed as a second keymap plugin
 * *after* this one (see `Editor.svelte`). This map owns the list-item Enter so
 * it wins inside a list; the base map handles everything else. Keeping the two
 * apart means the editor never loses the browser-level Backspace/Delete/Mod-a
 * behaviours either (N95).
 */
import { undo, redo } from 'prosemirror-history';
import { splitListItem } from 'prosemirror-schema-list';
import type { Schema } from 'prosemirror-model';
import type { Command } from 'prosemirror-state';

import { setHeading, setParagraph, toggleBlockquote, toggleCodeBlock } from './block';
import { toggleBulletList, toggleOrderedList, toggleTaskList } from './lists';
import { indentBlock, outdentBlock } from './indent';
import { toggleBold, toggleItalic, toggleStrike, toggleInlineCode, toggleLink } from './marks';
import { insertHardBreak } from './hardBreak';
import { toggleTaskChecked } from './task';
import { setTableValignCommand, setTextAlignmentCommand } from './align';
import { goToNextCell, goToPrevCell } from './table';
import { moveBlockDown, moveBlockUp } from '../blockOps';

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
  'Mod-e',
  'Mod-f',
  'Mod-h',
  'Mod-Shift-1',
  'Mod-Shift-2',
  'Mod-Shift-3',
  'Mod-Shift-4',
  'Mod-Shift-5',
  'Mod-Shift-6',
  'Mod-Shift-7',
  'Mod-Shift-8',
  'Mod-Shift-9',
  'Mod-Alt-0',
  'Mod-Alt-1',
  'Mod-Alt-2',
  'Mod-Alt-3',
  'Mod-Alt-4',
  'Mod-Alt-5',
  'Mod-Alt-6',
  'Tab',
  'Shift-Tab',
  'Alt-ArrowUp',
  'Alt-ArrowDown',
  'Mod-[',
  'Mod-]',
  'Mod-Enter',
  'Mod-Shift-L',
  'Mod-Shift-E',
  'Mod-Shift-R',
  'Mod-Alt-Shift-T',
  'Mod-Alt-Shift-M',
  'Mod-Alt-Shift-B',
] as const;

/** Host hooks the keymap needs; omitted in pure command tests. */
export interface KeymapHandlers {
  /** Ctrl/Cmd-K outside a link: open the editor's insert-link prompt. */
  onInsertLink?: () => void;
  /** Ctrl/Cmd-F: open the in-editor find bar. */
  onFind?: () => void;
  /** Ctrl/Cmd-H: open the in-editor find/replace bar. */
  onReplace?: () => void;
}

/** A key that delegates to a host callback and prevents the browser default. */
function hostKey(open?: () => void): Command {
  return (_state, dispatch) => {
    if (!dispatch || !open) return false;
    open();
    return true;
  };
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
    // Ctrl/Cmd-E toggles inline code (standard editors' shortcut).
    'Mod-e': toggleInlineCode(schema),
    'Mod-k': toggleLink(schema, handlers.onInsertLink),
    // Document find / replace (prevent the browser's own find bar).
    'Mod-f': hostKey(handlers.onFind),
    'Mod-h': hostKey(handlers.onReplace),
    'Mod-Shift-1': setHeading(schema, 1),
    'Mod-Shift-2': setHeading(schema, 2),
    'Mod-Shift-3': setHeading(schema, 3),
    'Mod-Shift-4': setHeading(schema, 4),
    'Mod-Shift-5': setHeading(schema, 5),
    'Mod-Shift-6': setHeading(schema, 6),
    // Ctrl/Cmd+Alt+0..6: paragraph / heading level (Word-style shortcut).
    'Mod-Alt-0': setParagraph(schema),
    'Mod-Alt-1': setHeading(schema, 1),
    'Mod-Alt-2': setHeading(schema, 2),
    'Mod-Alt-3': setHeading(schema, 3),
    'Mod-Alt-4': setHeading(schema, 4),
    'Mod-Alt-5': setHeading(schema, 5),
    'Mod-Alt-6': setHeading(schema, 6),
    'Mod-Shift-7': toggleOrderedList(schema),
    'Mod-Shift-8': toggleBulletList(schema),
    'Mod-Shift-9': toggleTaskList(schema),
    'Mod-Shift-b': toggleBlockquote(schema),
    'Mod-Shift-c': toggleCodeBlock(schema),
    // Tab indents list items first; inside a table it walks the cells instead.
    Tab: first([indentBlock(schema), goToNextCell(schema)]),
    'Shift-Tab': first([outdentBlock(schema), goToPrevCell(schema)]),
    'Alt-ArrowUp': moveBlockUp(),
    'Alt-ArrowDown': moveBlockDown(),
    // Ctrl+[ is the left/outdent shortcut, Ctrl+] the right/indent shortcut.
    // Both act on list items only; outside a list they decline so the browser
    // keeps its usual focus / Tab behaviour.
    'Mod-[': outdentBlock(schema),
    'Mod-]': indentBlock(schema),
    'Mod-Enter': toggleTaskChecked(schema),
    'Shift-Enter': insertHardBreak(schema),
    // Alignment: left / center / right for body text (inside a table cell the
    // same keys set the cell's horizontal alignment and keep its vertical one).
    // Letter names are uppercase because Shift is held: prosemirror-keymap
    // matches the shifted character (event.key) when the Shift prefix is used.
    'Mod-Shift-L': setTextAlignmentCommand('left'),
    'Mod-Shift-E': setTextAlignmentCommand('center'),
    'Mod-Shift-R': setTextAlignmentCommand('right'),
    // Table cell vertical alignment: Top / Middle / Bottom (table cells only).
    // Mod-Alt-Shift-t would never match in a browser: the event key is the
    // uppercase 'T' and the Windows Ctrl+Alt AltGr guard disables fallback.
    'Mod-Alt-Shift-T': setTableValignCommand('top'),
    'Mod-Alt-Shift-M': setTableValignCommand('middle'),
    'Mod-Alt-Shift-B': setTableValignCommand('bottom'),
    'Mod-z': undo,
    'Mod-Shift-z': redo,
    'Mod-y': redo,
    // The list-item Enter runs before the base keymap's general Enter; when the
    // caret is not in a list item it declines and the base map splits the block.
    Enter: first([
      splitListItem(schema.nodes.list_item),
      splitListItem(schema.nodes.task_item),
    ]),
  };
}
