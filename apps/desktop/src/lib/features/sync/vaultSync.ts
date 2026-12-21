/**
 * Whole-vault sync commands (shared by the desktop and web builds).
 *
 * The generated bindings already encode the wire shape and are routed by the
 * platform bridge (`invoke` in Tauri, the same command names through
 * `POST /api/web/rpc` in the browser). This module only unwraps the
 * `{ status }` envelope and names the surface the settings page and the sync
 * dialog depend on, so tests can pass a fake instead of a WebView.
 */

import { commands } from '../../ipc/bindings';
import type {
  AppError,
  VaultLiveStatusDto,
  VaultMergePreviewDto,
  VaultSyncResultDto,
  VaultSyncStateDto,
  VaultSnapshotDto,
  ApplyReportDto,
} from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

/** Payload of the `vault:changed` event emitted by both builds' bridges. */
export interface VaultChangedPayload {
  /** `remote`, `merge` or `pull`. */
  reason: string;
  /** Note uids that were added or whose content changed. */
  note_uids: string[];
  /** Local numeric ids of those notes (when still present locally). */
  changed_note_ids?: number[];
  /** Node uids that no longer exist locally. */
  removed_uids: string[];
  version: number;
  /**
   * Realtime `note-text` updates carry the new body and its revision stamp so
   * the shell can fold the open note without a `get_note` round trip.
   */
  markdown?: string;
  updated_at?: string;
}

/** Backend error text: `message` plus the optional `detail` when useful. */
export function vaultSyncErrorText(error: Pick<AppError, 'message' | 'detail'>): string {
  return error.detail ? `${error.message}（${error.detail}）` : error.message;
}

/** Human message for anything thrown by a vault-sync call. */
export function describeVaultSyncError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') throw new Error(vaultSyncErrorText(envelope.error));
  return envelope.data;
}

/** The slice of the vault-sync surface the frontend uses. */
export interface VaultSyncApi {
  /** Compare the local vault with the cloud and recommend the first action. */
  status(serverUrl: string): Promise<VaultSyncStateDto>;
  /** Overwrite the cloud with the local vault. */
  upload(serverUrl: string): Promise<VaultSyncResultDto>;
  /** Overwrite the local vault with the cloud vault. */
  pull(serverUrl: string): Promise<VaultSyncResultDto>;
  /** Three-way preview of a merge (nothing is written). */
  mergePreview(serverUrl: string): Promise<VaultMergePreviewDto>;
  /** Merge both sides on the server and apply the result locally. */
  mergeApply(serverUrl: string): Promise<VaultSyncResultDto>;
  /**
   * Merge both sides and keep only one side's exclusive items, atomically
   * (live channel paused on the desktop). `keep`: 'all' | 'server' | 'client'.
   */
  mergeKeep(serverUrl: string, keep: 'all' | 'server' | 'client'): Promise<VaultSyncResultDto>;
  /** Start the live WebSocket channel (keeps the local vault in step). */
  start(serverUrl: string): Promise<VaultLiveStatusDto>;
  /** Stop the live WebSocket channel. */
  stop(): Promise<VaultLiveStatusDto>;
  /** Ask the live channel to push local changes now (after a save). */
  pushLocal(): Promise<VaultLiveStatusDto>;
  /** Send one edited note body over the realtime `note-text` channel. */
  sendNote(noteUid: string, markdown: string): Promise<VaultLiveStatusDto>;
  /** Current live channel state. */
  liveStatus(): Promise<VaultLiveStatusDto>;
  /** Local sync bookkeeping (no network): whether this account is initialized. */
  record(): Promise<VaultSyncStateDto>;
  /** Local snapshot (exported for tests/diagnostics; no network). */
  exportSnapshot(): Promise<VaultSnapshotDto>;
  /** Overwrite the local vault with `snapshot` (no network, used in tests). */
  applySnapshot(snapshot: VaultSnapshotDto): Promise<ApplyReportDto>;
  /** Map note uids to current local numeric ids. */
  noteIds(uids: string[]): Promise<Record<string, number>>;
  /**
   * Resolve the server-side document id (`note-<id>`) for a note uid. The
   * server assigns its own ids, which may differ from local SQLite ids.
   */
  noteDocId(noteUid: string): Promise<string | null>;
}

