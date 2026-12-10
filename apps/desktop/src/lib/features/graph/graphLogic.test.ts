// Unit tests for the graph data logic (N25): normalisation, degree sampling,
// focus neighbourhood and the ticker gate.

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_NODES,
  adjacencyOf,
  degreesOf,
  edgeFromBacklink,
  mapLimit,
  neighbourhood,
  normaliseGraph,
  sampleGraph,
  tickerShouldRun,
} from './graphLogic';
import type { GraphData } from './types';

function node(id: number, title = `笔记 ${id}`) {
  return { id, title, nodeType: 'note' };
}

function graphOf(nodeIds: number[], pairs: Array<[number, number]>): GraphData {
  return {
    nodes: nodeIds.map((id) => node(id)),
    edges: pairs.map(([source, target]) => ({ source, target })),
  };
}

describe('normaliseGraph', () => {
  it('dedupes nodes, drops self/unknown links and collapses opposite edges', () => {
    const graph = normaliseGraph({
      nodes: [node(3), node(1), node(1, '重复')],
      edges: [
        { source: 1, target: 3 },
        { source: 3, target: 1 },
        { source: 1, target: 1 },
        { source: 9, target: 1 },
      ],
    });
    expect(graph.nodes.map((item) => item.id)).toEqual([1, 3]);
    expect(graph.nodes[1].title).toBe('笔记 3');
    expect(graph.edges).toEqual([{ source: 1, target: 3 }]);
  });
});

describe('adjacency, degrees and neighbourhood', () => {
  const graph = graphOf([1, 2, 3, 4], [
    [1, 2],
    [1, 3],
    [2, 4],
  ]);

  it('builds an undirected adjacency map', () => {
    const adjacency = adjacencyOf(graph);
    expect([...(adjacency.get(1) ?? [])].sort()).toEqual([2, 3]);
    expect([...(adjacency.get(2) ?? [])].sort()).toEqual([1, 4]);
    expect([...(adjacency.get(4) ?? [])].sort()).toEqual([2]);
  });

  it('counts distinct neighbours per node', () => {
    const degrees = degreesOf(graph);
    expect(degrees.get(1)).toBe(2);
    expect(degrees.get(2)).toBe(2);
    expect(degrees.get(3)).toBe(1);
    expect(degrees.get(4)).toBe(1);
  });

  it('returns the focus note plus its one-hop neighbours only', () => {
    expect([...neighbourhood(graph, 1)].sort()).toEqual([1, 2, 3]);
    expect(neighbourhood(graph, null).size).toBe(0);
    expect(neighbourhood(graph, 99).size).toBe(0);
  });

  it('maps a backlink row to an incoming edge', () => {
    expect(edgeFromBacklink(7, { note_id: 4 })).toEqual({ source: 4, target: 7 });
  });
});

