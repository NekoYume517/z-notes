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

/** The measured height of one visible row during a drag. */
export interface DragRowGeometry {
  top: number;
  height: number;
}

/** A hover target, including the root drop strip. */
export type TreeDropHint = DropTarget | { targetId: null; zone: 'root' };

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
 * Dense sort updates for a final sibling order.
 *
 * `force` covers rows whose parent changed during the same operation: their
 * old `sort` belongs to a different sibling list, so equal numbers do not mean
 * "already in place" and the update must still be written.
 */
function sortUpdates(
  order: readonly number[],
  sortById: ReadonlyMap<number, number>,
  force: ReadonlySet<number>,
): SortUpdate[] {
  return order.flatMap((id, index) =>
    sortById.get(id) !== index || force.has(id) ? [{ id, sort: index }] : [],
  );
}

/**
 * Plan a tree drop of one or more rows onto `target`.
 *
 * A gap drop inserts the whole dragged block before/after the target, so a
 * multi-row selection keeps its order instead of collapsing into a plain
 * "move into the parent". Rejects dropping onto a dragged row, dropping into
 * the block's own subtree (via `canMove`), dropping `into` a note (only
 * folders accept children), and anything whose target no longer exists.
 */
export function planBatchDrop(
  entries: readonly TreeEntryDto[],
  ids: readonly number[],
  target: DropTarget,
): DropPlan {
  const byId = new Map(entries.map((entry) => [entry.node.id, entry]));
  const targetEntry = byId.get(target.targetId);
  const draggedIds = [...new Set(ids)];
  if (!targetEntry || draggedIds.length === 0) {
    return { ok: false, reason: 'invalid' };
  }
  if (draggedIds.includes(target.targetId)) {
    return { ok: false, reason: 'self' };
  }

  let parentId: number | null;
  if (target.zone === 'into') {
    if (targetEntry.node.node_type !== 'folder') {
      return { ok: false, reason: 'not-folder' };
    }
    parentId = target.targetId;
  } else {
    parentId = targetEntry.node.parent_id ?? null;
  }

  for (const id of draggedIds) {
    if (!byId.has(id)) {
      return { ok: false, reason: 'invalid' };
    }
    const check = canMove(entries as TreeEntryDto[], id, parentId);
    if (!check.ok) {
      return { ok: false, reason: check.reason };
    }
  }

  const dragged = new Set(draggedIds);
  const siblings = childrenOf(entries as TreeEntryDto[], parentId)
    .map((entry) => entry.node)
    .filter((node) => !dragged.has(node.id))
    .map((node) => ({ id: node.id, sort: node.sort }));

  let order: number[];
  if (target.zone === 'into') {
    order = [...siblings.map((item) => item.id), ...draggedIds];
  } else {
    const targetIndex = siblings.findIndex((item) => item.id === target.targetId);
    if (targetIndex < 0) {
      return { ok: false, reason: 'invalid' };
    }
    const insertAt = target.zone === 'before' ? targetIndex : targetIndex + 1;
    order = [
      ...siblings.slice(0, insertAt).map((item) => item.id),
      ...draggedIds,
      ...siblings.slice(insertAt).map((item) => item.id),
    ];
  }

  const moved = draggedIds.some(
    (id) => (byId.get(id)!.node.parent_id ?? null) !== parentId,
  );
  const sortById = new Map(siblings.map((item) => [item.id, item.sort]));
  return {
    ok: true,
    parentId,
    movesParent: moved,
    order,
    sorts: sortUpdates(order, sortById, moved ? dragged : new Set()),
  };
}

/** Plan a single-row tree drop. */
export function planDrop(
  entries: readonly TreeEntryDto[],
  draggedId: number,
  target: DropTarget,
): DropPlan {
  return planBatchDrop(entries, [draggedId], target);
}

/**
 * Plan a drop on the trailing root zone (the "move to top level" strip / blank
 * tail below the last row): the dragged rows become the LAST root-level
 * siblings, in their existing relative order. Unlike a plain `move_node` to
 * root this also reorders rows that already live at the root, so dragging a
 * root-level folder to the bottom actually sorts it to the end.
 */
export function planRootDrop(
  entries: readonly TreeEntryDto[],
  ids: readonly number[],
): DropPlan {
  const byId = new Map(entries.map((entry) => [entry.node.id, entry]));
  const draggedIds = [...new Set(ids)];
  if (draggedIds.length === 0) {
    return { ok: false, reason: 'invalid' };
  }
  for (const id of draggedIds) {
    if (!byId.has(id)) {
      return { ok: false, reason: 'invalid' };
    }
    const check = canMove(entries as TreeEntryDto[], id, null);
    if (!check.ok) {
      return { ok: false, reason: check.reason };
    }
  }
  const dragged = new Set(draggedIds);
  const siblings = childrenOf(entries as TreeEntryDto[], null)
    .map((entry) => entry.node)
    .filter((node) => !dragged.has(node.id))
    .map((node) => ({ id: node.id, sort: node.sort }));
  const order = [...siblings.map((item) => item.id), ...draggedIds];
  const moved = draggedIds.some(
    (id) => (byId.get(id)!.node.parent_id ?? null) !== null,
  );
  const sortById = new Map(siblings.map((item) => [item.id, item.sort]));
  return {
    ok: true,
    parentId: null,
    movesParent: moved,
    order,
    sorts: sortUpdates(order, sortById, moved ? dragged : new Set()),
  };
}

