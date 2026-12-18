import { describe, expect, it } from 'vitest';

import type { TreeEntryDto } from '../../ipc/bindings';
import { ROOT_OPTION_LABEL } from '../../components/promptDialog';
import {
  buildBatchMoveOptions,
  buildBatchMoveTree,
  dropNestedIds,
  noteIdsFrom,
  selectedEntries,
} from './batch';

function entry(
  id: number,
  parentId: number | null,
  nodeType = 'folder',
  title = `n${id}`,
): TreeEntryDto {
  return {
    depth: 0,
    node: {
      id,
      uid: `uid-${id}`,
      parent_id: parentId,
      node_type: nodeType,
      title,
      icon: null,
      sort: 0,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
      deleted: false,
    },
  };
}

// A (folder)
// ├── B (folder)
// │   └── D (note)
// └── C (note)
// E (folder, root)
const entries: TreeEntryDto[] = [
  entry(1, null, 'folder', 'A'),
  entry(2, 1, 'folder', 'B'),
  entry(4, 2, 'note', 'D'),
  entry(3, 1, 'note', 'C'),
  entry(5, null, 'folder', 'E'),
];

describe('selectedEntries / noteIdsFrom', () => {
  it('keeps selected rows in tree order', () => {
    const rows = selectedEntries(entries, new Set([4, 1]));
    expect(rows.map((r) => r.node.id)).toEqual([1, 4]);
  });

  it('returns only note ids', () => {
    expect(noteIdsFrom(entries)).toEqual([4, 3]);
  });
});

describe('dropNestedIds', () => {
  it('drops children whose ancestor is also selected', () => {
    expect(dropNestedIds(entries, [1, 2, 4])).toEqual([1]);
  });

  it('keeps unrelated rows', () => {
    expect(dropNestedIds(entries, [3, 5])).toEqual([3, 5]);
  });
});

describe('buildBatchMoveOptions', () => {
  it('includes the root and excludes the moving subtree', () => {
    const options = buildBatchMoveOptions(entries, [1]);
    // Root plus E; A and its child B are excluded.
    expect(options.map((o) => o.value)).toEqual(['', '5']);
  });

  it('labels folders with their path', () => {
    const options = buildBatchMoveOptions(entries, [4]);
    const b = options.find((o) => o.value === '2');
    expect(b?.label).toBe('A / B');
  });

  it('omits the root option when moving a note', () => {
    const options = buildBatchMoveOptions(entries, [4]);
    expect(options.some((o) => o.value === '')).toBe(false);
    expect(options.map((o) => o.value)).toEqual(['1', '2', '5']);
  });
});

describe('buildBatchMoveTree', () => {
  it('keeps the folder hierarchy with depth and hasChildren for moved subtrees', () => {
    // Moving the note D under A > B: A, B and E stay; the root row is omitted.
    const tree = buildBatchMoveTree(entries, [4]);
    expect(tree).toEqual([
      { id: 1, title: 'A', depth: 0, parentId: null, hasChildren: true },
      { id: 2, title: 'B', depth: 1, parentId: 1, hasChildren: false },
      { id: 5, title: 'E', depth: 0, parentId: null, hasChildren: false },
    ]);
  });

  it('puts the root row first only when every moving node is a folder', () => {
    const folderOnly = buildBatchMoveTree(entries, [1]);
    expect(folderOnly[0]).toEqual({
      id: null,
      title: ROOT_OPTION_LABEL,
      depth: 0,
      parentId: null,
      hasChildren: false,
    });
    // Moving A excludes A and its folder child B, leaving only E.
    expect(folderOnly.map((n) => n.id)).toEqual([null, 5]);

    const withNote = buildBatchMoveTree(entries, [4]);
    expect(withNote.some((n) => n.id === null)).toBe(false);
  });

  it('excludes the moving folder and its whole subtree', () => {
    const tree = buildBatchMoveTree(entries, [2]);
    expect(tree.map((n) => n.id)).toEqual([null, 1, 5]);
    // A lost its only folder child (B is excluded), so it can no longer expand.
    expect(tree.find((n) => n.id === 1)?.hasChildren).toBe(false);
  });

  it('keeps deep levels with their relative depth', () => {
    const deep: TreeEntryDto[] = [
      entry(1, null, 'folder', '日记'),
      entry(2, 1, 'folder', '2026年'),
      entry(3, 2, 'folder', '12月'),
      entry(4, 3, 'note', '笔记'),
    ];
    const tree = buildBatchMoveTree(deep, [4]);
    expect(tree.map((n) => [n.id, n.depth, n.parentId, n.hasChildren])).toEqual([
      [1, 0, null, true],
      [2, 1, 1, true],
      [3, 2, 2, false],
    ]);
  });
});
