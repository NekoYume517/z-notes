/**
 * Public surface of the palette feature (N20).
 *
 * Import this from the shell; the overlay component itself stays behind the
 * installer's dynamic import. Keep this barrel free of a static overlay import
 * so the panel never enters the first-screen bundle.
 */

export { installCommandPalette, PaletteController, PALETTE_HOST_CLASS } from './installPalette';
export type { InstallPaletteOptions } from './installPalette';
export type {
  CreatePaletteOverlay,
  PaletteOverlay,
  PaletteOverlayProps,
} from './overlay';
export {
  PALETTE_RESULT_LIMIT,
  clampIndex,
  commandItems,
  highlightSegments,
  noteItems,
  noteSubtitle,
  stepIndex,
} from './paletteLogic';
export type { HighlightSegment, PaletteItem, PaletteMode } from './paletteLogic';
export { NOTE_RECENTS_KEY, NOTE_RECENTS_LIMIT, RecentNotes } from './recents';
export type { RecentStorage } from './recents';
export { PALETTE_NOTE_MAX, PALETTE_NOTE_PAGE_SIZE, createNoteSource, loadAllNotes, noteTitle } from './noteSource';
export type { PaletteNote, PaletteNoteSource } from './noteSource';
export { paletteShortcut, paletteShortcutLabel } from './shortcuts';