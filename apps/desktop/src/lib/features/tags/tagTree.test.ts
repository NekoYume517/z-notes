import { describe, expect, it } from 'vitest';

import type { TagEntryDto } from '../../ipc/bindings';
import {
  hasActiveSelection,
  pathsWithChildren,
  selectionLabel,
  toggleCollapsed,
  toggleSelection,
  visibleTagEntries,
} from './tagTree';

function entry(path: string, depth: number, count = 0, color: string | null = null): TagEntryDto {
  return { path, name: path.split('/').at(-1) ?? path, depth, color, count };
}

// work, work/projects, work/projects/z-notes, life
const entries: TagEntryDto[] = [
  entry('life', 0, 1, '#22c55e'),
  entry('work', 0, 3, '#3b82f6'),
  entry('work/projects', 1, 2),
  entry('work/projects/z-notes', 2, 1),
];

describe('tag tree helpers', () => {
  it('marks every parent row as collapsible', () => {
    const withChildren = pathsWithChildren(entries);
    expect(withChildren).toEqual(new Set(['work', 'work/projects']));
    expect(withChildren.has('life')).toBe(false);
    expect(withChildren.has('work/projects/z-notes')).toBe(false);
  });

  it('shows every row when nothing is collapsed', () => {
    expect(visibleTagEntries(entries, new Set())).toEqual(entries);
  });

  it('hides descendants of a collapsed branch', () => {
    const visible = visibleTagEntries(entries, new Set(['work']));
    expect(visible.map((item) => item.path)).toEqual(['life', 'work']);
  });

  it('hides only the deeper subtree when an inner branch is collapsed', () => {
    const visible = visibleTagEntries(entries, new Set(['work/projects']));
    expect(visible.map((item) => item.path)).toEqual([
      'life',
      'work',
      'work/projects',
    ]);
  });

  it('toggles collapse state immutably', () => {
    const before = new Set<string>();
    const after = toggleCollapsed(before, 'work');
    expect(before.size).toBe(0);
    expect(after.has('work')).toBe(true);
    expect(toggleCollapsed(after, 'work').has('work')).toBe(false);
  });

  it('toggles the selection without mutating the input', () => {
    const selected = ['work'];
    const added = toggleSelection(selected, 'life');
    expect(selected).toEqual(['work']);
    expect(added).toEqual(['work', 'life']);
    expect(toggleSelection(added, 'work')).toEqual(['life']);
  });

  it('summarises the active filter', () => {
    expect(hasActiveSelection([])).toBe(false);
    expect(hasActiveSelection(['work'])).toBe(true);
    expect(selectionLabel([])).toBe('全部标签');
    expect(selectionLabel(['work'])).toBe('work');
    expect(selectionLabel(['work', 'life', 'x'])).toBe('work +2');
  });
});
