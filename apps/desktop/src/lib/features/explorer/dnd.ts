// Drag-and-drop drop-target math for the explorer tree and note list (N22).
//
// A drag has a source node and a hover target. The target carries a zone:
//
// * `into`  — drop inside a folder (becomes its last child);
// * `before`/`after` — drop into the gap before/after a row (sibling reorder).
//
// `planDrop` validates the move with the same `canMove` guard the store uses
// (a node may not become its own ancestor) and returns the concrete parent +
// sibling ordering the component then applies through `move_node` /
// `reorder_node`. Pure: no Svelte, no IPC, fully unit-tested.

import type { TreeEntryDto } from '../../ipc/bindings';
import { canMove, childrenOf, type MoveCheck } from './treeLogic';

/** Where in a row a pointer sits. */
export type DropZone = 'before' | 'after' | 'into';

/** A hover target: a row id plus the zone under the pointer. */
export interface DropTarget {
  targetId: number;
  zone: DropZone;
}

/** One sort assignment produced by a plan. */
export interface SortUpdate {
  id: number;
  sort: number;
}

export type DropFailure = Extract<MoveCheck, { ok: false }>['reason'] | 'invalid' | 'not-folder';

/** The outcome of planning a tree drop. */
export type DropPlan =
  | {
      ok: true;
      /** Parent the node ends up in (`null` = root). */
      parentId: number | null;
      /** True when the parent changes and `move_node` must run first. */
      movesParent: boolean;
      /** Siblings in final order, moved node included. */
      order: number[];
      /** `reorder_node` calls for every sibling whose sort changes. */
      sorts: SortUpdate[];
    }
  | { ok: false; reason: DropFailure };

/** Build a hover target from a row id and zone. */
export function computeDropTarget(targetId: number, zone: DropZone): DropTarget {
  return { targetId, zone };
}

/**
 * Renumber a sibling order to dense `0..n-1` sorts.
 *
 * Only rows whose sort actually changes are returned, so a drop that is a
 * no-op costs no IPC. `current` maps id -> current sort.
 */
export function renumber(
  order: readonly number[],
  current: (id: number) => number | undefined,
): SortUpdate[] {
  const updates: SortUpdate[] = [];
  order.forEach((id, index) => {
    if (current(id) !== index) {
      updates.push({ id, sort: index });
    }
  });
  return updates;
}

/**
 * Plan inserting `draggedId` into an already-ordered sibling list at the gap
 * before/after `targetId`. Returns the reordered ids and the sort updates.
 *
 * Used by both surfaces: the tree passes folder siblings, the note list passes
 * the notes sharing one parent.
 */
export function planReorder(
  siblings: readonly { id: number; sort: number }[],
  draggedId: number,
  targetId: number,
  zone: 'before' | 'after',
): { ok: true; order: number[]; sorts: SortUpdate[] } | { ok: false; reason: 'invalid' } {
  if (draggedId === targetId) {
    return { ok: false, reason: 'invalid' };
  }
  const rest = siblings.map((item) => item.id).filter((id) => id !== draggedId);
  const targetIndex = rest.indexOf(targetId);
  if (targetIndex < 0) {
    return { ok: false, reason: 'invalid' };
  }
  const insertAt = zone === 'before' ? targetIndex : targetIndex + 1;
  const order = [
    ...rest.slice(0, insertAt),
    draggedId,
    ...rest.slice(insertAt),
  ];
  const sortById = new Map(siblings.map((item) => [item.id, item.sort]));
  return {
    ok: true,
    order,
    sorts: renumber(order, (id) => sortById.get(id)),
  };
}

/**
 * Plan a tree drop of `draggedId` onto `target`.
 *
 * Rejects dropping a node onto itself or into its own subtree (via `canMove`),
 * dropping `into` a note (only folders accept children), and anything whose
 * target no longer exists in the current listing.
 */
export function planDrop(
  entries: readonly TreeEntryDto[],
  draggedId: number,
  target: DropTarget,
): DropPlan {
  const byId = new Map(entries.map((entry) => [entry.node.id, entry]));
  const dragged = byId.get(draggedId);
  const targetEntry = byId.get(target.targetId);
  if (!dragged || !targetEntry) {
    return { ok: false, reason: 'invalid' };
  }
  if (draggedId === target.targetId) {
    return { ok: false, reason: 'self' };
  }

  if (target.zone === 'into') {
    if (targetEntry.node.node_type !== 'folder') {
      return { ok: false, reason: 'not-folder' };
    }
    const check = canMove(entries as TreeEntryDto[], draggedId, target.targetId);
    if (!check.ok) {
      return { ok: false, reason: check.reason };
    }
    const parentId = target.targetId;
    const siblings = childrenOf(entries as TreeEntryDto[], parentId)
      .map((entry) => entry.node)
      .filter((node) => node.id !== draggedId)
      .map((node) => ({ id: node.id, sort: node.sort }));
    // Append after the last sibling; reuse planReorder by inserting after the
    // final sibling, or build the order directly when the folder is empty.
    const order = [...siblings.map((item) => item.id), draggedId];
    const sortById = new Map(siblings.map((item) => [item.id, item.sort]));
    return {
      ok: true,
      parentId,
      movesParent: (dragged.node.parent_id ?? null) !== parentId,
      order,
      sorts: renumber(order, (id) => sortById.get(id)),
    };
  }

  const parentId = targetEntry.node.parent_id ?? null;
  const check = canMove(entries as TreeEntryDto[], draggedId, parentId);
  if (!check.ok) {
    return { ok: false, reason: check.reason };
  }
  const siblings = childrenOf(entries as TreeEntryDto[], parentId)
    .map((entry) => entry.node)
    .filter((node) => node.id !== draggedId)
    .map((node) => ({ id: node.id, sort: node.sort }));
  const reorder = planReorder(siblings, draggedId, target.targetId, target.zone);
  if (!reorder.ok) {
    return { ok: false, reason: 'invalid' };
  }
  return {
    ok: true,
    parentId,
    movesParent: (dragged.node.parent_id ?? null) !== parentId,
    order: reorder.order,
    sorts: reorder.sorts,
  };
}

/**
 * Whether a note-list drag is a valid same-parent reorder.
 *
 * The list only knows notes; a cross-parent drop is treated as a move by the
 * caller instead, so this helper answers the narrow reorder question.
 */
export function canReorderNotes(
  notes: readonly { id: number; parent_id?: number | null }[],
  draggedId: number,
  targetId: number,
): boolean {
  if (draggedId === targetId) {
    return false;
  }
  const dragged = notes.find((note) => note.id === draggedId);
  const target = notes.find((note) => note.id === targetId);
  if (!dragged || !target) {
    return false;
  }
  return (dragged.parent_id ?? null) === (target.parent_id ?? null);
}
