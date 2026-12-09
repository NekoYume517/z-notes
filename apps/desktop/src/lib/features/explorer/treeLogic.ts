// Pure tree helpers for the explorer.
//
// The backend already returns a depth-first, flattened listing where every
// entry carries its `depth`. These helpers cover the view-only transforms the
// UI needs (sorting, collapsing, forest building) and the move validation the
// store relies on. Nothing here touches IPC or Svelte state, so it is directly
// unit-testable.

import type { TreeEntryDto } from '../../ipc/bindings';

/** A node with its nested children, produced by {@link buildForest}. */
export interface ForestNode {
  entry: TreeEntryDto;
  children: ForestNode[];
}

/** Stable ordering of entries by `(sort, id)`. */
export function sortEntries(entries: TreeEntryDto[]): TreeEntryDto[] {
  return [...entries].sort(
    (a, b) => a.node.sort - b.node.sort || a.node.id - b.node.id,
  );
}

/** Direct children of `parentId` (`null` for roots), sorted. */
export function childrenOf(
  entries: TreeEntryDto[],
  parentId: number | null,
): TreeEntryDto[] {
  return sortEntries(
    entries.filter((entry) => (entry.node.parent_id ?? null) === parentId),
  );
}

/** `rootId` and every descendant id beneath it. */
export function subtreeIds(entries: TreeEntryDto[], rootId: number): number[] {
  const out: number[] = [];
  const walk = (id: number): void => {
    out.push(id);
    for (const child of childrenOf(entries, id)) {
      walk(child.node.id);
    }
  };
  walk(rootId);
  return out;
}

/** Whether `candidateId` is `ancestorId` or lives somewhere beneath it. */
export function isDescendant(
  entries: TreeEntryDto[],
  ancestorId: number,
  candidateId: number,
): boolean {
  const byId = new Map(entries.map((entry) => [entry.node.id, entry]));
  const seen = new Set<number>();
  let current: number | null = candidateId;
  while (current !== null) {
    if (current === ancestorId) {
      return true;
    }
    if (seen.has(current)) {
      return false;
    }
    seen.add(current);
    const entry = byId.get(current);
    if (!entry) {
      return false;
    }
    current = entry.node.parent_id ?? null;
  }
  return false;
}

export type MoveCheck =
  | { ok: true }
  | { ok: false; reason: 'self' | 'descendant' };

/** Validate moving `id` under `newParentId` (mirrors the backend rules). */
export function canMove(
  entries: TreeEntryDto[],
  id: number,
  newParentId: number | null,
): MoveCheck {
  if (newParentId === null) {
    return { ok: true };
  }
  if (newParentId === id) {
    return { ok: false, reason: 'self' };
  }
  if (isDescendant(entries, id, newParentId)) {
    return { ok: false, reason: 'descendant' };
  }
  return { ok: true };
}

/** The `sort` a newly created child of `parentId` should receive. */
export function nextSortFor(
  entries: TreeEntryDto[],
  parentId: number | null,
): number {
  const siblings = childrenOf(entries, parentId);
  if (siblings.length === 0) {
    return 0;
  }
  return Math.max(...siblings.map((entry) => entry.node.sort)) + 1;
}

/** Nest the flattened listing into a forest of roots. */
export function buildForest(entries: TreeEntryDto[]): ForestNode[] {
  const build = (parentId: number | null): ForestNode[] =>
    childrenOf(entries, parentId).map((entry) => ({
      entry,
      children: build(entry.node.id),
    }));
  return build(null);
}

/** Drop entries hidden beneath a collapsed ancestor (input is DFS-ordered). */
export function visibleEntries(
  entries: TreeEntryDto[],
  collapsed: Set<number>,
): TreeEntryDto[] {
  const byId = new Map(entries.map((entry) => [entry.node.id, entry]));
  return entries.filter((entry) => {
    const seen = new Set<number>();
    let current = entry.node.parent_id ?? null;
    while (current !== null) {
      if (collapsed.has(current)) {
        return false;
      }
      if (seen.has(current)) {
        break;
      }
      seen.add(current);
      const parent = byId.get(current);
      if (!parent) {
        break;
      }
      current = parent.node.parent_id ?? null;
    }
    return true;
  });
}
