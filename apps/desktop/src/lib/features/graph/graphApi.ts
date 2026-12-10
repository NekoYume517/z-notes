// Reads the `links` data for the graph view (N25).
//
// Two IPC calls, no matter how large the vault: `list_tree` for the notes and a
// single `list_links` for every resolved note-to-note edge. The first cut
// fanned `list_backlinks` out over every note, which cost one synchronous
// invoke — each reopening and migrating the database — per note and blocked
// the main thread for tens of seconds on a 10k-note vault.
//
// `GraphApi` stays an injectable seam so tests (and hosts) can substitute a
// cheaper reader. `loadGraph` caches the normalised graph per database path;
// `clearGraphCache`/`refreshGraph` force a re-read.

import { commands } from '../../ipc/bindings';
import type { AppError } from '../../ipc/bindings';
import { normaliseGraph, sampleGraph } from './graphLogic';
import type { GraphData, GraphEdge, GraphNode, GraphSample } from './types';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

/** The error a cancelled load throws; hosts should swallow it. */
export function abortError(): DOMException {
  return new DOMException('graph load aborted', 'AbortError');
}

/** Throw the cancellation error once `signal` has fired. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

/** Whether `error` came from a cancelled load rather than a backend failure. */
export function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/** Progress throttle knobs, exposed so tests need no wall clock. */
export interface ProgressThrottleOptions {
  /** Emit at least every this many items. Defaults to 100. */
  every?: number;
  /** Emit at least this often (ms). Defaults to 100. */
  intervalMs?: number;
  /** Clock injection. Defaults to `Date.now`. */
  now?: () => number;
}

/** Coalesce high-frequency progress reports into at most one per window. */
export interface ProgressThrottle {
  /** Report progress; emits only when the 100-item or 100-ms window closes. */
  report(done: number, total: number): void;
  /** Emit the final value if it was not emitted yet. */
  flush(done: number, total: number): void;
}

/**
 * Build a throttled progress emitter.
 *
 * With a 10k-edge payload an unthrottled callback would schedule 10k state
 * updates; this merges them into one per 100 items or 100 ms, whichever comes
 * first, and always delivers the final count.
 */
export function createProgressThrottle(
  report: ((done: number, total: number) => void) | undefined,
  options: ProgressThrottleOptions = {},
): ProgressThrottle {
  const every = Math.max(1, Math.floor(options.every ?? 100));
  const intervalMs = Math.max(0, options.intervalMs ?? 100);
  const now = options.now ?? (() => Date.now());
  let lastDone = -1;
  let lastAt = Number.NEGATIVE_INFINITY;

  const emit = (done: number, total: number): void => {
    lastDone = done;
    lastAt = now();
    report?.(done, total);
  };

  return {
    report(done, total) {
      if (!report || done <= lastDone) return;
      if (done - lastDone >= every || now() - lastAt >= intervalMs) {
        emit(done, total);
      }
    },
    flush(done, total) {
      if (!report || done === lastDone) return;
      emit(done, total);
    },
  };
}

/** Options shared by the raw reads. */
export interface GraphReadOptions extends ProgressThrottleOptions {
  /** Cancels the read before or after its IPC call. */
  signal?: AbortSignal;
  /** Throttled edge progress. */
  onProgress?: (done: number, total: number) => void;
}

/** Every backend call the graph needs, typed so a fake can replace it. */
export interface GraphApi {
  /** List the vault's notes (folders are filtered out). */
  listNodes(dbPath: string, signal?: AbortSignal): Promise<GraphNode[]>;
  /** List every resolved edge in the vault with one backend call. */
  listEdges(dbPath: string, options?: GraphReadOptions): Promise<GraphEdge[]>;
}

/** Build a `GraphApi` over the generated Tauri commands. */
export function createGraphApi(): GraphApi {
  return {
    async listNodes(dbPath, signal) {
      throwIfAborted(signal);
      const entries = unwrap(await commands.listTree(dbPath));
      throwIfAborted(signal);
      return entries
        .filter((entry) => entry.node.node_type === 'note' && !entry.node.deleted)
        .map((entry) => ({
          id: entry.node.id,
          title: entry.node.title,
          nodeType: entry.node.node_type,
        }));
    },

    async listEdges(dbPath, options = {}) {
      throwIfAborted(options.signal);
      const rows = unwrap(await commands.listLinks(dbPath));
      throwIfAborted(options.signal);

      const throttle = createProgressThrottle(options.onProgress, options);
      throttle.report(0, rows.length);
      const edges: GraphEdge[] = [];
      const seen = new Set<string>();
      for (let index = 0; index < rows.length; index += 1) {
        if ((index & 1023) === 0) throwIfAborted(options.signal);
        const row = rows[index];
        const source = row.src_node_id;
        const target = row.dst_node_id;
        if (source !== target) {
          const key = source < target ? `${source}:${target}` : `${target}:${source}`;
          if (!seen.has(key)) {
            seen.add(key);
            edges.push({ source, target });
          }
        }
        throttle.report(index + 1, rows.length);
      }
      throttle.flush(rows.length, rows.length);
      return edges;
    },
  };
}

/** Default API wired to the real Tauri commands. */
export const graphApi: GraphApi = createGraphApi();

/**
 * Normalised graphs keyed by database path.
 *
 * The view re-samples on every focus or cap change; without this cache each
 * change would re-read the vault.
 */
const graphCache = new Map<string, GraphData>();

/** Drop one cached graph, or all of them. */
export function clearGraphCache(dbPath?: string): void {
  if (dbPath === undefined) graphCache.clear();
  else graphCache.delete(dbPath);
}

/** The cached graph for `dbPath`, when one was loaded before. */
export function cachedGraph(dbPath: string): GraphData | undefined {
  return graphCache.get(dbPath);
}

export interface LoadGraphOptions extends GraphReadOptions {
  /** Render cap handed to the degree sampler. Defaults to 2000. */
  maxNodes?: number;
  /** Current note; kept together with its direct neighbours. */
  focusId?: number | null;
  /** Re-read the backend even when a cached graph exists. */
  refresh?: boolean;
}

export interface LoadedGraph {
  /** The complete normalised graph, kept so focus changes re-sample cheaply. */
  graph: GraphData;
  /** The sampled view for the requested cap and focus note. */
  sample: GraphSample;
}

/**
 * Read links data (2 IPC calls on a cache miss, none on a hit), normalise it
 * and sample the initial view.
 */
export async function loadGraph(
  dbPath: string,
  api: GraphApi = graphApi,
  options: LoadGraphOptions = {},
): Promise<LoadedGraph> {
  throwIfAborted(options.signal);
  let graph = options.refresh ? undefined : graphCache.get(dbPath);
  if (!graph) {
    const nodes = await api.listNodes(dbPath, options.signal);
    throwIfAborted(options.signal);
    const edges = await api.listEdges(dbPath, {
      signal: options.signal,
      onProgress: options.onProgress,
      every: options.every,
      intervalMs: options.intervalMs,
      now: options.now,
    });
    throwIfAborted(options.signal);
    graph = normaliseGraph({ nodes, edges });
    graphCache.set(dbPath, graph);
  }
  return {
    graph,
    sample: sampleGraph(graph, { maxNodes: options.maxNodes, focusId: options.focusId }),
  };
}

/** Drop the cached graph for `dbPath` and read it again. */
export function refreshGraph(
  dbPath: string,
  api: GraphApi = graphApi,
  options: Omit<LoadGraphOptions, 'refresh'> = {},
): Promise<LoadedGraph> {
  clearGraphCache(dbPath);
  return loadGraph(dbPath, api, { ...options, refresh: true });
}
