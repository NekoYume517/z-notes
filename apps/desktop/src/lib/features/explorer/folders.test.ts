import { describe, expect, it } from 'vitest';

import type { TreeEntryDto } from '../../ipc/bindings';
import {
  DEFAULT_FOLDER_TITLE,
  findDefaultFolder,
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
