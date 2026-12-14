/**
 * Reading-column width preference.
 *
 * The editor's centred reading column is sized by the `--reading-width` CSS
 * variable. This module owns the pure clamping/parsing rules and the
 * localStorage serialisation; the shell only reads the values once at startup
 * and writes them back after a drag or a full-width toggle.
 *
 * Defaults are always a safe fallback: a missing, corrupt or non-numeric value
 * must never widen the column to an unusable size or break the first paint.
 */

export const READING_WIDTH_STORAGE_KEY = 'znotes.readingWidth';
export const READING_FULL_WIDTH_STORAGE_KEY = 'znotes.readingFullWidth';

/** Comfortable default that matches tokens.css (`--reading-width: 720px`). */
export const READING_WIDTH_DEFAULT = 720;
/** The narrowest column still worth calling a reading column. */
export const READING_WIDTH_MIN = 480;
/** The resize handles are hidden below this window width. */
export const READING_HANDLE_MIN_VIEWPORT = 900;

export interface ReadingPreferences {
  width: number;
  fullWidth: boolean;
}

/** The subset of `Storage` the helpers need, so tests can pass a fake. */
export interface ReadingStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Clamp a reading width to whole pixels.
 *
 * `available` is the editor column's client width, which is the upper bound.
 * When that is narrower than the minimum (very cramped layouts) the minimum
 * still wins as a preference; CSS `min(100%, …)` keeps the actual content
 * inside the column, and the handles are hidden at those window sizes.
 */
export function clampReadingWidth(width: number, available: number): number {
  const upper = Math.max(READING_WIDTH_MIN, Math.floor(available));
  // NaN has no direction, so it falls back to the comfortable default;
  // infinities do have one and clamp to the corresponding bound.
  if (Number.isNaN(width)) return Math.min(READING_WIDTH_DEFAULT, upper);
  return Math.min(upper, Math.max(READING_WIDTH_MIN, Math.round(width)));
}

/**
 * Parse a persisted width. Returns null for missing/corrupt values so the
 * caller can fall back to the default; a valid but too-small value is raised
 * to the minimum.
 */
export function parseReadingWidth(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.max(READING_WIDTH_MIN, Math.round(value));
}

/** Serialise a width as a plain integer string. */
export function serializeReadingWidth(width: number): string {
  return String(Math.round(width));
}

/** Parse the full-width flag; only the literal `true` enables it. */
export function parseReadingFullWidth(raw: string | null | undefined): boolean {
  return raw === 'true';
}

/** Serialise the full-width flag. */
export function serializeReadingFullWidth(fullWidth: boolean): string {
  return fullWidth ? 'true' : 'false';
}

/** Resolve a storage object, tolerating a missing/blocked localStorage. */
export function readingStorage(): ReadingStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Read both preferences, falling back to the defaults. */
export function readReadingPreferences(storage: ReadingStorage | null): ReadingPreferences {
  if (!storage) return { width: READING_WIDTH_DEFAULT, fullWidth: false };
  let width = READING_WIDTH_DEFAULT;
  let fullWidth = false;
  try {
    width = parseReadingWidth(storage.getItem(READING_WIDTH_STORAGE_KEY)) ?? READING_WIDTH_DEFAULT;
    fullWidth = parseReadingFullWidth(storage.getItem(READING_FULL_WIDTH_STORAGE_KEY));
  } catch {
    // Blocked storage: keep the defaults.
  }
  return { width, fullWidth };
}

/** Persist the width; storage failures are non-fatal. */
export function writeReadingWidth(storage: ReadingStorage | null, width: number): void {
  if (!storage) return;
  try {
    storage.setItem(READING_WIDTH_STORAGE_KEY, serializeReadingWidth(width));
  } catch {
    // The in-memory preference still applies.
  }
}

/** Persist the full-width flag; storage failures are non-fatal. */
export function writeReadingFullWidth(storage: ReadingStorage | null, fullWidth: boolean): void {
  if (!storage) return;
  try {
    storage.setItem(READING_FULL_WIDTH_STORAGE_KEY, serializeReadingFullWidth(fullWidth));
  } catch {
    // The in-memory preference still applies.
  }
}
