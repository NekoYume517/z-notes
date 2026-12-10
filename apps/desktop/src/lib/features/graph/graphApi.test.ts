// Unit tests for the links-data reader (N25): the bulk two-call load, abort,
// per-path caching, progress throttling and the sampled load.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listTree: vi.fn(),
  listLinks: vi.fn(),
}));
const { listTree, listLinks } = mocks;

vi.mock('../../ipc/bindings', () => ({
  commands: { listTree: mocks.listTree, listLinks: mocks.listLinks },
}));

import {
  clearGraphCache,
  createGraphApi,
  createProgressThrottle,
  loadGraph,
  refreshGraph,
  type GraphApi,
} from './graphApi';
import type { LinkEdgeDto } from '../../ipc/bindings';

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

function edge(src: number, dst: number): LinkEdgeDto {
  return { src_node_id: src, dst_node_id: dst };
}

beforeEach(() => {
  listTree.mockReset();
  listLinks.mockReset();
  clearGraphCache();
});

afterEach(() => {
  clearGraphCache();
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
  it('reads every edge with a single list_links call', async () => {
    listLinks.mockResolvedValue(ok([edge(2, 1), edge(3, 2), edge(3, 1)]));
    const edges = await createGraphApi().listEdges('/vault.db');
    expect(listLinks).toHaveBeenCalledTimes(1);
    expect(edges).toEqual([
      { source: 2, target: 1 },
      { source: 3, target: 2 },
      { source: 3, target: 1 },
    ]);
  });

  it('drops self links and collapses the same note pair', async () => {
    listLinks.mockResolvedValue(ok([edge(4, 4), edge(5, 6), edge(6, 5)]));
    const edges = await createGraphApi().listEdges('/vault.db');
    expect(edges).toEqual([{ source: 5, target: 6 }]);
  });

  it('stops before the IPC call when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      createGraphApi().listEdges('/vault.db', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(listLinks).not.toHaveBeenCalled();
  });

  it('throws an AbortError when aborted while the IPC call is in flight', async () => {
    const controller = new AbortController();
    listLinks.mockImplementation(async () => {
      controller.abort();
      return ok([edge(1, 2)]);
    });
    await expect(
      createGraphApi().listEdges('/vault.db', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('createProgressThrottle', () => {
  it('emits the first report, then at most once per 100 items, and the final count', () => {
    const emitted: Array<[number, number]> = [];
    let clock = 0;
    const throttle = createProgressThrottle((done, total) => emitted.push([done, total]), {
      now: () => clock,
    });
    for (let done = 0; done <= 250; done += 1) throttle.report(done, 250);
    // The first report is not delayed, then every 100 items.
    expect(emitted).toEqual([
      [0, 250],
      [100, 250],
      [200, 250],
    ]);
    throttle.flush(250, 250);
    expect(emitted).toEqual([
      [0, 250],
      [100, 250],
      [200, 250],
      [250, 250],
    ]);
  });

  it('also emits when 100 ms pass, even below 100 items', () => {
    const emitted: number[] = [];
    let clock = 0;
    const throttle = createProgressThrottle((done) => emitted.push(done), { now: () => clock });
    throttle.report(1, 10);
    clock = 99;
    throttle.report(2, 10);
    expect(emitted).toEqual([1]);
    clock = 150;
    throttle.report(3, 10);
    expect(emitted).toEqual([1, 3]);
  });

  it('does nothing without a callback', () => {
    const throttle = createProgressThrottle(undefined);
    expect(() => {
      throttle.report(1, 2);
      throttle.flush(2, 2);
    }).not.toThrow();
  });
});

describe('loadGraph', () => {
  const nodes = [
    { id: 1, title: '甲', nodeType: 'note' },
    { id: 2, title: '乙', nodeType: 'note' },
    { id: 3, title: '丙', nodeType: 'note' },
  ];

  const fakeApi = (edges: GraphApi['listEdges'], nodeCalls?: () => void): GraphApi => ({
    listNodes: async () => {
      nodeCalls?.();
      return nodes;
    },
    listEdges: edges,
  });

  it('makes exactly two backend reads for a whole vault', async () => {
    let nodeReads = 0;
    let edgeReads = 0;
    const api = fakeApi(
      async () => {
        edgeReads += 1;
        return [{ source: 1, target: 2 }];
      },
      () => {
        nodeReads += 1;
      },
    );
    const loaded = await loadGraph('/vault.db', api);
    expect(nodeReads).toBe(1);
    expect(edgeReads).toBe(1);
    expect(loaded.sample.nodes).toHaveLength(3);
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

  it('serves a repeat load from cache and re-reads only on refresh', async () => {
    let nodeReads = 0;
    const api = fakeApi(async () => [], () => {
      nodeReads += 1;
    });
    await loadGraph('/vault.db', api);
    await loadGraph('/vault.db', api);
    expect(nodeReads).toBe(1);

    await refreshGraph('/vault.db', api);
    expect(nodeReads).toBe(2);
  });

  it('keeps caches per database path', async () => {
    let nodeReads = 0;
    const api = fakeApi(async () => [], () => {
      nodeReads += 1;
    });
    await loadGraph('/a.db', api);
    await loadGraph('/b.db', api);
    await loadGraph('/a.db', api);
    expect(nodeReads).toBe(2);
  });

  it('rejects with AbortError without caching a cancelled load', async () => {
    const controller = new AbortController();
    let nodeReads = 0;
    const api = fakeApi(async () => [], () => {
      nodeReads += 1;
    });
    controller.abort();
    await expect(
      loadGraph('/vault.db', api, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(nodeReads).toBe(0);

    await loadGraph('/vault.db', api);
    expect(nodeReads).toBe(1);
  });
});
