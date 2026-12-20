import { describe, expect, it } from 'vitest';

import type { NodeDto, TreeEntryDto } from '../../ipc/bindings';
import { presenceByRow, type PresencePeerLike } from './presenceMap';

function node(
  id: number,
  parentId: number | null,
  nodeType: string,
  title: string,
  extra: Partial<NodeDto> = {},
): NodeDto {
  return {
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
    ...extra,
  };
}

function entry(id: number, parentId: number | null, nodeType: string, title: string, depth = 0, extra: Partial<NodeDto> = {}): TreeEntryDto {
  return { node: node(id, parentId, nodeType, title, extra), depth };
}

function peer(noteUid: string, overrides: Partial<PresencePeerLike> = {}): PresencePeerLike {
  return {
    clientId: 10,
    noteUid,
    name: 'alice@example.com',
    device: '浏览器',
    color: '#0091ff',
    ...overrides,
  };
}

const tree: TreeEntryDto[] = [
  entry(1, null, 'folder', '工作'),
  entry(2, 1, 'folder', '项目', 1),
  entry(3, 2, 'note', '计划', 2),
  entry(4, 1, 'note', '周报', 1),
  entry(5, null, 'folder', '归档'),
  entry(6, 5, 'note', '旧稿', 1),
  entry(7, null, 'note', '根笔记'),
];

describe('presenceByRow in tree mode', () => {
  it('marks the note row itself when the note is visible', () => {
    const map = presenceByRow(tree, [peer('uid-3')], {
      browseMode: 'tree',
      collapsed: new Set(),
      currentDir: null,
    });
    expect([...map.keys()]).toEqual([3]);
    expect(map.get(3)).toMatchObject({ color: '#0091ff', aggregated: false });
    expect(map.get(3)!.peers[0]).toMatchObject({ clientId: 10, noteUid: 'uid-3', noteTitle: '计划' });
  });

  it('aggregates hidden descendants onto the topmost collapsed ancestor', () => {
    // Only the inner folder collapsed: its marker carries the hidden note.
    const inner = presenceByRow(tree, [peer('uid-3')], {
      browseMode: 'tree',
      collapsed: new Set([2]),
      currentDir: null,
    });
    expect([...inner.keys()]).toEqual([2]);
    expect(inner.get(2)!.aggregated).toBe(true);
    expect(inner.get(2)!.peers[0].noteTitle).toBe('计划');

    // Both ancestors collapsed: the outer folder is the visible row.
    const outer = presenceByRow(tree, [peer('uid-3')], {
      browseMode: 'tree',
      collapsed: new Set([1, 2]),
      currentDir: null,
    });
    expect([...outer.keys()]).toEqual([1]);
    expect(outer.get(1)!.aggregated).toBe(true);

    // Expanding the outer folder drops the marker down to the still-collapsed
    // inner folder (not directly onto the hidden note).
    const stepped = presenceByRow(tree, [peer('uid-3')], {
      browseMode: 'tree',
      collapsed: new Set([2]),
      currentDir: null,
    });
    expect([...stepped.keys()]).toEqual([2]);
  });

  it('combines multiple peers on one folder row sorted by client id', () => {
    const map = presenceByRow(
      tree,
      [
        peer('uid-6', { clientId: 30, color: '#e5484d', name: 'carol@example.com' }),
        peer('uid-3', { clientId: 12, color: '#46a758', name: 'bob@example.com' }),
        peer('uid-4', { clientId: 18, color: '#6e56cf', name: 'dave@example.com' }),
      ],
      { browseMode: 'tree', collapsed: new Set([1, 5]), currentDir: null },
    );
    const work = map.get(1)!;
    expect(work.aggregated).toBe(true);
    expect(work.peers.map((item) => item.clientId)).toEqual([12, 18]);
    expect(work.color).toBe('#46a758');
    expect(work.peers.map((item) => item.noteTitle)).toEqual(['计划', '周报']);
    expect(map.get(5)!.peers.map((item) => item.noteTitle)).toEqual(['旧稿']);
  });

  it('ignores peers on deleted or missing notes and empty uids', () => {
    const withDeleted: TreeEntryDto[] = [
      ...tree,
      entry(8, 1, 'note', '已删除', 1, { deleted: true }),
    ];
    const map = presenceByRow(
      withDeleted,
      [peer('uid-8'), peer('uid-missing'), peer('   ', { clientId: 2 })],
      { browseMode: 'tree', collapsed: new Set(), currentDir: null },
    );
    expect(map.size).toBe(0);
    expect(presenceByRow(tree, [], { browseMode: 'tree', collapsed: new Set(), currentDir: null }).size).toBe(0);
  });
});

describe('presenceByRow in directory mode', () => {
  it('marks direct notes and aggregates notes inside listed folders', () => {
    const map = presenceByRow(
      tree,
      [
        peer('uid-7', { clientId: 11, color: '#0091ff' }),
        peer('uid-3', { clientId: 12, color: '#46a758' }),
        peer('uid-6', { clientId: 13, color: '#e5484d' }),
      ],
      { browseMode: 'directory', collapsed: new Set(), currentDir: null },
    );
    // Root lists folders 工作/归档 and note 根笔记.
    expect(map.get(7)).toMatchObject({ aggregated: false, color: '#0091ff' });
    expect(map.get(1)!.aggregated).toBe(true);
    expect(map.get(1)!.peers.map((item) => item.noteTitle)).toEqual(['计划']);
    expect(map.get(5)!.aggregated).toBe(true);
    expect(map.get(5)!.peers.map((item) => item.noteTitle)).toEqual(['旧稿']);
    expect(map.has(3)).toBe(false);
  });

  it('inside an opened folder marks direct notes and aggregates deeper subfolders', () => {
    const deep: TreeEntryDto[] = [
      entry(1, null, 'folder', '工作'),
      entry(2, 1, 'folder', '项目', 1),
      entry(3, 2, 'note', '计划', 2),
      entry(4, 1, 'note', '周报', 1),
    ];
    const map = presenceByRow(
      deep,
      [
        peer('uid-4', { clientId: 21, color: '#46a758' }),
        peer('uid-3', { clientId: 22, color: '#e5484d' }),
      ],
      { browseMode: 'directory', collapsed: new Set(), currentDir: 1 },
    );
    expect(map.get(4)).toMatchObject({ aggregated: false, color: '#46a758' });
    expect(map.get(2)!.aggregated).toBe(true);
    expect(map.get(2)!.peers[0]).toMatchObject({ clientId: 22, noteTitle: '计划' });
    expect(map.has(3)).toBe(false);
    expect(map.has(1)).toBe(false);
  });

  it('hides markers for notes outside the current directory subtree', () => {
    const map = presenceByRow(tree, [peer('uid-7'), peer('uid-3')], {
      browseMode: 'directory',
      collapsed: new Set(),
      currentDir: 5,
    });
    expect(map.size).toBe(0);
  });

  it('does not treat a note with a missing parent as a root child', () => {
    const orphan: TreeEntryDto[] = [entry(9, 999, 'note', '孤儿')];
    const map = presenceByRow(orphan, [peer('uid-9')], {
      browseMode: 'directory',
      collapsed: new Set(),
      currentDir: null,
    });
    expect(map.size).toBe(0);
  });
});
