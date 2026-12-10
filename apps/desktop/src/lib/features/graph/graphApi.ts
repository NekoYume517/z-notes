// Reads the `links` data for the graph view (N25).
//
// The backend exposes resolved wiki links one note at a time:
// `list_backlinks(noteId)` returns the notes that link *to* `noteId`. Fanning
// that out over the tree therefore yields every resolved edge exactly once
// (deduplicated by note pair), which is what the graph consumes.
//
// The `GraphApi` seam keeps that choice out of the view: tests, and a future
// bulk `list_links` command, can substitute a cheaper implementation without
// touching `GraphView.svelte`.

import { commands } from '../../ipc/bindings';
import type { AppError } from '../../ipc/bindings';
import { edgeFromBacklink, mapLimit, normaliseGraph, sampleGraph } from './graphLogic';
import type { GraphData, GraphEdge, GraphNode, GraphSample } from './types';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

export interface GraphEdgeLoadOptions {
  /** Concurrent backlink reads. Defaults to 8. */
  concurrency?: number;
  /** Called after each note's links have been read. */
  onProgress?: (done: number, total: number) => void;
}

/** Every backend call the graph needs, typed so a fake can replace it. */
export interface GraphApi {
  /** List the vault's notes (folders are filtered out). */
  listNodes(dbPath: string): Promise<GraphNode[]>;
  /** List every resolved edge into each of `nodeIds`. */
  listEdges(
    dbPath: string,
    nodeIds: readonly number[],
    options?: GraphEdgeLoadOptions,
  ): Promise<GraphEdge[]>;
}

/** Build a `GraphApi` over the generated Tauri commands. */
export function createGraphApi(): GraphApi {
  return {
    async listNodes(dbPath) {
      const entries = unwrap(await commands.listTree(dbPath));
      return entries
        .filter((entry) => entry.node.node_type === 'note' && !entry.node.deleted)
        .map((entry) => ({
          id: entry.node.id,
          title: entry.node.title,
          nodeType: entry.node.node_type,
        }));
    },

    async listEdges(dbPath, nodeIds, options = {}) {
      const edges: GraphEdge[] = [];
      const seen = new Set<string>();
      let done = 0;
      await mapLimit(nodeIds, options.concurrency ?? 8, async (targetId) => {
        const rows = unwrap(await commands.listBacklinks(dbPath, targetId));
        for (const row of rows) {
          if (row.note_id === targetId) continue;
          const edge = edgeFromBacklink(targetId, row);
          const key =
            row.note_id < targetId ? `${row.note_id}:${targetId}` : `${targetId}:${row.note_id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          edges.push(edge);
        }
        done += 1;
        options.onProgress?.(done, nodeIds.length);
      });
      return edges;
    },
  };
}

/** Default API wired to the real Tauri commands. */
export const graphApi: GraphApi = createGraphApi();

export interface LoadGraphOptions {
  /** Render cap handed to the degree sampler. Defaults to 2000. */
  maxNodes?: number;
  /** Current note; kept together with its direct neighbours. */
  focusId?: number | null;
  /** Concurrent backlink reads. */
  concurrency?: number;
  /** Progress for the loading state. */
  onProgress?: (done: number, total: number) => void;
}

export interface LoadedGraph {
  /** The complete normalised graph, kept so focus changes re-sample cheaply. */
  graph: GraphData;
  /** The sampled view for the requested cap and focus note. */
  sample: GraphSample;
}

/** Read links data, normalise it and sample the initial view. */
export async function loadGraph(
  dbPath: string,
  api: GraphApi = graphApi,
  options: LoadGraphOptions = {},
): Promise<LoadedGraph> {
  const nodes = await api.listNodes(dbPath);
  const edges = await api.listEdges(
    dbPath,
    nodes.map((node) => node.id),
    { concurrency: options.concurrency, onProgress: options.onProgress },
  );
  const graph = normaliseGraph({ nodes, edges });
  return {
    graph,
    sample: sampleGraph(graph, { maxNodes: options.maxNodes, focusId: options.focusId }),
  };
}
