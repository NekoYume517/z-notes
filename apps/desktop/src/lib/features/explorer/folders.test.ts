import { describe, expect, it } from 'vitest';

import type { TreeEntryDto } from '../../ipc/bindings';
import {
  DEFAULT_FOLDER_TITLE,
  childFolderCrumbs,
  findDefaultFolder,
  folderChainPath,
  folderOutline,
  folderPath,
  visibleFolderOptions,
} from './folders';

function entry(
  id: number,
  parentId: number | null,
  nodeType: string,
  title: string,
  depth = 0,
  deleted = false,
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
      sort: id,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
      deleted,
    },
  };
}

const tree: TreeEntryDto[] = [
  entry(1, null, 'folder', '默认'),
  entry(2, 1, 'note', '根笔记', 1),
  entry(3, null, 'folder', '工作'),
  entry(4, 3, 'folder', '论文', 1),
  entry(5, 4, 'note', '开题', 2),
  entry(6, 1, 'folder', '默认', 1),
  entry(7, null, 'folder', '默认', 0, true),
];

describe('findDefaultFolder', () => {
  it('finds the live root folder titled 默认', () => {
    expect(findDefaultFolder(tree)?.id).toBe(1);
    expect(DEFAULT_FOLDER_TITLE).toBe('默认');
  });

  it('ignores nested, deleted and note rows with the same title', () => {
    const withoutRoot = tree.filter(
      ({ node }) => !(node.id === 1),
    );
    expect(findDefaultFolder(withoutRoot)).toBeNull();
    const titledNote = [entry(9, null, 'note', '默认')];
    expect(findDefaultFolder(titledNote)).toBeNull();
  });
});

describe('folderOutline', () => {
  it('lists only folders depth-first with parent and child flags', () => {
    const options = folderOutline(tree);
    expect(options).toEqual([
      { id: 1, title: '默认', depth: 0, parentId: null, hasChildren: true },
      { id: 6, title: '默认', depth: 1, parentId: 1, hasChildren: false },
      { id: 3, title: '工作', depth: 0, parentId: null, hasChildren: true },
      { id: 4, title: '论文', depth: 1, parentId: 3, hasChildren: false },
    ]);
  });

  it('hides rows beneath collapsed folders', () => {
    const options = folderOutline(tree);
    expect(visibleFolderOptions(options, new Set([3])).map((o) => o.id)).toEqual([1, 6, 3]);
    expect(visibleFolderOptions(options, new Set([1, 3])).map((o) => o.id)).toEqual([1, 3]);
  });
});

describe('folderPath', () => {
  it('builds a readable path from the root', () => {
    expect(folderPath(tree, 6)).toBe('根目录 / 默认 / 默认');
    expect(folderPath(tree, 4)).toBe('根目录 / 工作 / 论文');
    expect(folderPath(tree, null)).toBe('根目录');
  });
});

describe('folderChainPath', () => {
  const chainTree: TreeEntryDto[] = [
    ...tree,
    entry(10, null, 'folder', '日记'),
    entry(11, 10, 'folder', '2026年'),
    entry(12, 11, 'folder', '12月'),
    entry(13, 12, 'note', '12.14', 3),
    entry(14, 10, 'folder', '   '),
  ];

  it('joins top-level folder to leaf with spaced slashes and no root prefix', () => {
    expect(folderChainPath(chainTree, 12)).toBe('日记 / 2026年 / 12月');
    expect(folderChainPath(chainTree, 4)).toBe('工作 / 论文');
    expect(folderChainPath(chainTree, 1)).toBe('默认');
  });

  it('uses 未命名 for blank folder titles', () => {
    expect(folderChainPath(chainTree, 14)).toBe('日记 / 未命名');
  });

  it('returns an empty string for the root, missing ids and cycles', () => {
    expect(folderChainPath(chainTree, null)).toBe('');
    expect(folderChainPath(chainTree, 999)).toBe('');
    const cyclic = [entry(1, 2, 'folder', 'A'), entry(2, 1, 'folder', 'B')];
    expect(folderChainPath(cyclic, 1)).toBe('B / A');
  });
});

describe('childFolderCrumbs', () => {
  it('lists live top-level folders with blank titles falling back to 未命名', () => {
    const withBlank = [...tree, entry(30, null, 'folder', '   ')];
    expect(childFolderCrumbs(withBlank, null)).toEqual([
      { id: 1, title: '默认' },
      { id: 3, title: '工作' },
      { id: 30, title: '未命名' },
    ]);
  });

  it('lists direct child folders only, sorted by (sort, id) and never notes', () => {
    expect(childFolderCrumbs(tree, 1)).toEqual([{ id: 6, title: '默认' }]);
    const withOrder: TreeEntryDto[] = [
      { ...entry(50, 3, 'folder', '后'), node: { ...entry(50, 3, 'folder', '后').node, sort: 5 } },
      { ...entry(51, 3, 'folder', '先'), node: { ...entry(51, 3, 'folder', '先').node, sort: 1 } },
      entry(52, 3, 'note', '笔记', 1),
      entry(53, 9, 'folder', '别处', 1),
    ];
    expect(childFolderCrumbs(withOrder, 3)).toEqual([
      { id: 51, title: '先' },
      { id: 50, title: '后' },
    ]);
  });
});
