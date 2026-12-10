/**
 * Editor <-> whiteboard view switching (node N35).
 *
 * The note body is one document with two presentations:
 *
 * * `editor` — the block/Markdown editor (the source of truth);
 * * `whiteboard` — the canvas that lays the same blocks out spatially.
 *
 * Switching never converts anything: both presentations read the same block set,
 * and only the canvas writes *layout* (coordinates/edges), never content. This
 * module keeps that rule in one place so the host shell only has to hold one
 * value and pass it down.
 */

/** Which presentation of the current note is showing. */
export type ViewMode = 'editor' | 'whiteboard';

/** The mode a newly opened note starts in. */
export const DEFAULT_VIEW_MODE: ViewMode = 'editor';

/** Local-storage key the host may use to remember the last mode. */
export const VIEW_MODE_STORAGE_KEY = 'znotes.view-mode';

/** Parse a stored mode, falling back to the default for anything unknown. */
export function parseViewMode(raw: string | null | undefined): ViewMode {
  return raw === 'whiteboard' ? 'whiteboard' : DEFAULT_VIEW_MODE;
}

/** The other mode. */
export function toggleViewMode(mode: ViewMode): ViewMode {
  return mode === 'editor' ? 'whiteboard' : 'editor';
}

/**
 * Whether a note can be shown on the whiteboard.
 *
 * Every note can: blocks are what a note is made of, and a note with no blocks
 * simply shows an empty canvas. The helper exists so the host has one explicit
 * place to change that policy (e.g. if a future note type must stay textual).
 */
export function canShowWhiteboard(blockCount: number): boolean {
  return blockCount >= 0;
}
