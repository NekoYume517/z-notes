/**
 * Remember the editor scroll position per note so reopening a long note
 * returns to where the reader left off (persisted in localStorage, so it also
 * survives an app restart).
 *
 * The restore loop lives in `WorkspaceEditorPane`; this module owns the pure
 * storage helpers and the step/clamp math so both are unit-testable.
 */

export const EDITOR_SCROLL_STORAGE_KEY = 'znotes.editorScrollPositions';
export const EDITOR_SCROLL_MAX_ENTRIES = 300;
/** ~1.2s at 60fps: how long to keep waiting for lazy content to reach the saved height. */
export const SCROLL_RESTORE_MAX_FRAMES = 75;

export type ScrollPositionMap = Record<string, number>;

/** Safe localStorage access (private mode / SSR / tests may throw). */
function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Read the whole saved map; malformed JSON or entries are dropped. */
export function readScrollPositions(storage: Storage | null = defaultStorage()): ScrollPositionMap {
  if (!storage) return {};
  let raw: string | null = null;
  try {
    raw = storage.getItem(EDITOR_SCROLL_STORAGE_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: ScrollPositionMap = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      out[key] = value;
    }
  }
  return out;
}

function writeScrollPositions(
  map: ScrollPositionMap,
  storage: Storage | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(EDITOR_SCROLL_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage full / unavailable: remembering scroll is best-effort.
  }
}

/** Saved scrollTop (px) for `noteId`, or 0 when none is remembered. */
export function readNoteScroll(
  noteId: number | string,
  storage: Storage | null = defaultStorage(),
): number {
  const value = readScrollPositions(storage)[String(noteId)];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Persist the scrollTop for `noteId`, keeping the map bounded to recent notes. */
export function saveNoteScroll(
  noteId: number | string,
  top: number,
  storage: Storage | null = defaultStorage(),
): void {
  if (!Number.isFinite(top) || top < 0) return;
  const map = readScrollPositions(storage);
  const key = String(noteId);
  // Re-insert so the most recently saved note is last (kept on eviction).
  delete map[key];
  map[key] = Math.round(top);
  const keys = Object.keys(map);
  if (keys.length > EDITOR_SCROLL_MAX_ENTRIES) {
    for (const old of keys.slice(0, keys.length - EDITOR_SCROLL_MAX_ENTRIES)) {
      delete map[old];
    }
  }
  writeScrollPositions(map, storage);
}

/** Forget the remembered scroll position of one note. */
export function clearNoteScroll(
  noteId: number | string,
  storage: Storage | null = defaultStorage(),
): void {
  const map = readScrollPositions(storage);
  const key = String(noteId);
  if (!(key in map)) return;
  delete map[key];
  writeScrollPositions(map, storage);
}

/** Clamp a saved scrollTop into the scroller's real range. */
export function clampScrollTop(saved: number, scrollHeight: number, clientHeight: number): number {
  if (!Number.isFinite(saved) || saved <= 0) return 0;
  const max = Math.max(0, scrollHeight - clientHeight);
  return Math.min(saved, max);
}

/**
 * One restore frame: the scrollTop to apply and whether the scroller is tall
 * enough to host the saved position (`done`), or still waiting for lazy
 * content to grow.
 */
export function restoreScrollStep(
  saved: number,
  scrollHeight: number,
  clientHeight: number,
): { top: number; done: boolean } {
  if (!Number.isFinite(saved) || saved <= 0) return { top: 0, done: true };
  const max = Math.max(0, scrollHeight - clientHeight);
  return { top: Math.min(saved, max), done: max >= saved - 1 };
}

/** Imperative hooks the shell uses to coordinate explicit jumps with restore. */
export interface EditorScrollControl {
  /** Abort an in-progress scroll restore (explicit jump / search / wiki link). */
  cancelRestore(): void;
  /** Write the current scrollTop to storage immediately (note switch / close). */
  flushSave(): void;
}
