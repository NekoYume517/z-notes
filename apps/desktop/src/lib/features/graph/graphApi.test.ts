// Unit tests for the links-data reader (N25): backlink fan-out, edge dedupe,
// note filtering and the sampled load.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listTree: vi.fn(),
  listBacklinks: vi.fn(),
}));
const { listTree, listBacklinks } = mocks;

vi.mock('../../ipc/bindings', () => ({
  commands: { listTree: mocks.listTree, listBacklinks: mocks.listBacklinks },
}));

import { createGraphApi, loadGraph, type GraphApi } from './graphApi';
import type { BacklinkDto } from '../../ipc/bindings';

function ok<T>(data: T) {
  return { status: 'ok' as const, data };
}

function treeEntry(id: number, title: string, nodeType = 'note', deleted = false) {
  return {
    node: {
      id,
      uid: `uid-${id}`,
      parent_id: null,
      node_type: nodeType,
      title,
      icon: null,
      sort: id,
      created_at: '',
      updated_at: '',
      deleted,
    },
    depth: 0,
  };
}

function backlink(noteId: number, target: string): BacklinkDto {
  return { note_id: noteId, note_title: `笔记 ${noteId}`, target };
}

beforeEach(() => {
  listTree.mockReset();
  listBacklinks.mockReset();
});

describe('createGraphApi.listNodes', () => {
  it('keeps live notes and drops folders and deleted rows', async () => {
    listTree.mockResolvedValue(
      ok([
        treeEntry(1, '甲'),
        treeEntry(2, '文件夹', 'folder'),
        treeEntry(3, '乙', 'note', true),
      ]),
    );
    const nodes = await createGraphApi().listNodes('/vault.db');
    expect(nodes).toEqual([{ id: 1, title: '甲', nodeType: 'note' }]);
  });

  it('throws the backend error message', async () => {
    listTree.mockResolvedValue({
      status: 'error',
      error: { code: 'IO', message: '库打不开' },
    });
    await expect(createGraphApi().listNodes('/vault.db')).rejects.toThrow('库打不开');
  });
});

describe('createGraphApi.listEdges', () => {
  it('turns backlinks into source -> target edges and dedupes note pairs', async () => {
    listBacklinks.mockImplementation(async (_db: string, targetId: number) => {
      if (targetId === 1) return ok([backlink(2, '甲')]);
      if (targetId === 2) return ok([backlink(1, '乙'), backlink(3, '乙')]);
      return ok([backlink(2, '丙')]);
    });
    const edges = await createGraphApi().listEdges('/vault.db', [1, 2, 3]);
    const sorted = [...edges].sort(
      (a, b) => a.source - b.source || a.target - b.target,
    );
    // 2 -> 1 appears from note 1's backlinks and again as 1 -> 2 from note 2's,
    // but the note pair is stored once.
    expect(sorted).toEqual([
      { source: 2, target: 1 },
      { source: 3, target: 2 },
    ]);
  });

  it('ignores self links and reports progress per note', async () => {
    listBacklinks.mockImplementation(async (_db: string, targetId: number) =>
      ok([backlink(targetId, '自指'), backlink(9, '别的')]),
    );
    const progress: Array<[number, number]> = [];
    const edges = await createGraphApi().listEdges('/vault.db', [4, 5], {
      concurrency: 1,
      onProgress: (done, total) => progress.push([done, total]),
    });
    expect([...edges].sort((a, b) => a.target - b.target)).toEqual([
      { source: 9, target: 4 },
      { source: 9, target: 5 },
    ]);
    expect(progress).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });
});

describe('loadGraph', () => {
  const fakeApi = (edges: GraphApi['listEdges']): GraphApi => ({
    listNodes: async () => [
      { id: 1, title: '甲', nodeType: 'note' },
      { id: 2, title: '乙', nodeType: 'note' },
      { id: 3, title: '丙', nodeType: 'note' },
    ],
    listEdges: edges,
  });

  it('normalises the links data and samples around the focus note', async () => {
    const api = fakeApi(async () => [
      { source: 1, target: 2 },
      { source: 2, target: 1 },
      { source: 2, target: 3 },
    ]);
    const loaded = await loadGraph('/vault.db', api, { maxNodes: 2, focusId: 3 });
    expect(loaded.graph.edges).toEqual([
      { source: 1, target: 2 },
      { source: 2, target: 3 },
    ]);
    expect(loaded.sample.nodes.map((node) => node.id)).toEqual([2, 3]);
    expect(loaded.sample.focusId).toBe(3);
    expect(loaded.sample.focusNeighbours).toEqual([2]);
  });

  it('reads every note when the graph fits under the cap', async () => {
    const calls: number[][] = [];
    const api = fakeApi(async (_db, ids) => {
      calls.push([...ids]);
      return [{ source: 1, target: 2 }];
    });
    const loaded = await loadGraph('/vault.db', api);
    expect(calls).toEqual([[1, 2, 3]]);
    expect(loaded.sample.nodes).toHaveLength(3);
    expect(loaded.sample.sampled).toBe(false);
  });
});
