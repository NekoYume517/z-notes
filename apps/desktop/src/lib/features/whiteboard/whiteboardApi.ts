/**
 * Whiteboard layout persistence seam (node N35).
 *
 * The layout itself lives in the core's `whiteboard_*` tables (see
 * `crates/znotes-core/src/db/whiteboard.rs`), keyed by note id and block uid.
 * This module is the thin boundary between that storage and the view:
 *
 * * it defines the exact shapes that cross the boundary (`WhiteboardSnapshot`,
 *   card/edge payloads), so the IPC layer only has to map command names onto
 *   them;
 * * it caches one snapshot per note so switching views does not re-read;
 * * it debounces/throttles writes so a drag gesture produces one save, not one
 *   per pointer event (see `scheduler.ts`).
 *
 * The concrete IPC commands are installed by the host with
 * {@link setWhiteboardApi}; until then {@link whiteboardApi} rejects with
 * {@link WhiteboardBackendMissing} and the view opens read-only rather than
 * silently discarding layout edits. This mirrors how `graphApi` stays injectable
 * for tests.
 */

import type {
  CardPlacement,
  Edge,
  Viewport,
  WhiteboardSnapshot,
} from './types';

/** Error raised when no backend implementation has been installed. */
export class WhiteboardBackendMissing extends Error {
  constructor() {
    super('whiteboard backend is not wired');
    this.name = 'WhiteboardBackendMissing';
  }
}

/** Whether an error came from the missing backend seam (never a real failure). */
export function isBackendMissing(error: unknown): boolean {
  return error instanceof WhiteboardBackendMissing;
}

/** The backend operations the whiteboard needs. */
export interface WhiteboardApi {
  /** Read one note's stored layout (viewport, cards, edges). */
  load(dbPath: string, noteId: number): Promise<WhiteboardSnapshot>;
  /** Persist card placements (debounced by the caller). */
  saveCards(dbPath: string, noteId: number, cards: readonly CardPlacement[]): Promise<void>;
  /** Persist the camera. */
  saveViewport(dbPath: string, noteId: number, viewport: Viewport): Promise<void>;
  /** Draw an edge; the backend rejects a self-link. */
  addEdge(dbPath: string, noteId: number, edge: Edge): Promise<void>;
  /** Remove an edge. */
  removeEdge(dbPath: string, noteId: number, from: string, to: string): Promise<void>;
}

/** The seam implementation; see {@link setWhiteboardApi}. */
let installed: WhiteboardApi | null = null;

/** Install the host's implementation (IPC commands, or a test double). */
export function setWhiteboardApi(api: WhiteboardApi | null): void {
  installed = api;
  snapshots.clear();
}

/** The active backend, or a rejecting placeholder. */
export function whiteboardApi(): WhiteboardApi {
  return installed ?? missingApi;
}

const missingApi: WhiteboardApi = {
  load: () => Promise.reject(new WhiteboardBackendMissing()),
  saveCards: () => Promise.reject(new WhiteboardBackendMissing()),
  saveViewport: () => Promise.reject(new WhiteboardBackendMissing()),
  addEdge: () => Promise.reject(new WhiteboardBackendMissing()),
  removeEdge: () => Promise.reject(new WhiteboardBackendMissing()),
};

/* -------------------------------------------------------------------------- */
/* Snapshot cache                                                              */
/* -------------------------------------------------------------------------- */

const snapshots = new Map<string, WhiteboardSnapshot>();

function key(dbPath: string, noteId: number): string {
  return `${dbPath}\u0000${noteId}`;
}

/**
 * Read a note's layout, reusing the cached snapshot unless `refresh` is set.
 *
 * The cache is dropped whenever the backend is swapped and by
 * {@link clearWhiteboardCache}; the view also drops an entry after it saves, so
 * a later reopen does not resurrect stale coordinates.
 */
export async function loadSnapshot(
  dbPath: string,
  noteId: number,
  api: WhiteboardApi = whiteboardApi(),
  refresh = false,
): Promise<WhiteboardSnapshot> {
  const cacheKey = key(dbPath, noteId);
  if (!refresh) {
    const cached = snapshots.get(cacheKey);
    if (cached) return cached;
  }
  const snapshot = await api.load(dbPath, noteId);
  snapshots.set(cacheKey, snapshot);
  return snapshot;
}

/** Drop one cached snapshot, or all of them. */
export function clearWhiteboardCache(dbPath?: string, noteId?: number): void {
  if (dbPath === undefined) {
    snapshots.clear();
    return;
  }
  if (noteId === undefined) {
    for (const cacheKey of [...snapshots.keys()]) {
      if (cacheKey.startsWith(`${dbPath}\u0000`)) snapshots.delete(cacheKey);
    }
    return;
  }
  snapshots.delete(key(dbPath, noteId));
}
