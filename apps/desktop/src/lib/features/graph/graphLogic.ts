// Pure graph logic for N25: normalise link data, sample by degree, focus the
// current note's neighbours, and gate the animation ticker.
//
// Nothing here imports Svelte or Tauri, so every branch is unit-tested directly.
// The Canvas host (`GraphView.svelte`) is a thin renderer over these helpers.

import type {
  GraphData,
  GraphEdge,
  GraphNode,
  GraphSample,
  SampleOptions,
  TickerState,
} from './types';

/** Default render cap: keep the graph readable and the first frame under 1 s. */
export const DEFAULT_MAX_NODES = 2000;

/** An undirected key, so `a -> b` and `b -> a` collapse to one edge. */
function edgeKey(source: number, target: number): string {
  return source < target ? `${source}:${target}` : `${target}:${source}`;
}

/**
 * Clean raw link data before building or sampling a graph.
 *
 * Nodes are de-duplicated by id (first title wins) and ordered by id. Edges to
 * unknown nodes and self-links are dropped, and duplicate/opposite edges are
 * collapsed. The result is deterministic, which keeps sampling and layout
 * reproducible in tests.
 */
export function normaliseGraph(data: GraphData): GraphData {
  const nodes: GraphNode[] = [];
  const seenNodes = new Set<number>();
  for (const node of data.nodes) {
    if (seenNodes.has(node.id)) continue;
    seenNodes.add(node.id);
    nodes.push(node);
  }
  nodes.sort((a, b) => a.id - b.id);

  const edges: GraphEdge[] = [];
  const seenEdges = new Set<string>();
  for (const edge of data.edges) {
    if (edge.source === edge.target) continue;
    if (!seenNodes.has(edge.source) || !seenNodes.has(edge.target)) continue;
    const key = edgeKey(edge.source, edge.target);
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    edges.push({ source: edge.source, target: edge.target });
  }
  edges.sort((a, b) => a.source - b.source || a.target - b.target);

  return { nodes, edges };
}

/** Undirected adjacency: every node maps to the set of notes it touches. */
export function adjacencyOf(data: GraphData): Map<number, Set<number>> {
  const adjacency = new Map<number, Set<number>>();
  for (const node of data.nodes) {
    adjacency.set(node.id, new Set());
  }
  for (const edge of data.edges) {
    const source = adjacency.get(edge.source);
    const target = adjacency.get(edge.target);
    if (!source || !target) continue;
    source.add(edge.target);
    target.add(edge.source);
  }
  return adjacency;
}

/** Number of distinct direct neighbours per node. */
export function degreesOf(data: GraphData): Map<number, number> {
  const degrees = new Map<number, number>();
  for (const [id, neighbours] of adjacencyOf(data)) {
    degrees.set(id, neighbours.size);
  }
  return degrees;
}

/**
 * The focus note and its one-hop neighbourhood.
 *
 * Returns an empty set when the note is not part of the graph, so callers can
 * treat "no focus" and "focus missing" the same way.
 */
export function neighbourhood(data: GraphData, focusId: number | null | undefined): Set<number> {
  const result = new Set<number>();
  if (focusId === null || focusId === undefined) return result;
  const adjacency = adjacencyOf(data);
  const neighbours = adjacency.get(focusId);
  if (!neighbours) return result;
  result.add(focusId);
  for (const id of neighbours) result.add(id);
  return result;
}

/**
 * Map one N17 backlink row to a graph edge.
 *
 * Kept for the per-note backlink panel; the graph loader now consumes the bulk
 * `list_links` rows directly.
 */
export function edgeFromBacklink(
  targetId: number,
  row: { note_id: number },
): GraphEdge {
  return { source: row.note_id, target: targetId };
}

/**
 * Degree-based sampling with a hard node cap.
 *
 * The focus note is retained first — always, even when its neighbourhood alone
 * exceeds the cap — then its direct neighbours (highest degree first), then the
 * highest-degree notes fill the remaining budget (ties broken by id, so the
 * result is deterministic). Edges whose endpoints did not survive are dropped.
 *
 * The cap is therefore a target, not a hard invariant: when the focus note has
 * more neighbours than the budget, the focus note and as many neighbours as
 * fit are kept, and the rest of the graph is not drawn.
 */
export function sampleGraph(data: GraphData, options: SampleOptions = {}): GraphSample {
  const graph = normaliseGraph(data);
  const limit = Math.max(1, Math.floor(options.maxNodes ?? DEFAULT_MAX_NODES));
  const focusId = options.focusId ?? null;
  const adjacency = adjacencyOf(graph);
  const degrees = degreesOf(graph);

  const focusPresent = focusId !== null && adjacency.has(focusId);
  const focusNeighbourhood = focusPresent ? neighbourhood(graph, focusId) : new Set<number>();
  const focusIdKept = focusPresent ? focusId : null;

  let kept = graph.nodes;
  let sampled = false;
  if (graph.nodes.length > limit) {
    sampled = true;
    const keep = new Set<number>();
    // The focus note is never squeezed out by its own neighbourhood.
    if (focusPresent && focusId !== null) keep.add(focusId);
    // Then its neighbours, highest degree first.
    const reserved = [...focusNeighbourhood]
      .filter((id) => id !== focusId)
      .sort((a, b) => (degrees.get(b) ?? 0) - (degrees.get(a) ?? 0) || a - b);
    for (const id of reserved) {
      if (keep.size >= limit) break;
      keep.add(id);
    }
    const rest = graph.nodes
      .filter((node) => !keep.has(node.id))
      .sort((a, b) => (degrees.get(b.id) ?? 0) - (degrees.get(a.id) ?? 0) || a.id - b.id);
    for (const node of rest) {
      if (keep.size >= limit) break;
      keep.add(node.id);
    }
    kept = graph.nodes.filter((node) => keep.has(node.id));
  }

  const keptIds = new Set(kept.map((node) => node.id));
  const edges = graph.edges.filter(
    (edge) => keptIds.has(edge.source) && keptIds.has(edge.target),
  );

  const focusNeighbours = focusPresent
    ? [...(adjacency.get(focusId) ?? [])].filter((id) => id !== focusId && keptIds.has(id))
    : [];
  focusNeighbours.sort((a, b) => a - b);

  return {
    nodes: kept,
    edges,
    totalNodes: graph.nodes.length,
    totalEdges: graph.edges.length,
    sampled,
    focusId: focusIdKept !== null && keptIds.has(focusIdKept) ? focusIdKept : null,
    focusNeighbours,
  };
}

/**
 * Whether the animation ticker may run this frame.
 *
 * A hidden page, an offscreen canvas, reduced-motion and a settled simulation
 * all stop it, so an idle vault does not burn CPU.
 */
export function tickerShouldRun(state: TickerState): boolean {
  return !state.hidden && !state.offscreen && !state.reducedMotion && !state.settled;
}

/**
 * Run `task` over `items` with at most `limit` concurrent calls, preserving
 * input order in the result. Used to fan out the per-note backlink reads.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;
  const concurrency = Math.max(1, Math.min(Math.floor(limit), items.length));
  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await task(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}
