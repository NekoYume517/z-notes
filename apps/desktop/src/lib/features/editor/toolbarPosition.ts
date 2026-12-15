/**
 * Floating format-toolbar position helpers.
 *
 * The toolbar is docked at the top of the editor column by default. Once the
 * user drags its left handle it becomes a fixed, free-floating bar; the last
 * position is remembered in localStorage so switching notes keeps it where it
 * was dropped. Double-clicking the handle (or deleting the stored value)
 * returns it to the docked default.
 *
 * Everything here is pure/injectable so clamping and persistence are unit
 * tested without a browser layout engine.
 */

/** Viewport-space top-left corner of the floating toolbar. */
export interface ToolbarPosition {
  left: number;
  top: number;
}

/** Viewport-space rectangle of the editor column the toolbar stays inside. */
export interface ToolbarBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Rendered toolbar size, used to keep its trailing edge inside the bounds. */
export interface ToolbarSize {
  width: number;
  height: number;
}

/** localStorage key for the free-floating position (absent = docked top). */
export const TOOLBAR_POSITION_STORAGE_KEY = 'znotes.formatToolbar.position';

/** localStorage key for a user-chosen toolbar width (absent = auto width). */
export const TOOLBAR_WIDTH_STORAGE_KEY = 'znotes.formatToolbar.width';

/** localStorage key for the toolbar orientation (absent = horizontal). */
export const TOOLBAR_ORIENTATION_STORAGE_KEY = 'znotes.formatToolbar.orientation';

/** localStorage key for a user-chosen vertical height (absent = auto). */
export const TOOLBAR_HEIGHT_STORAGE_KEY = 'znotes.formatToolbar.height';

/** Horizontal bar by default; dragging the right edge downward flips it to a
 * vertical icon bar (dragging upward or double-clicking returns horizontal). */
export type ToolbarOrientation = 'horizontal' | 'vertical';

/** Minimum gap between the floating bar and the editor column edges. */
export const TOOLBAR_EDGE_MARGIN = 8;

/** Smallest toolbar width the right-edge resize handle allows. */
export const TOOLBAR_MIN_WIDTH = 220;

/** Largest toolbar width when no editor bounds are available (fallback). */
export const TOOLBAR_MAX_WIDTH = 960;

/** Smallest vertical toolbar height the bottom-edge resize strip allows. */
export const TOOLBAR_MIN_HEIGHT = 220;

/** Largest vertical toolbar height when no editor bounds are available. */
export const TOOLBAR_MAX_HEIGHT = 960;

/** The storage subset the helpers need (window.localStorage or a fake). */
export interface ToolbarPositionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Clamp a floating position so the whole toolbar stays inside `bounds` with
 * at least `margin` px on every side. A toolbar larger than the bounds pins
 * to the top-left edge instead of producing inverted ranges.
 */
export function clampToolbarPosition(
  point: ToolbarPosition,
  bounds: ToolbarBounds,
  size: ToolbarSize,
  margin = TOOLBAR_EDGE_MARGIN,
): ToolbarPosition {
  const minLeft = bounds.left + margin;
  const minTop = bounds.top + margin;
  const maxLeft = Math.max(minLeft, bounds.right - margin - size.width);
  const maxTop = Math.max(minTop, bounds.bottom - margin - size.height);
  return {
    left: Math.round(Math.min(Math.max(point.left, minLeft), maxLeft)),
    top: Math.round(Math.min(Math.max(point.top, minTop), maxTop)),
  };
}

/**
 * Clamp a resize-handle width to `[TOOLBAR_MIN_WIDTH, maxWidth]`. When the
 * editor bounds are tighter than the minimum, the minimum still wins so the
 * toolbar never collapses to an unusable sliver.
 */
export function clampToolbarWidth(width: number, maxWidth = TOOLBAR_MAX_WIDTH): number {
  const ceiling = Math.max(TOOLBAR_MIN_WIDTH, Math.floor(maxWidth));
  if (!Number.isFinite(width)) return TOOLBAR_MIN_WIDTH;
  return Math.round(Math.min(Math.max(width, TOOLBAR_MIN_WIDTH), ceiling));
}

/** Parse a persisted orientation; anything unknown means horizontal. */
export function parseToolbarOrientation(raw: string | null | undefined): ToolbarOrientation {
  return raw === 'vertical' ? 'vertical' : 'horizontal';
}