function noteDocIdFrom(value: number | null): string | null {
  return typeof value === 'number' ? `note-${Math.trunc(value)}` : null;
}

/** The real backend, shared by the settings page and the shell. */
export const vaultSyncApi: VaultSyncApi = {
  status: async (serverUrl) => unwrap(await commands.vaultSyncStatus(serverUrl)),
  upload: async (serverUrl) => unwrap(await commands.vaultSyncUpload(serverUrl)),
  pull: async (serverUrl) => unwrap(await commands.vaultSyncPull(serverUrl)),
  mergePreview: async (serverUrl) => unwrap(await commands.vaultSyncMergePreview(serverUrl)),
  mergeApply: async (serverUrl) => unwrap(await commands.vaultSyncMergeApply(serverUrl)),
  mergeKeep: async (serverUrl, keep) => unwrap(await commands.vaultSyncMergeKeep(serverUrl, keep)),
  start: async (serverUrl) => unwrap(await commands.vaultSyncStart(serverUrl)),
  stop: async () => unwrap(await commands.vaultSyncStop()),
  pushLocal: async () => unwrap(await commands.vaultSyncPushLocal()),
  sendNote: async (noteUid, markdown) => unwrap(await commands.vaultSyncSendNote(noteUid, markdown)),
  liveStatus: async () => unwrap({ status: 'ok', data: await commands.vaultSyncLiveStatus() }),
  record: async () => unwrap(await commands.vaultSyncRecord()),
  exportSnapshot: async () => unwrap(await commands.exportVaultSnapshot()),
  applySnapshot: async (snapshot) => unwrap(await commands.appliedVaultSnapshot(snapshot)),
  noteIds: async (uids) => unwrap(await commands.vaultNoteIds(uids)).ids,
  noteDocId: async (noteUid) => noteDocIdFrom(unwrap(await commands.vaultSyncNoteDocId(noteUid))),
};

/** Build an injectable API over explicit bindings (used by tests). */
export function createVaultSyncApi(bindings = commands): VaultSyncApi {
  return {
    status: async (serverUrl) => unwrap(await bindings.vaultSyncStatus(serverUrl)),
    upload: async (serverUrl) => unwrap(await bindings.vaultSyncUpload(serverUrl)),
    pull: async (serverUrl) => unwrap(await bindings.vaultSyncPull(serverUrl)),
    mergePreview: async (serverUrl) => unwrap(await bindings.vaultSyncMergePreview(serverUrl)),
    mergeApply: async (serverUrl) => unwrap(await bindings.vaultSyncMergeApply(serverUrl)),
    mergeKeep: async (serverUrl, keep) => unwrap(await bindings.vaultSyncMergeKeep(serverUrl, keep)),
    start: async (serverUrl) => unwrap(await bindings.vaultSyncStart(serverUrl)),
    stop: async () => unwrap(await bindings.vaultSyncStop()),
    pushLocal: async () => unwrap(await bindings.vaultSyncPushLocal()),
    sendNote: async (noteUid, markdown) => unwrap(await bindings.vaultSyncSendNote(noteUid, markdown)),
    liveStatus: async () => await bindings.vaultSyncLiveStatus(),
    record: async () => unwrap(await bindings.vaultSyncRecord()),
    exportSnapshot: async () => unwrap(await bindings.exportVaultSnapshot()),
    applySnapshot: async (snapshot) => unwrap(await bindings.appliedVaultSnapshot(snapshot)),
    noteIds: async (uids) => unwrap(await bindings.vaultNoteIds(uids)).ids,
    noteDocId: async (noteUid) => noteDocIdFrom(unwrap(await bindings.vaultSyncNoteDocId(noteUid))),
  };
}