describe('sampleGraph', () => {
  it('returns the whole graph when it fits under the cap', () => {
    const sample = sampleGraph(graphOf([1, 2, 3], [[1, 2], [2, 3]]));
    expect(sample.sampled).toBe(false);
    expect(sample.nodes).toHaveLength(3);
    expect(sample.edges).toHaveLength(2);
    expect(sample.totalNodes).toBe(3);
  });

  it('caps at the default 2000 nodes and drops edges to dropped nodes', () => {
    expect(DEFAULT_MAX_NODES).toBe(2000);
    const ids = Array.from({ length: 2100 }, (_, index) => index + 1);
    const pairs: Array<[number, number]> = [];
    for (let index = 1; index < ids.length; index += 1) {
      pairs.push([ids[index - 1], ids[index]]);
    }
    const sample = sampleGraph(graphOf(ids, pairs));
    expect(sample.sampled).toBe(true);
    expect(sample.nodes).toHaveLength(2000);
    expect(sample.totalNodes).toBe(2100);
    const kept = new Set(sample.nodes.map((item) => item.id));
    expect(sample.edges.every((edge) => kept.has(edge.source) && kept.has(edge.target))).toBe(
      true,
    );
  });

  it('keeps the focus note and its neighbours ahead of higher-degree notes', () => {
    // 1..5 is a star around 0; 6..20 form a dense clique with much higher degree.
    const nodes = Array.from({ length: 21 }, (_, index) => index);
    const edges: Array<[number, number]> = [];
    for (let id = 1; id <= 5; id += 1) edges.push([0, id]);
    for (let a = 6; a <= 20; a += 1) {
      for (let b = a + 1; b <= 20; b += 1) edges.push([a, b]);
    }
    const sample = sampleGraph(graphOf(nodes, edges), { maxNodes: 6, focusId: 0 });
    const kept = sample.nodes.map((item) => item.id);
    expect(kept).toContain(0);
    for (let id = 1; id <= 5; id += 1) expect(kept).toContain(id);
    expect(sample.focusId).toBe(0);
    expect(sample.focusNeighbours).toEqual([1, 2, 3, 4, 5]);
    expect(kept).toHaveLength(6);
  });

  it('is deterministic and degree-ordered when there is no focus', () => {
    const graph = graphOf(
      [1, 2, 3, 4, 5, 6],
      [
        [1, 2],
        [1, 3],
        [1, 4],
        [2, 3],
        [5, 6],
      ],
    );
    const first = sampleGraph(graph, { maxNodes: 4 });
    const second = sampleGraph(graph, { maxNodes: 4 });
    expect(first.nodes.map((item) => item.id)).toEqual(second.nodes.map((item) => item.id));
    // 1 has degree 3, 2 and 3 have degree 2, so they fill the four slots.
    expect(first.nodes.map((item) => item.id)).toEqual([1, 2, 3, 4]);
  });

  it('never lets the focus note be squeezed out by its own neighbourhood', () => {
    // Focus 0 has 10 neighbours but the cap is 4: the focus note is kept
    // first, then as many neighbours as fit; the rest of the graph is not
    // drawn at all.
    const nodes = Array.from({ length: 40 }, (_, index) => index);
    const edges: Array<[number, number]> = [];
    for (let id = 1; id <= 10; id += 1) edges.push([0, id]);
    for (let a = 11; a <= 39; a += 1) {
      for (let b = a + 1; b <= 39; b += 1) edges.push([a, b]);
    }
    const sample = sampleGraph(graphOf(nodes, edges), { maxNodes: 4, focusId: 0 });
    expect(sample.focusId).toBe(0);
    expect(sample.nodes.map((item) => item.id)).toContain(0);
    expect(sample.nodes).toHaveLength(4);
    // Every kept node other than the focus is one of its neighbours.
    expect(sample.nodes.every((item) => item.id === 0 || item.id <= 10)).toBe(true);
    expect(sample.focusNeighbours.length).toBe(3);
  });

  it('keeps the focus note even when the cap is one', () => {
    const sample = sampleGraph(graphOf([1, 2, 3], [[1, 2], [1, 3]]), {
      maxNodes: 1,
      focusId: 2,
    });
    expect(sample.nodes.map((item) => item.id)).toEqual([2]);
    expect(sample.focusId).toBe(2);
    expect(sample.focusNeighbours).toEqual([]);
  });

  it('drops a focus note that is not in the graph', () => {
    const sample = sampleGraph(graphOf([1, 2], [[1, 2]]), { focusId: 42 });
    expect(sample.focusId).toBeNull();
    expect(sample.focusNeighbours).toEqual([]);
  });

  it('always keeps at least one node for a non-zero cap', () => {
    const sample = sampleGraph(graphOf([1, 2, 3], [[1, 2]]), { maxNodes: 0 });
    expect(sample.nodes).toHaveLength(1);
  });
});

describe('tickerShouldRun', () => {
  const idle = { hidden: false, offscreen: false, reducedMotion: false, settled: false };

  it('runs only while visible, onscreen, animated and unsettled', () => {
    expect(tickerShouldRun(idle)).toBe(true);
    expect(tickerShouldRun({ ...idle, hidden: true })).toBe(false);
    expect(tickerShouldRun({ ...idle, offscreen: true })).toBe(false);
    expect(tickerShouldRun({ ...idle, reducedMotion: true })).toBe(false);
    expect(tickerShouldRun({ ...idle, settled: true })).toBe(false);
  });
});

describe('mapLimit', () => {
  it('preserves input order and respects the concurrency limit', async () => {
    let active = 0;
    let peak = 0;
    const results = await mapLimit([1, 2, 3, 4, 5], 2, async (value) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return value * 2;
    });
    expect(results).toEqual([2, 4, 6, 8, 10]);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('handles an empty input without calling the task', async () => {
    let calls = 0;
    const results = await mapLimit([], 4, async () => {
      calls += 1;
      return 0;
    });
    expect(results).toEqual([]);
    expect(calls).toBe(0);
  });
});