/** Read the remembered orientation; storage errors degrade to horizontal. */
export function readToolbarOrientation(
  storage: ToolbarPositionStorage | null | undefined,
): ToolbarOrientation {
  if (!storage) return 'horizontal';
  try {
    return parseToolbarOrientation(storage.getItem(TOOLBAR_ORIENTATION_STORAGE_KEY));
  } catch {
    return 'horizontal';
  }
}

/** Persist the chosen orientation. */
export function writeToolbarOrientation(
  storage: ToolbarPositionStorage | null | undefined,
  orientation: ToolbarOrientation,
): void {
  if (!storage) return;
  try {
    storage.setItem(TOOLBAR_ORIENTATION_STORAGE_KEY, orientation);
  } catch {
    // Private mode / full quota: the flip still works for this session.
  }
}

/**
 * Clamp a vertical resize-handle height to `[TOOLBAR_MIN_HEIGHT, maxHeight]`.
 */
export function clampToolbarHeight(height: number, maxHeight = TOOLBAR_MAX_HEIGHT): number {
  const ceiling = Math.max(TOOLBAR_MIN_HEIGHT, Math.floor(maxHeight));
  if (!Number.isFinite(height)) return TOOLBAR_MIN_HEIGHT;
  return Math.round(Math.min(Math.max(height, TOOLBAR_MIN_HEIGHT), ceiling));
}

/** Parse a persisted height, returning `null` for anything invalid. */
export function parseToolbarHeight(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

/** Read the remembered vertical height; storage errors degrade to auto. */
export function readToolbarHeight(
  storage: ToolbarPositionStorage | null | undefined,
): number | null {
  if (!storage) return null;
  try {
    return parseToolbarHeight(storage.getItem(TOOLBAR_HEIGHT_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Persist a height in px, or remove it when `height` is null (= auto). */
export function writeToolbarHeight(
  storage: ToolbarPositionStorage | null | undefined,
  height: number | null,
): void {
  if (!storage) return;
  try {
    if (height === null) {
      storage.removeItem(TOOLBAR_HEIGHT_STORAGE_KEY);
    } else {
      storage.setItem(TOOLBAR_HEIGHT_STORAGE_KEY, String(Math.round(height)));
    }
  } catch {
    // Private mode / full quota: the resize still works for this session.
  }
}

/** Parse a persisted width, returning `null` for anything invalid. */
export function parseToolbarWidth(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

/** Read the remembered width; storage errors degrade to auto width. */
export function readToolbarWidth(
  storage: ToolbarPositionStorage | null | undefined,
): number | null {
  if (!storage) return null;
  try {
    return parseToolbarWidth(storage.getItem(TOOLBAR_WIDTH_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Persist a width in px, or remove it when `width` is null (= auto width). */
export function writeToolbarWidth(
  storage: ToolbarPositionStorage | null | undefined,
  width: number | null,
): void {
  if (!storage) return;
  try {
    if (width === null) {
      storage.removeItem(TOOLBAR_WIDTH_STORAGE_KEY);
    } else {
      storage.setItem(TOOLBAR_WIDTH_STORAGE_KEY, String(Math.round(width)));
    }
  } catch {
    // Private mode / full quota: the resize still works for this session.
  }
}

/** Parse a persisted payload, returning `null` for anything invalid. */
export function parseToolbarPosition(raw: string | null | undefined): ToolbarPosition | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const { left, top } = value as { left?: unknown; top?: unknown };
    if (typeof left !== 'number' || typeof top !== 'number') return null;
    if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
    return { left, top };
  } catch {
    return null;
  }
}

/** Read the remembered position; storage errors degrade to docked. */
export function readToolbarPosition(
  storage: ToolbarPositionStorage | null | undefined,
): ToolbarPosition | null {
  if (!storage) return null;
  try {
    return parseToolbarPosition(storage.getItem(TOOLBAR_POSITION_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Persist the position, or remove it when `position` is null (= docked). */
export function writeToolbarPosition(
  storage: ToolbarPositionStorage | null | undefined,
  position: ToolbarPosition | null,
): void {
  if (!storage) return;
  try {
    if (position) {
      storage.setItem(TOOLBAR_POSITION_STORAGE_KEY, JSON.stringify(position));
    } else {
      storage.removeItem(TOOLBAR_POSITION_STORAGE_KEY);
    }
  } catch {
    // Private mode / full quota: the drag still works for this session.
  }
}
