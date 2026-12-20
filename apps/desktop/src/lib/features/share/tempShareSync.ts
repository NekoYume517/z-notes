/**
 * Bidirectional sync between one local note and its temporary share document.
 *
 * The server's temporary document is edited live by share-page visitors. The
 * desktop keeps it in step with the local note while the app is running:
 *
 * 1. read the server body (`GET /api/temp-shares/{doc}` with the owner token);
 * 2. three-way merge (`mergeNoteText`) the local body, the server body and the
 *    last known common body (kept in memory, seeded with the local body after
 *    a restart so server-side edits are pulled into a clean local note);
 * 3. push the merged body back with `base_markdown` as an optimistic guard
 *    (a `409 conflict` returns the newer server body and is merged once more);
 * 4. fold the merged body into the local note when the server had changes.
 *
 * Missing/expired/revoked credentials report the mapping as gone so the shell
 * can clean up the local mapping; network failures leave everything in place
 * for the next poll.
 */

import { mergeNoteText } from '../sync/noteMerge';
import {
  TempShareApiError,
  type TempShareApi,
  type TempShareMapping,
} from './tempShare';

/** Why a temporary share stopped working. */
export type TempShareGoneReason = 'expired' | 'revoked' | 'invalid' | 'missing';

/** Outcome of one sync attempt. */
export interface TempShareSyncResult {
  status: 'synced' | 'gone' | 'offline' | 'error';
  /** Body that both sides converged on (when `synced`). */
  merged?: string;
  /** True when the local body was pushed to the server. */
  pushed?: boolean;
  /** True when the server body changed the local note. */
  applied?: boolean;
  /** Set when `status === 'gone'`. */
  reason?: TempShareGoneReason;
}

export interface TempShareSyncerDeps {
  api: Pick<TempShareApi, 'get' | 'push'>;
  /** Apply a server-side (merged) body to the local note. */
  onRemoteMarkdown: (noteId: number, markdown: string) => void | Promise<void>;
  /** The mapping is no longer valid; drop it locally. */
  onMappingGone: (noteId: number, reason: TempShareGoneReason) => void | Promise<void>;
  /** Current time in Unix seconds (tests). */
  now?: () => number;
  /** Current time as an ISO string used to break merge ties. */
  nowIso?: () => string;
}

export interface TempShareSyncer {
  sync(mapping: TempShareMapping, localMarkdown: string): Promise<TempShareSyncResult>;
  /** Last body both sides agreed on, if known. */
  baseFor(noteId: number): string | undefined;
  /** Remember the body both sides start from (right after creation). */
  seed(noteId: number, markdown: string): void;
  /** Forget the remembered base (note closed / mapping removed). */
  forget(noteId: number): void;
  /** Drop every remembered base (vault switch). */
  reset(): void;
}

function goneReason(error: TempShareApiError): TempShareGoneReason | null {
  if (error.status === 410 || error.code === 'share_expired') return 'expired';
  if (error.code === 'temp_share_not_found') return 'expired';
  if (error.status === 404) return 'expired';
  if (error.status === 401 || error.code === 'invalid_token' || error.code === 'missing_token') {
    return 'invalid';
  }
  return null;
}

