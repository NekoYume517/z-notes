// Pure helpers for the tag tree and its filter selection.
//
// The backend returns a flat, depth-first `TagEntryDto[]` carrying each row's
// `depth`; these functions turn that into the rows actually shown (respecting
// collapsed branches) and maintain the immutable selection / collapse sets used
// by `TagsPanel.svelte`. Kept free of Svelte and IPC so it is trivially unit
// tested.

import type { TagEntryDto } from '../../ipc/bindings';

/** The paths that have at least one child row (so they can be collapsed). */
export function pathsWithChildren(entries: TagEntryDto[]): Set<string> {
  const result = new Set<string>();
  for (let index = 0; index < entries.length - 1; index += 1) {
    if (entries[index + 1].depth > entries[index].depth) {
      result.add(entries[index].path);
    }
  }
  return result;
}

/**
 * The rows visible when `collapsed` branches are folded, preserving depth-first
 * order. A row is hidden when any of its ancestors is collapsed.
 */
export function visibleTagEntries(
  entries: TagEntryDto[],
  collapsed: Set<string>,
): TagEntryDto[] {
  const visible: TagEntryDto[] = [];
  const stack: string[] = [];
  for (const entry of entries) {
    stack.length = entry.depth;
    const hidden = stack.some((path) => path !== undefined && collapsed.has(path));
    stack[entry.depth] = entry.path;
    if (!hidden) {
      visible.push(entry);
    }
  }
  return visible;
}

/** Toggle one branch in the collapsed set, returning a new set. */
export function toggleCollapsed(collapsed: Set<string>, path: string): Set<string> {
  const next = new Set(collapsed);
  if (next.has(path)) {
    next.delete(path);
  } else {
    next.add(path);
  }
  return next;
}

/** Toggle a tag in the selection, returning a new array (order preserved). */
export function toggleSelection(selected: string[], path: string): string[] {
  return selected.includes(path)
    ? selected.filter((item) => item !== path)
    : [...selected, path];
}

/** Whether the filter should run at all (empty selection lists everything). */
export function hasActiveSelection(selected: string[]): boolean {
  return selected.length > 0;
}

/** A short human summary of the current filter for the panel header. */
export function selectionLabel(selected: string[]): string {
  if (selected.length === 0) {
    return '全部标签';
  }
  if (selected.length === 1) {
    return selected[0];
  }
  return `${selected[0]} +${selected.length - 1}`;
}
