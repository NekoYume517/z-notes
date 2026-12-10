/**
 * Global shortcut recognition for the palette (N20).
 *
 * `Ctrl+Shift+P` opens the command list, `Ctrl+P` opens the quick switcher.
 * The Cmd key is accepted on macOS, Alt combinations and auto-repeat are
 * ignored, and the check is layout-independent (`code` first, then `key`).
 */

import type { PaletteMode } from './paletteLogic';

/** The subset of `KeyboardEvent` the matcher needs (keeps tests tiny). */
export interface ShortcutEvent {
  code?: string;
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
}

/** The mode this event should open, or null when it is not a palette shortcut. */
export function paletteShortcut(event: ShortcutEvent): PaletteMode | null {
  if (event.repeat || event.altKey) {
    return null;
  }
  if (!event.ctrlKey && !event.metaKey) {
    return null;
  }
  const isP = event.code === 'KeyP' || event.key?.toLocaleLowerCase() === 'p';
  if (!isP) {
    return null;
  }
  return event.shiftKey ? 'commands' : 'notes';
}

/** Accelerator label shown in the palette header. */
export function paletteShortcutLabel(mode: PaletteMode): string {
  return mode === 'commands' ? 'Ctrl+Shift+P' : 'Ctrl+P';
}