/** Create one syncer (one instance per shell session). */
export function createTempShareSyncer(deps: TempShareSyncerDeps): TempShareSyncer {
  const bases = new Map<number, string>();
  const inFlight = new Map<number, Promise<TempShareSyncResult>>();
  const queued = new Map<number, { mapping: TempShareMapping; local: string }>();
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());

  async function markGone(mapping: TempShareMapping, reason: TempShareGoneReason): Promise<TempShareSyncResult> {
    bases.delete(mapping.note_id);
    queued.delete(mapping.note_id);
    try {
      await deps.onMappingGone(mapping.note_id, reason);
    } catch {
      /* local cleanup is best effort; the mapping is gone on the server anyway */
    }
    return { status: 'gone', reason };
  }

  async function run(mapping: TempShareMapping, localMarkdown: string): Promise<TempShareSyncResult> {
    let remote;
    try {
      remote = await deps.api.get(mapping.server_url, mapping.doc_id, mapping.owner_token);
    } catch (error) {
      if (error instanceof TempShareApiError) {
        const reason = goneReason(error);
        if (reason) return markGone(mapping, reason);
        if (error.code === 'network_error' || error.status === 0 || error.status >= 500) {
          return { status: 'offline' };
        }
      }
      return { status: 'error' };
    }

    const base = bases.get(mapping.note_id) ?? localMarkdown;
    const remoteIso = new Date(Math.max(0, remote.version || now()) * 1000).toISOString();
    let merged = mergeNoteText(base, localMarkdown, remote.markdown, nowIso(), remoteIso);
    let pushed = false;
    let serverBase = remote.markdown;

    if (merged !== remote.markdown) {
      try {
        await deps.api.push(
          mapping.server_url,
          mapping.doc_id,
          mapping.owner_token,
          merged,
          remote.markdown,
        );
        pushed = true;
      } catch (error) {
        if (
          error instanceof TempShareApiError &&
          error.status === 409 &&
          typeof error.serverMarkdown === 'string'
        ) {
          // Someone edited the temporary document between our read and write:
          // merge their newer body once more and retry the push.
          const newer = error.serverMarkdown;
          merged = mergeNoteText(remote.markdown, merged, newer, nowIso(), nowIso());
          serverBase = newer;
          try {
            await deps.api.push(
              mapping.server_url,
              mapping.doc_id,
              mapping.owner_token,
              merged,
              newer,
            );
            pushed = true;
          } catch (retryError) {
            if (retryError instanceof TempShareApiError && goneReason(retryError)) {
              return markGone(mapping, goneReason(retryError)!);
            }
            bases.set(mapping.note_id, serverBase);
            if (merged !== localMarkdown) await deps.onRemoteMarkdown(mapping.note_id, merged);
            return {
              status: retryError instanceof TempShareApiError && retryError.code === 'network_error'
                ? 'offline'
                : 'error',
              merged,
              applied: merged !== localMarkdown,
            };
          }
        } else if (error instanceof TempShareApiError && goneReason(error)) {
          return markGone(mapping, goneReason(error)!);
        } else {
          // Network / server failure: remember the server body we did see and
          // apply its edits locally, but do not pretend the push landed.
          bases.set(mapping.note_id, serverBase);
          const applied = merged !== localMarkdown;
          if (applied) await deps.onRemoteMarkdown(mapping.note_id, merged);
          return {
            status: error instanceof TempShareApiError && error.code === 'network_error' ? 'offline' : 'error',
            merged,
            applied,
          };
        }
      }
    }

    const applied = merged !== localMarkdown;
    if (applied) await deps.onRemoteMarkdown(mapping.note_id, merged);
    bases.set(mapping.note_id, merged);
    return { status: 'synced', merged, pushed, applied };
  }

  function sync(mapping: TempShareMapping, localMarkdown: string): Promise<TempShareSyncResult> {
    const id = mapping.note_id;
    const running = inFlight.get(id);
    if (running) {
      // Coalesce bursts of edits: remember only the newest body and run once
      // the current attempt settles.
      queued.set(id, { mapping, local: localMarkdown });
      return running.then(() => {
        const pending = queued.get(id);
        if (!pending) return { status: 'synced', merged: bases.get(id) } as TempShareSyncResult;
        queued.delete(id);
        return sync(pending.mapping, pending.local);
      });
    }
    const promise = run(mapping, localMarkdown).finally(() => {
      inFlight.delete(id);
    });
    inFlight.set(id, promise);
    return promise;
  }

  return {
    sync,
    baseFor: (noteId) => bases.get(noteId),
    seed: (noteId, markdown) => {
      bases.set(noteId, markdown);
    },
    forget: (noteId) => {
      bases.delete(noteId);
      queued.delete(noteId);
    },
    reset: () => {
      bases.clear();
      queued.clear();
    },
  };
}
