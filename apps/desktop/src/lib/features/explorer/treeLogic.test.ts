import { describe, expect, it } from 'vitest';

import type { TreeEntryDto } from '../../ipc/bindings';
import {
  buildForest,
  canMove,
  childrenOf,
  guideColumns,
  isDescendant,
  NEW_FOLDER_TITLE,
  nextFolderTitle,
  nextSortFor,
  reorderSiblings,
  sortEntries,
  subtreeDragIds,
  subtreeIds,
  visibleEntries,
} from './treeLogic';

function entry(
  id: number,
  parentId: number | null,
  sort: number,
  title = `n${id}`,
  nodeType = 'folder',
  depth = 0,
): TreeEntryDto {
  return {
    depth,
    node: {
      id,
      uid: `uid-${id}`,
      parent_id: parentId,
      node_type: nodeType,
      title,
      icon: null,
      sort,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
      deleted: false,
    },
  };
}

// A
// ├── B
// │   └── D
// └── C
const entries: TreeEntryDto[] = [
  entry(1, null, 0, 'A'),
  entry(2, 1, 0, 'B'),
  entry(4, 2, 0, 'D'),
  entry(3, 1, 1, 'C'),
];

describe('childrenOf / sortEntries', () => {
  it('returns sorted direct children only', () => {
    expect(childrenOf(entries, 1).map((e) => e.node.id)).toEqual([2, 3]);
    expect(childrenOf(entries, 2).map((e) => e.node.id)).toEqual([4]);
    expect(childrenOf(entries, 99)).toEqual([]);
  });

  it('orders roots by (sort, id) without mutating input', () => {
    const shuffled = [entry(7, null, 1), entry(6, null, 0)];
    expect(sortEntries(shuffled).map((e) => e.node.id)).toEqual([6, 7]);
    expect(shuffled.map((e) => e.node.id)).toEqual([7, 6]);
  });
});

describe('subtreeIds / isDescendant', () => {
  it('collects a root and all descendants depth-first', () => {
    expect(subtreeIds(entries, 1)).toEqual([1, 2, 4, 3]);
    expect(subtreeIds(entries, 5)).toEqual([5]);
  });

  it('detects ancestry including self', () => {
    expect(isDescendant(entries, 1, 4)).toBe(true);
    expect(isDescendant(entries, 1, 1)).toBe(true);
    expect(isDescendant(entries, 2, 1)).toBe(false);
    expect(isDescendant(entries, 4, 3)).toBe(false);
  });
});

describe('canMove', () => {
  it('never accepts a note as a parent', () => {
    const rows = [...entries, entry(5, null, 0, 'Leaf', 'note')];
    expect(canMove(rows, 2, 5)).toEqual({ ok: false, reason: 'not-folder' });
  });
  it('allows moving a folder to root', () => {
    expect(canMove(entries, 4, null)).toEqual({ ok: true });
  });

  it('rejects moving a note to root', () => {
    const rows = [...entries, entry(5, 2, 0, 'Leaf', 'note')];
    expect(canMove(rows, 5, null)).toEqual({ ok: false, reason: 'root-note' });
  });

  it('rejects moving into itself', () => {
    expect(canMove(entries, 1, 1)).toEqual({ ok: false, reason: 'self' });
  });

  it('rejects moving into a descendant', () => {
    expect(canMove(entries, 1, 4)).toEqual({ ok: false, reason: 'descendant' });
  });

  it('allows moving into an unrelated branch', () => {
    expect(canMove(entries, 4, 3)).toEqual({ ok: true });
  });
});

describe('nextFolderTitle', () => {
  it('uses the plain default name when no sibling has it', () => {
    expect(nextFolderTitle(entries, null)).toBe(NEW_FOLDER_TITLE);
    expect(nextFolderTitle(entries, 1)).toBe(NEW_FOLDER_TITLE);
  });

  it('numbers repeated siblings like a file manager', () => {
    const siblings = [
      entry(10, null, 0, '新建文件夹'),
      entry(11, null, 1, '新建文件夹 (2)'),
      entry(12, null, 2, '其他'),
      entry(13, 1, 0, '新建文件夹', 'note'),
    ];
    expect(nextFolderTitle(siblings, null)).toBe('新建文件夹 (3)');
    expect(nextFolderTitle(siblings, 1)).toBe('新建文件夹');
  });

  it('skips a duplicate whose number is missing and ignores deleted rows', () => {
    const siblings = [
      entry(10, null, 0, '新建文件夹'),
      entry(11, null, 1, '新建文件夹 (3)'),
    ];
    expect(nextFolderTitle(siblings, null)).toBe('新建文件夹 (2)');
    const deleted = entry(10, null, 0, '新建文件夹');
    deleted.node.deleted = true;
    expect(nextFolderTitle([deleted], null)).toBe('新建文件夹');
  });
});