/**
 * Vertical offsets for a live Explorer-style drag preview.
 *
 * Rows keep their DOM order and their measured layout slots. Dragged subtrees
 * become hidden blocks, while the remaining rows are translated to the places
 * they would occupy after the drop. Because the DOM is never reordered during
 * hover, pointer hit areas cannot oscillate the way a live reorder can.
 */
export function planPreviewShifts(
  visible: readonly TreeEntryDto[],
  draggedRootIds: readonly number[],
  target: TreeDropHint,
  geometry: ReadonlyMap<number, DragRowGeometry>,
  options: { expanded?: (id: number) => boolean } = {},
): Map<number, number> {
  const offsets = new Map<number, number>();
  const rootIds = [...new Set(draggedRootIds)];
  if (rootIds.length === 0 || target.targetId === null) {
    return offsets;
  }

  const indexById = new Map(visible.map((entry, index) => [entry.node.id, index]));

  const blocks: Array<{ start: number; end: number; height: number }> = [];
  for (const id of rootIds) {
    const start = indexById.get(id);
    if (start === undefined) {
      return new Map<number, number>();
    }
    const depth = visible[start].depth;
    let end = start + 1;
    while (end < visible.length && visible[end].depth > depth) {
      end += 1;
    }
    let height = 0;
    for (let index = start; index < end; index += 1) {
      const rowHeight = geometry.get(visible[index].node.id)?.height;
      if (rowHeight === undefined) {
        return new Map<number, number>();
      }
      height += rowHeight;
    }
    blocks.push({ start, end, height });
  }

  blocks.sort((left, right) => left.start - right.start);
  for (let index = 1; index < blocks.length; index += 1) {
    if (blocks[index - 1].end > blocks[index].start) {
      return new Map<number, number>();
    }
  }

  const draggedIndices = new Set(blocks.flatMap((block) => {
    const indices: number[] = [];
    for (let index = block.start; index < block.end; index += 1) {
      indices.push(index);
    }
    return indices;
  }));
  const remaining: number[] = [];
  for (let index = 0; index < visible.length; index += 1) {
    if (geometry.get(visible[index].node.id)?.height === undefined) {
      return new Map<number, number>();
    }
    if (!draggedIndices.has(index)) {
      remaining.push(index);
    }
  }

  const targetIndex = indexById.get(target.targetId);
  if (targetIndex === undefined || draggedIndices.has(targetIndex)) {
    return new Map<number, number>();
  }

  let insertionIndex: number | null = null;
  const targetRemainingIndex = remaining.indexOf(targetIndex);
  if (targetRemainingIndex < 0) {
    return new Map<number, number>();
  }
  if (target.zone === 'into') {
    const targetEntry = visible[targetIndex];
    if (targetEntry.node.node_type !== 'folder' || options.expanded?.(target.targetId) === false) {
      insertionIndex = null;
    } else {
      let lastDescendant = targetIndex;
      for (let index = targetIndex + 1; index < visible.length; index += 1) {
        if (visible[index].depth <= targetEntry.depth) {
          break;
        }
        if (!draggedIndices.has(index)) {
          lastDescendant = index;
        }
      }
      insertionIndex = remaining.indexOf(lastDescendant) + 1;
    }
  } else {
    insertionIndex = target.zone === 'before' ? targetRemainingIndex : targetRemainingIndex + 1;
  }

  const currentTops = new Map<number, number>();
  let cursor = 0;
  for (let index = 0; index < visible.length; index += 1) {
    currentTops.set(index, cursor);
    cursor += geometry.get(visible[index].node.id)?.height ?? 0;
  }

  const placeholderHeight = blocks.reduce((total, block) => total + block.height, 0);
  const placeholderTop = remaining
    .slice(0, insertionIndex === null ? remaining.length : insertionIndex)
    .reduce((total, index) => total + (geometry.get(visible[index].node.id)?.height ?? 0), 0);

  let projectedCursor = 0;
  remaining.forEach((index, position) => {
    if (insertionIndex === position) {
      projectedCursor += placeholderHeight;
    }
    const height = geometry.get(visible[index].node.id)?.height ?? 0;
    offsets.set(visible[index].node.id, projectedCursor - (currentTops.get(index) ?? 0));
    projectedCursor += height;
  });
  if (insertionIndex === remaining.length) {
    // The final row does not need an offset, but consuming the placeholder
    // keeps this branch explicit and symmetric with the loop above.
    projectedCursor += placeholderHeight;
  }
  let draggedBlockTop = placeholderTop;
  for (const block of blocks) {
    const blockTop = currentTops.get(block.start) ?? 0;
    const blockOffset = draggedBlockTop - blockTop;
    for (let index = block.start; index < block.end; index += 1) {
      offsets.set(visible[index].node.id, blockOffset);
    }
    draggedBlockTop += block.height;
  }
  return offsets;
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
