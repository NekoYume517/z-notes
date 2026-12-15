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

/** Minimum gap between the floating bar and the editor column edges. */
export const TOOLBAR_EDGE_MARGIN = 8;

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
