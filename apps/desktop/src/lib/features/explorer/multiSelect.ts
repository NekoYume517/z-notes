// Pure helpers for the file-manager multi-select mode.
//
// The file-manager view (`browseMode === 'directory'`) can switch into a
// multi-select mode: every row shows a checkbox, clicks toggle rows, Shift
// extends a range from the anchor, and dragging on blank space draws a
// marquee that selects every intersecting row. All the geometry and selection
// math lives here so it is unit-tested without a DOM.

import { clearSelection, selectOnly, toggleSelection, type ClickModifiers, type SelectionState } from './selection';

/** A viewport-space rectangle (matches `DOMRect`'s horizontal/vertical edges). */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Build a normalised rectangle from two corners (any order). */
export function rectBetween(x1: number, y1: number, x2: number, y2: number): Rect {
  return {
    left: Math.min(x1, x2),
    top: Math.min(y1, y2),
    right: Math.max(x1, x2),
    bottom: Math.max(y1, y2),
  };
}

/** Whether two rectangle edges overlap (touching only at an edge does not count). */
export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/** Minimum pointer travel before a blank-space press becomes a marquee drag. */
export const MARQUEE_THRESHOLD = 4;

/** Total selection after a marquee drag: existing rows stay selected plus every hit row. */
export function marqueeSelection(baseline: SelectionState, hitIds: readonly number[]): SelectionState {
  const selected = new Set(baseline.selected);
  for (const id of hitIds) {
    selected.add(id);
  }
  return {
    selected,
    anchor: baseline.anchor ?? hitIds[0] ?? null,
  };
}

/**
 * Resolve a click inside multi-select mode.
 *
 * Shift extends the range from the anchor (or starts one when unset); every
 * other click (plain or Ctrl/Cmd) toggles the row so rows can be picked one by
 * one. Clicking a folder or a note never opens it in this mode.
 */
export function multiClickSelection(
  state: SelectionState,
  orderedIds: readonly number[],
  id: number,
  mods: ClickModifiers,
): SelectionState {
  if (mods.shift) {
    const anchor = state.anchor ?? id;
    const from = orderedIds.indexOf(anchor);
    const to = orderedIds.indexOf(id);
    if (from < 0 || to < 0) {
      return { selected: new Set([id]), anchor };
    }
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    return { selected: new Set(orderedIds.slice(lo, hi + 1)), anchor };
  }
  return toggleSelection(state, id);
}

/**
 * Ctrl/Cmd/Shift click performed before multi-select mode is on (directory
 * mode): the previous single selection (or the store's selected row when the
 * click selection is empty) is kept and the clicked row is added, producing a
 * two-row (or range) multi-selection immediately.
 */
export function enterMultiSelection(
  state: SelectionState,
  orderedIds: readonly number[],
  id: number,
  mods: ClickModifiers,
  fallbackSelectedId: number | null,
): SelectionState {
  const base: SelectionState =
    state.selected.size > 0
      ? state
      : fallbackSelectedId !== null && orderedIds.includes(fallbackSelectedId)
        ? selectOnly(fallbackSelectedId)
        : clearSelection();
  const next = multiClickSelection(base, orderedIds, id, mods);
  return next.selected.size === 0 ? selectOnly(id) : next;
}