describe('nextSortFor', () => {
  it('appends after the largest sibling sort', () => {
    expect(nextSortFor(entries, 1)).toBe(2);
    expect(nextSortFor(entries, 2)).toBe(1);
    expect(nextSortFor(entries, 3)).toBe(0);
    expect(nextSortFor(entries, null)).toBe(1);
  });
});

describe('buildForest', () => {
  it('nests children under their parents', () => {
    const forest = buildForest(entries);
    expect(forest).toHaveLength(1);
    expect(forest[0].entry.node.id).toBe(1);
    expect(forest[0].children.map((node) => node.entry.node.id)).toEqual([2, 3]);
    const b = forest[0].children[0];
    expect(b.children.map((node) => node.entry.node.id)).toEqual([4]);
  });
});

describe('visibleEntries', () => {
  it('returns everything when nothing is collapsed', () => {
    expect(visibleEntries(entries, new Set()).map((e) => e.node.id)).toEqual([1, 2, 4, 3]);
  });

  it('hides descendants of a collapsed node', () => {
    expect(visibleEntries(entries, new Set([1])).map((e) => e.node.id)).toEqual([1]);
    expect(visibleEntries(entries, new Set([2])).map((e) => e.node.id)).toEqual([1, 2, 3]);
  });
});

describe('subtreeDragIds', () => {
  const tree = [
    entry(1, null, 0, 'A', 'folder', 0),
    entry(2, 1, 0, 'B', 'folder', 1),
    entry(4, 2, 0, 'D', 'note', 2),
    entry(3, 1, 1, 'C', 'note', 1),
    entry(5, null, 1, 'E', 'folder', 0),
    entry(6, 5, 0, 'F', 'note', 1),
  ];

  it('expands a dragged root to its whole visible subtree', () => {
    expect(subtreeDragIds(tree, [1])).toEqual([1, 2, 4, 3]);
    expect(subtreeDragIds(tree, [2])).toEqual([2, 4]);
    expect(subtreeDragIds(tree, [3])).toEqual([3]);
  });

  it('keeps several roots in tree order and stops each subtree at its depth', () => {
    expect(subtreeDragIds(tree, [2, 5])).toEqual([2, 4, 5, 6]);
    expect(subtreeDragIds(tree, [5, 1])).toEqual([1, 2, 4, 3, 5, 6]);
  });

  it('only includes rows that are visible', () => {
    const shown = visibleEntries(tree, new Set([1]));
    expect(subtreeDragIds(shown, [1])).toEqual([1]);
  });

  it('ignores roots that are not in the listing', () => {
    expect(subtreeDragIds(tree, [99])).toEqual([]);
  });
});

describe('reorderSiblings', () => {
  it('moves a sibling with its whole subtree', () => {
    const tree = [
      entry(1, null, 0, 'A', 'folder', 0),
      entry(2, 1, 0, 'B', 'folder', 1),
      entry(4, 2, 0, 'D', 'note', 2),
      entry(3, 1, 1, 'C', 'note', 1),
    ];
    const reordered = reorderSiblings(tree, 1, [3, 2]);
    expect(reordered.map((entry) => entry.node.id)).toEqual([1, 3, 2, 4]);
    expect(reordered[2].depth).toBe(1);
    expect(reordered[3].depth).toBe(2);
  });

  it('leaves other parents alone and keeps unknown ids out', () => {
    expect(
      reorderSiblings(entries, 2, [4, 99]).map((entry) => entry.node.id),
    ).toEqual([1, 2, 4, 3]);
    expect(
      reorderSiblings(entries, 1, [99]).map((entry) => entry.node.id),
    ).toEqual([1, 2, 4, 3]);
  });
});

describe('guideColumns', () => {
  it('continues an ancestor column only while it has rows below', () => {
    const tree = [
      entry(1, null, 0, 'A', 'folder', 0),
      entry(2, 1, 0, 'B', 'folder', 1),
      entry(4, 2, 0, 'D', 'note', 2),
      entry(3, 1, 1, 'C', 'note', 1),
    ];
    expect(guideColumns(tree).get(4)).toEqual([{ x: 9 }]);
    expect(guideColumns(tree).get(3)).toEqual([]);
    expect(guideColumns(tree).get(2)).toEqual([{ x: 9 }]);
  });

  it('draws the parent column for a deeper descendant', () => {
    const deep = [
      entry(1, null, 0, 'A', 'folder', 0),
      entry(2, 1, 0, 'B', 'folder', 1),
      entry(4, 2, 0, 'D', 'folder', 2),
      entry(5, 4, 0, 'E', 'note', 3),
      entry(3, 1, 1, 'C', 'note', 1),
    ];
    const columns = guideColumns(deep).get(5) ?? [];
    expect(columns.map((guide) => guide.x)).toEqual([9]);
  });
});
