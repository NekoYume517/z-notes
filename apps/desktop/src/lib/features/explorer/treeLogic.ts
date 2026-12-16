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
  | { ok: false; reason: 'self' | 'descendant' | 'not-folder' | 'root-note' };

/** Validate moving `id` under `newParentId` (mirrors the backend rules). */
export function canMove(
  entries: TreeEntryDto[],
  id: number,
  newParentId: number | null,
): MoveCheck {
  if (newParentId === null) {
    // Notes must live inside a folder; the root only holds folders.
    const node = entries.find((entry) => entry.node.id === id)?.node;
    if (node?.node_type === 'note') {
      return { ok: false, reason: 'root-note' };
    }
    return { ok: true };
  }
  if (newParentId === id) {
    return { ok: false, reason: 'self' };
  }
  if (isDescendant(entries, id, newParentId)) {
    return { ok: false, reason: 'descendant' };
  }
  if (!entries.some(({ node }) => node.id === newParentId && node.node_type === 'folder' && !node.deleted)) {
    return { ok: false, reason: 'not-folder' };
  }
  return { ok: true };
}

/** Default title of a freshly created folder, like the system file manager. */
export const NEW_FOLDER_TITLE = '新建文件夹';

/**
 * Next default folder title among the siblings under `parentId`.
 *
 * Uses `新建文件夹` when it is free, then `新建文件夹 (2)`, `新建文件夹 (3)` …
 * so repeated creation never produces indistinguishable sibling rows.
 */
export function nextFolderTitle(
  entries: readonly TreeEntryDto[],
  parentId: number | null,
): string {
  const taken = new Set(
    entries
      .filter(
        (entry) =>
          entry.node.node_type === 'folder' &&
          !entry.node.deleted &&
          (entry.node.parent_id ?? null) === parentId,
      )
      .map((entry) => entry.node.title.trim()),
  );
  if (!taken.has(NEW_FOLDER_TITLE)) {
    return NEW_FOLDER_TITLE;
  }
  for (let index = 2; ; index += 1) {
    const candidate = `${NEW_FOLDER_TITLE} (${index})`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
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

/**
 * Expand dragged root ids to every visible descendant, in depth-first order.
 *
 * The drag preview uses this so a whole subtree travels with the pointer.
 * Hidden descendants (beneath a collapsed folder) are not included because
 * they have no row to move; the actual move still operates on the roots only.
 */
export function subtreeDragIds(
  visible: readonly TreeEntryDto[],
  rootIds: readonly number[],
): number[] {
  const roots = new Set(rootIds);
  const out: number[] = [];
  let rootDepth: number | null = null;
  for (const entry of visible) {
    if (rootDepth !== null && entry.depth > rootDepth) {
      out.push(entry.node.id);
      continue;
    }
    rootDepth = null;
    if (roots.has(entry.node.id)) {
      rootDepth = entry.depth;
      out.push(entry.node.id);
    }
  }
  return out;
}

/** One vertical guide line in the explorer's tree gutter. */
export interface TreeGuide {
  /** Offset from the row's left edge, in CSS pixels. */
  x: number;
}

/**
 * Vertical branch lines for a visible depth-first tree.
 *
 * A guide is drawn for an ancestor column while that ancestor still has a
 * later direct child below the current row — the same rule an ASCII tree uses.
 * A row's own parent column gets a full-height guide when a later sibling
 * follows; the component's elbow supplies the corner into the row itself.
 */
export function guideColumns(
  visible: readonly TreeEntryDto[],
  indent = 18,
): Map<number, TreeGuide[]> {
  const byId = new Map(visible.map((entry) => [entry.node.id, entry]));
  const lastChildIndex = new Map<number | null, number>();
  visible.forEach((entry, index) => {
    lastChildIndex.set(entry.node.parent_id ?? null, index);
  });

  const guides = new Map<number, TreeGuide[]>();
  visible.forEach((entry, index) => {
    const columns: TreeGuide[] = [];
    let ancestorId: number | null = entry.node.parent_id ?? null;
    let level = entry.depth - 1;
    while (ancestorId !== null && level >= 0) {
      const ancestor = byId.get(ancestorId);
      if (!ancestor) {
        break;
      }
      const continuesBelow = (lastChildIndex.get(ancestor.node.id) ?? -1) > index;
      if (continuesBelow) {
        columns.push({ x: level * indent + indent / 2 });
      }
      ancestorId = ancestor.node.parent_id ?? null;
      level -= 1;
    }
    guides.set(entry.node.id, columns);
  });
  return guides;
}

/**
 * A copy of `entries` with the direct children of `parentId` in `order`.
 *
 * Descendants stay attached to their parent, so a folder reorder moves its
 * whole subtree. Unknown ids in `order` are ignored and any sibling missing
 * from it stays after the ordered block; this keeps a stale preview from
 * dropping rows.
 */
export function reorderSiblings(
  entries: readonly TreeEntryDto[],
  parentId: number | null,
  order: readonly number[],
): TreeEntryDto[] {
  const byId = new Map(entries.map((entry) => [entry.node.id, entry]));
  const rank = new Map(order.map((id, index) => [id, index]));
  const out: TreeEntryDto[] = [];

  const build = (currentParent: number | null): void => {
    const children = entries.filter(
      (entry) => (entry.node.parent_id ?? null) === currentParent,
    );
    if (currentParent === parentId) {
      const fallback = order.length;
      children.sort(
        (a, b) =>
          (rank.get(a.node.id) ?? fallback) - (rank.get(b.node.id) ?? fallback) ||
          a.node.id - b.node.id,
      );
    }
    for (const child of children) {
      out.push(child);
      build(child.node.id);
    }
  };

  build(null);
  return out.length === entries.length && out.every((entry) => byId.has(entry.node.id))
    ? out
    : [...entries];
}
