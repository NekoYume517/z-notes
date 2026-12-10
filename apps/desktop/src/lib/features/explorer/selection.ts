// Generic multi-selection math for the explorer tree and note list (N22).
//
// Both surfaces keep their selection as an ordered, id-addressable set plus the
// "anchor" row that Shift+click extends from. The rules mirror a desktop file
// manager: a plain click replaces the selection, Ctrl/Cmd+click toggles one
// row, Shift+click selects an inclusive range from the anchor, Ctrl+A selects
// everything and Esc clears. Nothing here touches Svelte or IPC, so the whole
// contract is unit-tested.

/** Modifier flags read off a click event. */
export interface ClickModifiers {
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

/** The current selection set plus the Shift+click anchor. */
export interface SelectionState {
  selected: Set<number>;
  anchor: number | null;
}

/** An empty selection (nothing selected, no anchor). */
export function createSelection(): SelectionState {
  return { selected: new Set<number>(), anchor: null };
}

/** Whether `id` is currently selected. */
export function isSelected(state: SelectionState, id: number): boolean {
  return state.selected.has(id);
}

/** Select exactly one row (or nothing for `null`), and set the anchor. */
export function selectOnly(id: number | null): SelectionState {
  return {
    selected: id === null ? new Set<number>() : new Set<number>([id]),
    anchor: id,
  };
}

/** Add `id` if absent, remove it if present. The anchor follows the click. */
export function toggleSelection(state: SelectionState, id: number): SelectionState {
  const selected = new Set(state.selected);
  if (selected.has(id)) {
    selected.delete(id);
  } else {
    selected.add(id);
  }
  return { selected, anchor: id };
}

/** Select every id in the given order (Ctrl+A). Anchor becomes the first. */
export function selectAll(orderedIds: readonly number[]): SelectionState {
  return { selected: new Set(orderedIds), anchor: orderedIds[0] ?? null };
}

/** Drop the whole selection (Esc). */
export function clearSelection(): SelectionState {
  return createSelection();
}

/**
 * The inclusive slice of `orderedIds` between `fromId` and `toId`.
 *
 * If either endpoint is missing (the row scrolled out of the loaded set, say)
 * only `toId` is returned, so a Shift+click always selects at least the row the
 * user clicked.
 */
export function rangeIds(
  orderedIds: readonly number[],
  fromId: number | null,
  toId: number,
): number[] {
  const to = orderedIds.indexOf(toId);
  if (to < 0 || fromId === null) {
    return [toId];
  }
  const from = orderedIds.indexOf(fromId);
  if (from < 0) {
    return [toId];
  }
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  return orderedIds.slice(lo, hi + 1);
}

/** Replace the selection with the inclusive range anchor..`toId`. */
export function selectRange(
  state: SelectionState,
  orderedIds: readonly number[],
  toId: number,
): SelectionState {
  const anchor = state.anchor ?? toId;
  return { selected: new Set(rangeIds(orderedIds, anchor, toId)), anchor };
}

/**
 * Resolve a row click into the next selection state.
 *
 * Precedence matches a file manager: Shift wins (range from the anchor),
 * then Ctrl/Cmd (toggle), then a plain click (replace). The anchor moves to the
 * clicked row for plain / toggle clicks; a Shift+click keeps the old anchor so
 * repeated Shift+clicks extend from the same origin.
 */
export function applyClick(
  state: SelectionState,
  orderedIds: readonly number[],
  id: number,
  mods: ClickModifiers,
): SelectionState {
  if (mods.shift) {
    return selectRange(state, orderedIds, id);
  }
  if (mods.ctrl || mods.meta) {
    return toggleSelection(state, id);
  }
  return selectOnly(id);
}

/** The selected ids in list order (used for "operate on all selected"). */
export function selectedInOrder(
  orderedIds: readonly number[],
  state: SelectionState,
): number[] {
  return orderedIds.filter((id) => state.selected.has(id));
}

/** How many rows are selected. */
export function selectionCount(state: SelectionState): number {
  return state.selected.size;
}

/**
 * Drop any selected id that is no longer visible and keep the anchor honest.
 *
 * When a filter, page or collapse changes the visible set, the selection must
 * not keep pointing at rows the user can no longer see — otherwise the "已选 N"
 * count overstates the batch and delete/move would act on hidden rows. Ids that
 * are still visible are kept; an anchor that fell out of view is cleared
 * (another visible id can become the anchor on the next click).
 *
 * Returns the **same object** when nothing had to change, so callers can assign
 * the result in a reactive effect without triggering another update.
 */
export function pruneSelection(
  state: SelectionState,
  visibleIds: readonly number[],
): SelectionState {
  if (state.selected.size === 0 && state.anchor === null) {
    return state;
  }
  const visible = new Set(visibleIds);
  let changed = false;
  const selected = new Set<number>();
  for (const id of state.selected) {
    if (visible.has(id)) {
      selected.add(id);
    } else {
      changed = true;
    }
  }
  let anchor = state.anchor;
  if (anchor !== null && !visible.has(anchor)) {
    anchor = null;
    changed = true;
  }
  return changed ? { selected, anchor } : state;
}
