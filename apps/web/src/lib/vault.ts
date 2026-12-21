/**
 * Whole-vault transport for the browser build.
 *
 * Shared types and snapshot logic live in
 * `apps/desktop/src/lib/features/sync/vaultSnapshotModel.ts`; the shared shell
 * (`AppShell` + `AccountSettings`) speaks the desktop command surface
 * (`vault_sync_*`) and listens for `vault:changed` / `vault:sync-status` /
 * `sync:doc-update`. This module is only the browser transport for that same
 * surface: it talks to the REST endpoints (`GET/PUT /api/vault/snapshot`,
 * `POST /api/vault/merge`, `GET /api/vault`) and one JSON WebSocket
 * (`/api/web/vault`) that pushes remote snapshots and accepts compare-and-set
 * saves.
 *
 * The browser has no local SQLite vault: the server snapshot *is* the vault.
 * Local edits already reach it through the RPC bridge (`write_note` etc.), so
 * a save sent over the vault socket is a compare-and-set confirmation under the
 * newest version. Remote snapshots become the same events the desktop emits:
 *
 * * `vault:changed` with the desktop `VaultChangedPayload` shape;
 * * `sync:doc-update` `{ doc_id: "note-<id>", note_id: <id> }` per changed note;
 * * `vault:sync-status` whenever the live connection state changes.
 */

import { emit } from '../shims/event';
import {
  isTransientAuthError,
  refreshSessionSingleFlight,
  sessionNeedsRefresh,
  websocketOrigin,
  type FetchLike,
  type Session,
} from './auth';
import type { SocketFactory, SocketLike } from './socket';
import {
  classifyVaultChanges,
  diffVaultSnapshots,
  normalizeVaultSnapshot,
  snapshotFingerprint,
  vaultCounts,
  vaultSnapshotDto,
  vaultSyncResult,
  vaultTree,
  type VaultChangedPayload,
  type VaultSnapshot,
} from '../../../desktop/src/lib/features/sync/vaultSnapshotModel';
import { mergeNoteText } from '../../../desktop/src/lib/features/sync/noteMerge';
import {
  applyTextPatch,
  diffTextPatch,
  parseTextPatch,
  textFingerprint,
} from '../../../desktop/src/lib/features/sync/textPatch';
import {
  applyRemoteOps,
  blockTexts,
  diffBlocks,
  findBlockIndex,
  mergeBlockText,
  parseBlockDoc,
  renderBlockDoc,
  updateTableCell,
  cellHash,
  parseTableBlock,
  tableCell,
  type BlockOp,
  type BlockOpResult,
} from '../../../desktop/src/lib/features/sync/blockSync';
import type {
  ApplyReportDto,
  VaultCountsDto,
  VaultLiveStatusDto,
  VaultMergePreviewDto,
  VaultSnapshotDto,
  VaultSyncResultDto,
  VaultSyncStateDto,
} from '../../../desktop/src/lib/ipc/bindings';

const RETRY_DELAYS = [500, 1_500, 4_000, 10_000];
const PUSH_DEBOUNCE_MS = 120;
/** How long a local write is remembered to recognise its server echo. */
const SELF_WRITE_TTL_MS = 15_000;

export interface VaultHost {
  fetchImpl: FetchLike;
  origin: string;
  getSession(): Session | null;
  setSession(session: Session | null): void;
  socketFactory?: SocketFactory;
  onSessionLost(): void;
  /** Run one ordinary RPC command (used to map uids to numeric note ids). */
  rpc(command: string, args?: Record<string, unknown>): Promise<unknown>;
  now?: () => number;
  /** Shortcut for `emit` in tests; defaults to the Tauri event shim. */
  emit?: (name: string, payload: unknown) => Promise<void>;
  /**
   * Write a note body learned over the realtime channel into the local
   * IndexedDB cache (the web bridge implements this). `noteId` is `null` when
   * the uid has no numeric browser id yet.
   */
  persistNote?: (noteUid: string, noteId: number | null, markdown: string, updatedAt: string) => void;
}

export interface VaultSync {
  status(serverUrl?: string): Promise<VaultSyncStateDto>;
  upload(serverUrl?: string): Promise<VaultSyncResultDto>;
  pull(serverUrl?: string): Promise<VaultSyncResultDto>;
  mergePreview(serverUrl?: string): Promise<VaultMergePreviewDto>;
  mergeApply(serverUrl?: string): Promise<VaultSyncResultDto>;
  /**
   * Merge both sides and keep only one side's exclusive items (atomic in the
   * browser too: preview → filter → single PUT). `keep`: 'all'|'server'|'client'.
   */
  mergeKeep(serverUrl: string | undefined, keep: 'all' | 'server' | 'client'): Promise<VaultSyncResultDto>;
  start(serverUrl?: string): Promise<VaultLiveStatusDto>;
  stop(): Promise<VaultLiveStatusDto>;
  pushLocal(): Promise<VaultLiveStatusDto>;
  /**
   * Send one note's Markdown immediately over the vault socket (`note-text`).
   * A no-op returning the current status while the socket is offline; the
   * periodic full `save`/merge converges later edits.
   */
  sendNote(noteUid: string, markdown: string): Promise<VaultLiveStatusDto>;
  liveStatus(): VaultLiveStatusDto;
  record(): Promise<VaultSyncStateDto>;
  noteIds(uids: string[]): Promise<Record<string, number>>;
  /** Server-assigned `note-<id>` document id for a note uid. */
  noteDocId(noteUid: string): Promise<string | null>;
  fingerprint(): Promise<string>;
  exportSnapshot(): Promise<VaultSnapshotDto>;
  applySnapshot(snapshot: VaultSnapshotDto): Promise<ApplyReportDto>;
  /** Remember a successfully saved local note so its server echo is silent. */
  localNoteSaved(noteId: number, markdown: string): void;
  /** Schedule the compare-and-set save after a local note save. */
  notifyLocalSaved(): void;
  /** Tear the live socket down (session lost / logout). */
  close(): void;
}

/** Plain command error object matching the RPC envelope (`AppError`). */
export interface VaultCommandError {
  code: string;
  message: string;
  detail: string | null;
}

function errorOf(code: string, message: string, detail: string | null = null): VaultCommandError {
  return { code, message, detail };
}

function isCommandError(value: unknown): value is VaultCommandError {
  return !!value && typeof value === 'object' && typeof (value as VaultCommandError).code === 'string'
    && typeof (value as VaultCommandError).message === 'string';
}

function emptySnapshot(): VaultSnapshot {
  return { version: 0, folders: [], notes: [] };
}

function displayServerUrl(origin: string): string {
  return origin.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:');
}

interface SocketJson {
  type?: string;
  version?: number;
  patches?: unknown;
  blockSync?: unknown;
  ops?: unknown;
  results?: unknown;
  blocks?: unknown;
  snapshot?: unknown;
  note_uid?: string;
  markdown?: string;
  patch?: unknown;
  base_updated_at?: string;
  updated_at?: string;
  req?: number;
  code?: string;
  message?: string;
  [key: string]: unknown;
}

/** One `note-text` frame this socket sent and is waiting to be acknowledged. */
interface InFlightNote {
  /** Client-chosen request id echoed on ack / conflict / error. */
  req: number;
  /** Full local body the frame represented (patch, ops or fallback). */
  markdown: string;
  /** Server `updated_at` the frame was sent against. */
  baseUpdatedAt: string;
  /** Block ops sent with this frame (when the frame is a block-ops frame). */
  ops?: BlockOp[];
}

interface NoteBase {
  /** Server `updated_at` the base body belongs to. */
  updatedAt: string;
  /** Server-view body the local edits are based on. */
  markdown: string;
}

interface PendingNote {
  /** Latest local body sent (or merged) and not yet acknowledged. */
  markdown: string;
  /** True when the pending body was produced by merging a remote edit. */
  mergedFromRemote: boolean;
}

/** Build the vault-sync surface over one injected host (tests use a fake). */
export function createVaultSync(host: VaultHost): VaultSync {
  const now = host.now ?? (() => Date.now());
  const sendEvent = host.emit ?? ((name: string, payload: unknown) => emit(name, payload));
  let socket: SocketLike | null = null;
  let started = false;
  let closedByUs = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while a pre-connect token refresh is in flight. */
  let connecting = false;
  /** Set after an unexpected drop so the next connect rotates the token. */
  let reconnectNeedsRefresh = false;
  let phase = 'offline';
  let connected = false;
  let lastError: string | null = null;
  let lastVersion: number | null = null;
  let lastSyncedAt: number | null = null;
  let pushWanted = false;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let baselineReady = false;
  let snapshot: VaultSnapshot | null = null;
  /** uid → numeric browser id, learned from `list_tree`. */
  const uidToId = new Map<string, number>();
  /** Numeric note id → last locally saved body, to silence our own echo. */
  const selfWrites = new Map<number, { markdown: string; at: number }>();
  /** uid → the server-view note body this browser's edits are based on. */
  const noteBases = new Map<string, NoteBase>();
  /** uid → a local text frame sent (or merged) and not yet acknowledged. */
  const pendingNotes = new Map<string, PendingNote>();
  /**
   * uid → the one `note-text` frame currently on the wire. A newer edit is
   * coalesced in `pendingNotes` and goes out after the ack/conflict so frames
   * never pile up against a stale base.
   */
  const inFlightNotes = new Map<string, InFlightNote>();
  /** uid → send the next frame as full Markdown (after `invalid_patch`). */
  const forceFullNotes = new Set<string>();
  /** uids for which a lightweight `note-text-get` resync is outstanding. */
  const stateRequested = new Set<string>();
  let nextNoteReq = 0;
  /** Set when the server's snapshot/update frame advertises `patches: true`. */
  let serverSupportsPatch = false;
  /** Set when the server's snapshot/update frame advertises `blockSync: true`. */
  let serverSupportsBlockSync = false;
  /** uid → last server-confirmed block texts (server state, canonical gaps). */
  const noteBaseBlocks = new Map<string, string[]>();
  /** uids with an outstanding `note-blocks-get` request. */
  const noteBlocksRequested = new Set<string>();

  function setNoteBase(uid: string, updatedAt: string, markdown: string): void {
    noteBases.set(uid, { updatedAt, markdown });
    noteBaseBlocks.set(uid, blockTexts(parseBlockDoc(markdown)));
  }

  function renderBaselineMarkdown(blocks: string[], trailingNewline: boolean): string {
    if (blocks.length === 0) return '';
    return blocks.join('\n\n') + (trailingNewline ? '\n' : '');
  }

  function refreshNoteBases(snap: VaultSnapshot): void {
    for (const note of snap.notes) {
      setNoteBase(note.uid, note.updated_at, note.markdown);
    }
  }

  function snapshotNote(uid: string): VaultSnapshot['notes'][number] | undefined {
    return snapshot?.notes.find((note) => note.uid === uid);
  }

  /** Replace one note's body in the in-memory snapshot (keeps the rest). */
  function patchSnapshotNote(uid: string, markdown: string, updatedAt: string): void {
    if (!snapshot) return;
    let changed = false;
    const notes = snapshot.notes.map((note) => {
      if (note.uid !== uid || (note.markdown === markdown && note.updated_at === updatedAt)) return note;
      changed = true;
      return { ...note, markdown, updated_at: updatedAt };
    });
    if (changed) snapshot = { ...snapshot, notes };
  }

  /** Tell the UI (and the cache) that one note's body changed remotely. */
  async function announceNoteChange(
    uid: string,
    markdown: string,
    updatedAt: string,
    version: number,
    reason: string,
  ): Promise<void> {
    // Already-mapped uids emit immediately (no RPC/microtask round trip on the
    // per-keystroke realtime path); only a first-seen uid asks `list_tree`.
    let id = uidToId.get(uid);
    if (id === undefined) {
      const ids = await resolveIds([uid]);
      id = ids[uid];
    }
    if (host.persistNote) {
      try {
        host.persistNote(uid, id ?? null, markdown, updatedAt);
      } catch {
        // Cache writes are best-effort; the server remains the source of truth.
      }
    }
    if (typeof version === 'number' && Number.isFinite(version)) lastVersion = version;
    lastSyncedAt = Math.floor(now() / 1000);
    // The body and revision ride along so the shell can fold the change into
    // the open editor without a `get_note` RPC + IndexedDB write per frame.
    const payload: VaultChangedPayload = {
      reason,
      note_uids: [uid],
      changed_note_ids: id !== undefined ? [id] : [],
      removed_uids: [],
      version: lastVersion ?? 0,
      markdown,
      updated_at: updatedAt,
    };
    await sendEvent('vault:changed', payload);
    if (id !== undefined) {
      await sendEvent('sync:doc-update', {
        doc_id: 'note-' + id,
        note_id: id,
        markdown,
        updated_at: updatedAt,
      });
    }
  }

  /** Persist one acknowledged body into the local cache (best effort). */
  function persistAckedNote(uid: string, markdown: string, updatedAt: string): void {
    if (!host.persistNote) return;
    const persist = host.persistNote;
    const knownId = uidToId.get(uid);
    if (knownId !== undefined) {
      try {
        persist(uid, knownId, markdown, updatedAt);
      } catch {
        // Best effort.
      }
    } else {
      void resolveIds([uid]).then((ids) => {
        try {
          persist(uid, ids[uid] ?? null, markdown, updatedAt);
        } catch {
          // Best effort.
        }
      });
    }
  }

  /**
   * Send one note's local body over the socket, remembering it as in flight.
   *
   * Only one frame per note is on the wire at a time: while one is pending a
   * newer local body waits in `pendingNotes` and goes out (as a small patch
   * against the acknowledged body) as soon as the ack/conflict arrives.
   */
  function transmitNote(uid: string, markdown: string, baseUpdatedAt: string | undefined): boolean {
    if (inFlightNotes.has(uid)) return true;
    const base = noteBases.get(uid);
    const req = ++nextNoteReq;
    if (serverSupportsBlockSync) {
      const baseBlocks = noteBaseBlocks.get(uid);
      if (baseBlocks) {
        const localBlocks = blockTexts(parseBlockDoc(markdown));
        const ops = diffBlocks(baseBlocks, localBlocks);
        if (ops.length > 0) {
          const sent = sendFrame({ type: 'note-text', note_uid: uid, ops, req });
          if (sent) {
            inFlightNotes.set(uid, {
              req,
              markdown,
              baseUpdatedAt: baseUpdatedAt ?? '',
              ops,
            });
          }
          return sent;
        }
        if (markdown === (base?.markdown ?? '')) {
          // No block changed (e.g. debounce fired after the edit was undone).
          const pending = pendingNotes.get(uid);
          if (pending && pending.markdown === markdown) pendingNotes.delete(uid);
          return true;
        }
        // Gaps-only difference: fall through to the patch/full fallback.
      }
    }
    const canPatch =
      serverSupportsPatch &&
      !forceFullNotes.has(uid) &&
      !!base &&
      base.updatedAt !== '' &&
      baseUpdatedAt !== undefined &&
      base.updatedAt === baseUpdatedAt;
    let frame: Record<string, unknown>;
    if (canPatch) {
      const patch = diffTextPatch(base!.markdown, markdown);
      if (patch) {
        frame = {
          type: 'note-text',
          note_uid: uid,
          patch,
          base_updated_at: baseUpdatedAt,
          req,
        };
      } else {
        // Same body as the base: the server acknowledges without writing.
        frame = { type: 'note-text', note_uid: uid, markdown, base_updated_at: baseUpdatedAt, req };
      }
    } else {
      frame = { type: 'note-text', note_uid: uid, markdown, req };
      if (baseUpdatedAt && baseUpdatedAt !== '') frame.base_updated_at = baseUpdatedAt;
    }
    forceFullNotes.delete(uid);
    const sent = sendFrame(frame);
    if (sent) {
      inFlightNotes.set(uid, { req, markdown, baseUpdatedAt: baseUpdatedAt ?? '' });
    }
    return sent;
  }

  /** Ask the server for one note's authoritative body (lightweight resync). */
  function blockTextFingerprint(text: string): string {
    // Same hash the server uses for block/cell identities.
    return textFingerprint(text);
  }

  function requestNoteState(uid: string): void {
    if (stateRequested.has(uid)) return;
    stateRequested.add(uid);
    sendFrame({ type: 'note-text-get', note_uid: uid });
  }

  async function handleRemoteNoteText(message: SocketJson): Promise<void> {
    const uid = typeof message.note_uid === 'string' ? message.note_uid : '';
    if (!uid) return;
    let remoteMarkdown: string | null = null;
    if (typeof message.markdown === 'string') {
      remoteMarkdown = message.markdown;
    } else if (message.patch !== undefined) {
      // Compact patch: only apply against the exact server base it names;
      // otherwise ask for this note's full body rather than guessing.
      const patch = parseTextPatch(message.patch);
      const base = noteBases.get(uid);
      const frameBase = typeof message.base_updated_at === 'string' ? message.base_updated_at : '';
      if (patch && base && base.updatedAt !== '' && frameBase === base.updatedAt) {
        remoteMarkdown = applyTextPatch(base.markdown, patch);
      }
    }
    if (remoteMarkdown === null) {
      requestNoteState(uid);
      return;
    }
    stateRequested.delete(uid);
    const remoteUpdatedAt = typeof message.updated_at === 'string' ? message.updated_at : '';
    const version = typeof message.version === 'number' ? message.version : lastVersion ?? 0;
    const pending = pendingNotes.get(uid);
    const base = noteBases.get(uid);
    const local = snapshotNote(uid);
    if (pending && pending.markdown !== remoteMarkdown) {
      const merged = mergeNoteText(
        base?.markdown ?? null,
        pending.markdown,
        remoteMarkdown,
        local?.updated_at ?? base?.updatedAt ?? '',
        remoteUpdatedAt,
      );
      setNoteBase(uid, remoteUpdatedAt, remoteMarkdown);
      patchSnapshotNote(uid, merged, remoteUpdatedAt);
      if (snapshot) snapshot = { ...snapshot, version };
      // Both sides edited: always re-send the merged body against the remote
      // stamp so the server converges on the merge (an identical body is
      // acknowledged without another write). Any older in-flight frame was
      // based on a stale base; its late reply is ignored via `req`.
      inFlightNotes.delete(uid);
      pendingNotes.set(uid, { markdown: merged, mergedFromRemote: true });
      transmitNote(uid, merged, remoteUpdatedAt);
      await announceNoteChange(uid, merged, remoteUpdatedAt, version, 'note-text');
      return;
    }
    setNoteBase(uid, remoteUpdatedAt, remoteMarkdown);
    if (snapshot) snapshot = { ...snapshot, version };
    // The remote body already equals our pending edit: it is confirmed.
    if (pending) pendingNotes.delete(uid);
    if (local && local.markdown === remoteMarkdown && local.updated_at === remoteUpdatedAt) return;
    patchSnapshotNote(uid, remoteMarkdown, remoteUpdatedAt);
    await announceNoteChange(uid, remoteMarkdown, remoteUpdatedAt, version, 'note-text');
  }

  async function handleNoteConflict(message: SocketJson): Promise<void> {
    const uid = typeof message.note_uid === 'string' ? message.note_uid : '';
    if (!uid) return;
    const req = typeof message.req === 'number' ? message.req : undefined;
    const flight = inFlightNotes.get(uid);
    // A conflict for an older frame whose reply was already superseded is
    // stale: the newer base/resend handles convergence.
    if (req !== undefined && (!flight || flight.req !== req)) return;
    // The server may send a compact patch from our base body to its current
    // body instead of the full Markdown.
    let remoteMarkdown: string | null =
      typeof message.markdown === 'string' ? message.markdown : null;
    if (remoteMarkdown === null && message.patch !== undefined) {
      const patch = parseTextPatch(message.patch);
      const base = noteBases.get(uid);
      const frameBase = typeof message.base_updated_at === 'string' ? message.base_updated_at : '';
      if (patch && base && base.updatedAt !== '' && frameBase === base.updatedAt) {
        remoteMarkdown = applyTextPatch(base.markdown, patch);
      }
    }
    if (remoteMarkdown === null) {
      // Cannot decode the conflict body: drop the frame, ask for this note's
      // full state, and let the pending body merge when it arrives.
      inFlightNotes.delete(uid);
      requestNoteState(uid);
      return;
    }
    inFlightNotes.delete(uid);
    stateRequested.delete(uid);
    const remoteUpdatedAt = typeof message.updated_at === 'string' ? message.updated_at : '';
    const version = typeof message.version === 'number' ? message.version : lastVersion ?? 0;
    const pending = pendingNotes.get(uid);
    const base = noteBases.get(uid);
    const local = snapshotNote(uid);
    const localMarkdown = pending?.markdown ?? flight?.markdown ?? local?.markdown ?? '';
    const localUpdatedAt = local?.updated_at ?? base?.updatedAt ?? '';
    const merged = mergeNoteText(
      base?.markdown ?? null,
      localMarkdown,
      remoteMarkdown,
      localUpdatedAt,
      remoteUpdatedAt,
    );
    setNoteBase(uid, remoteUpdatedAt, remoteMarkdown);
    patchSnapshotNote(uid, merged, remoteUpdatedAt);
    if (snapshot) snapshot = { ...snapshot, version };
    // Re-send the merged body against the server's stamp (an identical body is
    // acknowledged without another write).
    pendingNotes.set(uid, { markdown: merged, mergedFromRemote: true });
    transmitNote(uid, merged, remoteUpdatedAt);
    await announceNoteChange(uid, merged, remoteUpdatedAt, version, 'note-text');
  }

  function handleNoteAck(message: SocketJson): void {
    const uid = typeof message.note_uid === 'string' ? message.note_uid : '';
    if (!uid) return;
    const updatedAt = typeof message.updated_at === 'string' ? message.updated_at : '';
    const version = typeof message.version === 'number' ? message.version : lastVersion ?? 0;
    const req = typeof message.req === 'number' ? message.req : undefined;
    const flight = inFlightNotes.get(uid);
    if (req !== undefined && (!flight || flight.req !== req)) {
      // Stale ack for a frame we already superseded: only keep the version.
      if (version > (lastVersion ?? 0)) lastVersion = version;
      return;
    }
    inFlightNotes.delete(uid);
    stateRequested.delete(uid);
    const pending = pendingNotes.get(uid);
    let markdown: string;
    if (flight) {
      markdown = flight.markdown;
    } else {
      // Legacy server without `req`: fall back to the pending body.
      markdown = pending?.markdown ?? noteBases.get(uid)?.markdown ?? snapshotNote(uid)?.markdown ?? '';
      pendingNotes.delete(uid);
    }
    setNoteBase(uid, updatedAt, markdown);
    patchSnapshotNote(uid, markdown, updatedAt);
    if (snapshot) snapshot = { ...snapshot, version };
    lastVersion = version;
    lastSyncedAt = Math.floor(now() / 1000);
    persistAckedNote(uid, markdown, updatedAt);
    // Text typed while this frame was in flight goes out now as a small patch
    // against the acknowledged body.
    if (pending && pending.markdown !== markdown) {
      transmitNote(uid, pending.markdown, updatedAt);
    } else if (pending) {
      pendingNotes.delete(uid);
    }
    if (phase !== 'connected') setPhase('connected', true);
  }

  function requestNoteBlocks(uid: string): void {
    if (noteBlocksRequested.has(uid)) return;
    noteBlocksRequested.add(uid);
    sendFrame({ type: 'note-blocks-get', note_uid: uid });
  }

  function parseBlockOps(value: unknown): BlockOp[] | null {
    if (!Array.isArray(value)) return null;
    for (const raw of value) {
      if (!raw || typeof raw !== 'object' || typeof (raw as { op?: unknown }).op !== 'string') {
        return null;
      }
    }
    return value as BlockOp[];
  }

  function parseBlockResults(value: unknown): BlockOpResult[] | null {
    if (!Array.isArray(value)) return null;
    return value as BlockOpResult[];
  }

  function localTableIndex(
    blocks: string[],
    baseHash: string,
    hint: number | undefined,
    row: number,
    col: number,
    baseCellHash: string,
  ): number | null {
    const exact = findBlockIndex(blocks, baseHash, hint);
    if (exact !== null && parseTableBlock(blocks[exact])) return exact;
    if (hint !== undefined && hint >= 0 && hint < blocks.length) {
      const table = parseTableBlock(blocks[hint]);
      const cell = table ? tableCell(table, row, col) : null;
      if (cell !== null && cellHash(cell) === baseCellHash) return hint;
    }
    for (let i = 0; i < blocks.length; i += 1) {
      const table = parseTableBlock(blocks[i]);
      const cell = table ? tableCell(table, row, col) : null;
      if (cell !== null && cellHash(cell) === baseCellHash) return i;
    }
    if (hint !== undefined && hint >= 0 && hint < blocks.length) {
      const table = parseTableBlock(blocks[hint]);
      if (table && tableCell(table, row, col) !== null) return hint;
    }
    return null;
  }

  /** Apply one acknowledged Ok op to the client's baseline block list. */
  function applyAckOpToBaseline(baseline: string[], op: BlockOp, result: BlockOpResult): boolean {
    if (result.status !== 'ok') return false;
    if (op.op === 'update') {
      const idx = findBlockIndex(baseline, op.base_hash, op.hint);
      if (idx !== null) {
        baseline[idx] = op.content;
        return true;
      }
      if (result.index >= 0 && result.index < baseline.length) {
        baseline[result.index] = op.content;
        return true;
      }
      return false;
    }
    if (op.op === 'update_cell') {
      const idx = localTableIndex(baseline, op.base_hash, op.hint, op.row, op.col, op.base_cell_hash);
      const target = idx ?? (result.index >= 0 && result.index < baseline.length ? result.index : null);
      if (target === null) return false;
      const updated = updateTableCell(baseline[target], op.row, op.col, op.content);
      if (updated === null) return false;
      baseline[target] = updated;
      return true;
    }
    if (op.op === 'insert') {
      if (result.index >= 0 && result.index <= baseline.length) {
        baseline.splice(result.index, 0, op.content);
        return true;
      }
      baseline.push(op.content);
      return true;
    }
    if (op.op === 'delete') {
      const idx = findBlockIndex(baseline, op.base_hash, op.hint);
      if (idx !== null) {
        baseline.splice(idx, 1);
        return true;
      }
      if (result.index >= 0 && result.index < baseline.length) {
        baseline.splice(result.index, 1);
        return true;
      }
      return false;
    }
    const idx = findBlockIndex(baseline, op.base_hash, op.hint);
    if (idx === null) return false;
    const [text] = baseline.splice(idx, 1);
    const pos = result.index >= 0 && result.index <= baseline.length ? result.index : baseline.length;
    baseline.splice(pos, 0, text);
    return true;
  }

  async function handleNoteBlockAck(message: SocketJson): Promise<void> {
    const uid = typeof message.note_uid === 'string' ? message.note_uid : '';
    if (!uid) return;
    const req = typeof message.req === 'number' ? message.req : undefined;
    const flight = inFlightNotes.get(uid);
    const version = typeof message.version === 'number' ? message.version : lastVersion ?? 0;
    const updatedAt = typeof message.updated_at === 'string' ? message.updated_at : '';
    if (req !== undefined && (!flight || flight.req !== req)) {
      if (version > (lastVersion ?? 0)) lastVersion = version;
      return;
    }
    inFlightNotes.delete(uid);
    noteBlocksRequested.delete(uid);
    const currentBaseline = noteBaseBlocks.get(uid);
    if (!currentBaseline) {
      requestNoteBlocks(uid);
      return;
    }
    const baseline = [...currentBaseline];
    const ops = flight?.ops ?? [];
    const results = parseBlockResults(message.results) ?? [];
    const baseMarkdown = noteBases.get(uid)?.markdown ?? '';
    const pending = pendingNotes.get(uid);
    const localMarkdown = pending?.markdown ?? flight?.markdown ?? baseMarkdown;
    const localDoc = parseBlockDoc(localMarkdown);
    let localChanged = false;
    let conflicts = 0;
    let needResync = false;
    for (let i = 0; i < ops.length; i += 1) {
      const op = ops[i];
      const result = results[i];
      if (!result) continue;
      if (result.status === 'missing') {
        needResync = true;
        continue;
      }
      if (result.status === 'ok') {
        if (!applyAckOpToBaseline(baseline, op, result)) needResync = true;
        continue;
      }
      conflicts += 1;
      if (op.op === 'update') {
        const baseContent = baseline.find((b) => blockTextFingerprint(b) === op.base_hash) ?? null;
        let bi = findBlockIndex(baseline, op.base_hash, op.hint);
        if (bi === null && result.index >= 0 && result.index < baseline.length) bi = result.index;
        if (bi !== null) baseline[bi] = result.content;
        else needResync = true;
        const localTexts = blockTexts(localDoc);
        let li = findBlockIndex(localTexts, op.base_hash, op.hint);
        if (li === null) {
          if (op.hint !== undefined && op.hint >= 0 && op.hint < localDoc.nodes.length) li = op.hint;
          else if (result.index >= 0 && result.index < localDoc.nodes.length) li = result.index;
        }
        if (li !== null && baseContent !== null) {
          const localBlock = localDoc.nodes[li].text;
          if (localBlock !== result.content) {
            if (localBlock === baseContent) {
              localDoc.nodes[li].text = result.content;
              localChanged = true;
            } else {
              const merged = mergeBlockText(baseContent, localBlock, result.content);
              if (merged.text !== localBlock) {
                localDoc.nodes[li].text = merged.text;
                localChanged = true;
              }
            }
          }
        } else if (li === null) {
          needResync = true;
        }
      } else if (op.op === 'update_cell') {
        const baseBlock = baseline.find((b) => blockTextFingerprint(b) === op.base_hash) ?? null;
        const baseTable = baseBlock ? parseTableBlock(baseBlock) : null;
        const baseCell = baseTable ? tableCell(baseTable, op.row, op.col) : null;
        let bi = localTableIndex(baseline, op.base_hash, op.hint, op.row, op.col, op.base_cell_hash);
        if (bi === null && result.index >= 0 && result.index < baseline.length) bi = result.index;
        if (bi !== null && typeof result.content === 'string') baseline[bi] = result.content;
        else needResync = true;
        const localTexts = blockTexts(localDoc);
        let li = localTableIndex(localTexts, op.base_hash, op.hint, op.row, op.col, op.base_cell_hash);
        if (li === null && result.index >= 0 && result.index < localDoc.nodes.length) li = result.index;
        if (li !== null) {
          const block = localDoc.nodes[li].text;
          const table = parseTableBlock(block);
          const localCell = table ? tableCell(table, op.row, op.col) : null;
          const remoteCell = typeof result.cell_content === 'string' ? result.cell_content : '';
          if (table && localCell !== null) {
            if (localCell.trim() !== remoteCell.trim()) {
              if (baseCell === null || cellHash(localCell) === cellHash(baseCell)) {
                const updated = updateTableCell(block, op.row, op.col, remoteCell);
                if (updated !== null) {
                  localDoc.nodes[li].text = updated;
                  localChanged = true;
                }
              } else {
                const merged = mergeBlockText(baseCell, localCell, remoteCell);
                const updated = updateTableCell(block, op.row, op.col, merged.text);
                if (updated !== null) {
                  localDoc.nodes[li].text = updated;
                  localChanged = true;
                }
              }
            }
          }
        } else {
          needResync = true;
        }
      } else if (op.op === 'delete') {
        const bi = findBlockIndex(baseline, op.base_hash, op.hint);
        if (bi !== null) baseline[bi] = result.content;
        else if (result.index >= 0 && result.index <= baseline.length) {
          baseline.splice(result.index, 0, result.content);
        } else needResync = true;
      } else if (op.op === 'move') {
        const bi = findBlockIndex(baseline, op.base_hash, op.hint);
        if (bi !== null) {
          const [text] = baseline.splice(bi, 1);
          const pos = result.index >= 0 && result.index <= baseline.length ? result.index : baseline.length;
          baseline.splice(pos, 0, text);
        } else needResync = true;
      }
    }
    noteBaseBlocks.set(uid, baseline);
    setNoteBase(
      uid,
      updatedAt || (noteBases.get(uid)?.updatedAt ?? ''),
      renderBaselineMarkdown(baseline, baseMarkdown.endsWith('\n')),
    );
    if (snapshot) snapshot = { ...snapshot, version };
    let latestLocal = localMarkdown;
    if (localChanged) {
      latestLocal = renderBlockDoc(localDoc);
      pendingNotes.set(uid, { markdown: latestLocal, mergedFromRemote: true });
      patchSnapshotNote(uid, latestLocal, updatedAt);
      await announceNoteChange(uid, latestLocal, updatedAt, version, 'note-text');
    }
    if (conflicts > 0) {
      try {
        await sendEvent('vault:conflict', { note_uid: uid, count: conflicts });
      } catch {
        // Conflict notices are advisory.
      }
    }
    lastVersion = version;
    lastSyncedAt = Math.floor(now() / 1000);
    persistAckedNote(uid, latestLocal, updatedAt);
    const ackBlocks = Array.isArray(message.blocks)
      ? (message.blocks as unknown[]).filter((h): h is string => typeof h === 'string')
      : null;
    const baselineHashes = baseline.map((b) => blockTextFingerprint(b));
    if (
      needResync ||
      (ackBlocks !== null &&
        (ackBlocks.length !== baselineHashes.length ||
          ackBlocks.some((h, i) => h !== baselineHashes[i])))
    ) {
      requestNoteBlocks(uid);
    } else if (pending || localChanged) {
      const localBlocks = blockTexts(parseBlockDoc(latestLocal));
      if (diffBlocks(baseline, localBlocks).length > 0) {
        pendingNotes.set(uid, {
          markdown: latestLocal,
          mergedFromRemote: pending?.mergedFromRemote ?? false,
        });
        transmitNote(uid, latestLocal, updatedAt || noteBases.get(uid)?.updatedAt);
      } else if (pending && pending.markdown === latestLocal) {
        pendingNotes.delete(uid);
      }
    }
    if (phase !== 'connected') setPhase('connected', true);
  }

  async function handleRemoteBlockOps(message: SocketJson): Promise<void> {
    const uid = typeof message.note_uid === 'string' ? message.note_uid : '';
    if (!uid) return;
    const ops = parseBlockOps(message.ops);
    if (!ops) {
      requestNoteBlocks(uid);
      return;
    }
    const currentBaseline = noteBaseBlocks.get(uid);
    if (!currentBaseline) {
      requestNoteBlocks(uid);
      return;
    }
    const updatedAt = typeof message.updated_at === 'string' ? message.updated_at : '';
    const version = typeof message.version === 'number' ? message.version : lastVersion ?? 0;
    const baseMarkdown = noteBases.get(uid)?.markdown ?? snapshotNote(uid)?.markdown ?? '';
    const pending = pendingNotes.get(uid);
    const localMarkdown = pending?.markdown ?? baseMarkdown;
    const localDoc = parseBlockDoc(localMarkdown);
    const baseline = [...currentBaseline];
    const outcome = applyRemoteOps(localDoc, baseline, ops);
    noteBaseBlocks.set(uid, baseline);
    setNoteBase(
      uid,
      updatedAt || (noteBases.get(uid)?.updatedAt ?? ''),
      renderBaselineMarkdown(baseline, baseMarkdown.endsWith('\n')),
    );
    if (snapshot) snapshot = { ...snapshot, version };
    lastVersion = version;
    lastSyncedAt = Math.floor(now() / 1000);
    if (outcome.needResync) requestNoteBlocks(uid);
    if (outcome.conflicts > 0) {
      try {
        await sendEvent('vault:conflict', { note_uid: uid, count: outcome.conflicts });
      } catch {
        // Conflict notices are advisory.
      }
    }
    let latestLocal = localMarkdown;
    if (outcome.localChanged) {
      latestLocal = renderBlockDoc(localDoc);
      pendingNotes.set(uid, { markdown: latestLocal, mergedFromRemote: true });
      patchSnapshotNote(uid, latestLocal, updatedAt);
      await announceNoteChange(uid, latestLocal, updatedAt, version, 'note-text');
    }
    if (!inFlightNotes.has(uid) && !outcome.needResync) {
      const localBlocks = blockTexts(parseBlockDoc(latestLocal));
      if (diffBlocks(baseline, localBlocks).length > 0) {
        pendingNotes.set(uid, { markdown: latestLocal, mergedFromRemote: true });
        transmitNote(uid, latestLocal, updatedAt || noteBases.get(uid)?.updatedAt);
      } else if (pending && pending.markdown === latestLocal) {
        pendingNotes.delete(uid);
      }
    }
  }

  async function handleNoteBlocksState(message: SocketJson): Promise<void> {
    const uid = typeof message.note_uid === 'string' ? message.note_uid : '';
    if (!uid) return;
    noteBlocksRequested.delete(uid);
    const blocks = Array.isArray(message.blocks)
      ? (message.blocks as Array<{ content?: unknown }>)
          .map((entry) => (entry && typeof entry.content === 'string' ? entry.content : null))
          .filter((entry): entry is string => entry !== null)
      : [];
    const updatedAt = typeof message.updated_at === 'string' ? message.updated_at : '';
    const version = typeof message.version === 'number' ? message.version : lastVersion ?? 0;
    const oldBaseline = noteBaseBlocks.get(uid);
    const pending = pendingNotes.get(uid);
    const baseMarkdown = noteBases.get(uid)?.markdown ?? snapshotNote(uid)?.markdown ?? '';
    const localMarkdown = pending?.markdown ?? baseMarkdown;
    const localDoc = parseBlockDoc(localMarkdown);
    let localLatest = localMarkdown;
    let localChanged = false;
    let conflicts = 0;
    if (oldBaseline) {
      const working = [...oldBaseline];
      const ops = diffBlocks(working, blocks);
      const outcome = applyRemoteOps(localDoc, working, ops);
      if (outcome.conflicts > 0) conflicts = outcome.conflicts;
      if (outcome.localChanged) {
        localLatest = renderBlockDoc(localDoc);
        localChanged = true;
      }
    }
    noteBaseBlocks.set(uid, blocks);
    setNoteBase(
      uid,
      updatedAt || (noteBases.get(uid)?.updatedAt ?? ''),
      renderBaselineMarkdown(blocks, baseMarkdown.endsWith('\n')),
    );
    if (snapshot) snapshot = { ...snapshot, version };
    lastVersion = version;
    lastSyncedAt = Math.floor(now() / 1000);
    if (localChanged) {
      pendingNotes.set(uid, { markdown: localLatest, mergedFromRemote: true });
      patchSnapshotNote(uid, localLatest, updatedAt);
      await announceNoteChange(uid, localLatest, updatedAt, version, 'note-text');
    }
    if (conflicts > 0) {
      try {
        await sendEvent('vault:conflict', { note_uid: uid, count: conflicts });
      } catch {
        // Conflict notices are advisory.
      }
    }
    if (!inFlightNotes.has(uid)) {
      const localBlocks = blockTexts(parseBlockDoc(localLatest));
      if (diffBlocks(blocks, localBlocks).length > 0) {
        pendingNotes.set(uid, { markdown: localLatest, mergedFromRemote: true });
        transmitNote(uid, localLatest, updatedAt || noteBases.get(uid)?.updatedAt);
      } else if (pending && pending.markdown === localLatest) {
        pendingNotes.delete(uid);
      }
    }
  }

  function handleNoteError(message: SocketJson): void {
    const uid = typeof message.note_uid === 'string' ? message.note_uid : '';
    const code = typeof message.code === 'string' ? message.code : '';
    if (uid) {
      const req = typeof message.req === 'number' ? message.req : undefined;
      const flight = inFlightNotes.get(uid);
      const current = req === undefined || !flight || flight.req === req;
      if (current) {
        inFlightNotes.delete(uid);
        if (code === 'invalid_patch') {
          // The server could not apply the patch: resend the body in full.
          forceFullNotes.add(uid);
          const pending = pendingNotes.get(uid);
          if (pending) transmitNote(uid, pending.markdown, noteBases.get(uid)?.updatedAt);
        } else {
          pendingNotes.delete(uid);
        }
      }
    }
    if (code === 'not_found' || code === 'too_large') {
      lastError = typeof message.message === 'string' && message.message ? message.message : '笔记同步失败';
    }
  }

  function phaseStatus(): VaultLiveStatusDto {
    const session = host.getSession();
    return {
      phase,
      connected,
      server_url: session ? displayServerUrl(session.serverUrl || host.origin) : null,
      last_error: lastError,
      last_synced_at: lastSyncedAt,
      last_version: lastVersion,
    };
  }

  function publishStatus(): void {
    void sendEvent('vault:sync-status', phaseStatus());
  }

  function setPhase(next: string, isConnected: boolean, error: string | null = null): void {
    phase = next;
    connected = isConnected;
    lastError = error;
    publishStatus();
  }

  function sessionOrThrow(): Session {
    const session = host.getSession();
    if (!session) throw errorOf('UNAUTHORIZED', '请先登录');
    return session;
  }

  async function authFetch(method: string, path: string, body?: unknown): Promise<any> {
    let session = sessionOrThrow();
    const url = `${host.origin}${path}`;
    const send = (token: string): Promise<Response> => {
      const init: RequestInit = {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      return host.fetchImpl(url, init);
    };
    let response: Response;
    try {
      response = await send(session.access);
      if (response.status === 401) {
        try {
          session = await refreshSessionSingleFlight(session, host.fetchImpl);
          host.setSession(session);
        } catch (error) {
          if (isTransientAuthError(error)) {
            // Network / server hiccup: keep the session so a later call retries.
            throw errorOf('NETWORK', '无法连接服务器，请检查网络');
          }
          host.setSession(null);
          host.onSessionLost();
          throw errorOf('UNAUTHORIZED', '登录已过期，请重新登录');
        }
        response = await send(session.access);
      }
    } catch (error) {
      if (isCommandError(error)) throw error;
      throw errorOf('NETWORK', '无法连接服务器，请检查网络');
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const code = payload && typeof payload.error === 'string' ? payload.error : `http_${response.status}`;
      const message =
        payload && typeof payload.message === 'string' && payload.message
          ? payload.message
          : `服务器返回 ${response.status}`;
      if (response.status === 401) {
        host.setSession(null);
        host.onSessionLost();
      }
      throw errorOf(code, message);
    }
    return payload;
  }

  interface VaultSummary {
    exists: boolean;
    version: number;
    folders: unknown[];
    notes: unknown[];
    counts: VaultCountsDto;
  }

  async function fetchSummary(): Promise<VaultSummary> {
    const body = await authFetch('GET', '/api/vault');
    const folders = Array.isArray(body?.folders) ? body.folders : [];
    const notes = Array.isArray(body?.notes) ? body.notes : [];
    return {
      exists: Boolean(body?.exists),
      version: typeof body?.version === 'number' ? body.version : 0,
      folders,
      notes,
      counts:
        body?.counts && typeof body.counts === 'object'
          ? {
              folders: Number(body.counts.folders) || 0,
              notes: Number(body.counts.notes) || 0,
            }
          : { folders: folders.length, notes: notes.length },
    };
  }

  async function fetchSnapshot(): Promise<VaultSnapshot> {
    const body = await authFetch('GET', '/api/vault/snapshot');
    return normalizeVaultSnapshot(body);
  }

  async function resolveIds(uids: readonly string[]): Promise<Record<string, number>> {
    const wanted = uids.filter((uid) => !uidToId.has(uid));
    if (wanted.length > 0) {
      try {
        const tree = (await host.rpc('list_tree', { dbPath: 'z-notes-web' })) as unknown;
        if (Array.isArray(tree)) {
          for (const entry of tree) {
            const node =
              entry && typeof entry === 'object' ? (entry as { node?: Record<string, unknown> }).node : null;
            if (!node || typeof node.uid !== 'string') continue;
            if (node.node_type === 'note' && typeof node.id === 'number') {
              uidToId.set(node.uid, node.id);
            }
          }
        }
      } catch {
        // Mapping is best-effort: vault:changed still triggers a refresh.
      }
    }
    const out: Record<string, number> = {};
    for (const uid of uids) {
      const id = uidToId.get(uid);
      if (id !== undefined) out[uid] = id;
    }
    return out;
  }

  function isSelfEcho(noteUid: string, after: VaultSnapshot): boolean {
    let id = uidToId.get(noteUid);
    if (id === undefined) {
      // The first local save may land before the uid map was learned (the
      // map fills from `list_tree` only when a remote change needs it).
      for (const [candidate, written] of selfWrites) {
        if (now() - written.at > SELF_WRITE_TTL_MS) {
          selfWrites.delete(candidate);
          continue;
        }
        const note = after.notes.find((entry) => entry.uid === noteUid);
        if (note && note.markdown === written.markdown) {
          id = candidate;
          break;
        }
      }
      if (id === undefined) return false;
    }
    const written = selfWrites.get(id);
    if (!written) return false;
    if (now() - written.at > SELF_WRITE_TTL_MS) {
      selfWrites.delete(id);
      return false;
    }
    const note = after.notes.find((entry) => entry.uid === noteUid);
    return !!note && note.markdown === written.markdown;
  }

  async function adoptSnapshot(
    incoming: VaultSnapshot,
    reason: string,
    options: { emitChange: boolean },
  ): Promise<void> {
    const before = snapshot ?? emptySnapshot();
    let after = normalizeVaultSnapshot({ ...vaultSnapshotDto(incoming), version: incoming.version });
    const hadBaseline = baselineReady;
    // A fresh full snapshot supersedes any frame still on the wire; its late
    // ack/conflict is ignored via `req`, and reconciled edits are resent below.
    inFlightNotes.clear();
    stateRequested.clear();
    noteBlocksRequested.clear();
    // A full snapshot can arrive from another device's bulk save while this
    // tab still has an unacknowledged per-note edit: keep both edits by
    // merging the pending local body into the snapshot copy and resending it.
    const reconciled: string[] = [];
    /** uids whose pending edit the snapshot already contains (our own echo). */
    const ownEcho = new Set<string>();
    if (baselineReady && pendingNotes.size > 0) {
      for (const [uid, pending] of [...pendingNotes]) {
        const remoteNote = after.notes.find((note) => note.uid === uid);
        if (!remoteNote) continue;
        if (remoteNote.markdown === pending.markdown) {
          pendingNotes.delete(uid);
          ownEcho.add(uid);
          continue;
        }
        const base = noteBases.get(uid);
        const localUpdatedAt = base?.updatedAt ?? remoteNote.updated_at;
        const merged = mergeNoteText(
          base?.markdown ?? null,
          pending.markdown,
          remoteNote.markdown,
          localUpdatedAt,
          remoteNote.updated_at,
        );
        after = {
          ...after,
          notes: after.notes.map((note) =>
            note.uid === uid ? { ...note, markdown: merged, updated_at: remoteNote.updated_at } : note,
          ),
        };
        if (merged !== remoteNote.markdown) {
          pendingNotes.set(uid, { markdown: merged, mergedFromRemote: true });
          reconciled.push(uid);
        } else {
          pendingNotes.delete(uid);
        }
      }
    }
    snapshot = after;
    refreshNoteBases(after);
    lastVersion = after.version;
    lastSyncedAt = Math.floor(now() / 1000);
    baselineReady = true;
    for (const uid of reconciled) {
      const base = noteBases.get(uid);
      transmitNote(uid, pendingNotes.get(uid)?.markdown ?? '', base?.updatedAt);
    }
    if (!options.emitChange || !hadBaseline) return;
    const { changedNoteUids, removedUids } = classifyVaultChanges(before, after);
    const reconciledSet = new Set(reconciled);
    const remoteChanged = changedNoteUids.filter(
      (uid) => !ownEcho.has(uid) && (reconciledSet.has(uid) || !isSelfEcho(uid, after)),
    );
    const preferencesChanged =
      JSON.stringify(before.preferences ?? null) !== JSON.stringify(after.preferences ?? null);
    if (remoteChanged.length === 0 && removedUids.length === 0 && !preferencesChanged) return;
    const changedNoteIds = remoteChanged.length > 0 ? await resolveIds(remoteChanged) : {};
    const payload: VaultChangedPayload = {
      reason,
      note_uids: remoteChanged,
      changed_note_ids: Object.values(changedNoteIds),
      removed_uids: removedUids,
      version: after.version,
    };
    await sendEvent('vault:changed', payload);
    for (const id of Object.values(changedNoteIds)) {
      await sendEvent('sync:doc-update', { doc_id: `note-${id}`, note_id: id });
    }
  }

  function sendFrame(frame: Record<string, unknown>): boolean {
    if (!socket) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  async function sendSave(): Promise<void> {
    if (!connected || !socket) return;
    if (!snapshot) {
      try {
        await adoptSnapshot(await fetchSnapshot(), 'merge', { emitChange: false });
      } catch {
        return;
      }
    }
    if (!snapshot) return;
    if (sendFrame({ type: 'save', base_version: snapshot.version, snapshot: vaultSnapshotDto(snapshot) })) {
      if (phase !== 'syncing') {
        phase = 'syncing';
        publishStatus();
      }
    }
  }

  async function refreshThenSave(): Promise<void> {
    try {
      const latest = await fetchSnapshot();
      if (latest.version > (snapshot?.version ?? -1)) {
        await adoptSnapshot(latest, 'remote', { emitChange: true });
      }
    } catch {
      // Use the cached snapshot and version; the socket resyncs on reconnect.
    }
    await sendSave();
  }

  function pushNow(): void {
    pushWanted = false;
    if (!started || !connected) {
      pushWanted = true;
      return;
    }
    void refreshThenSave();
  }

  function handleConflict(message: SocketJson): void {
    if (typeof message.version === 'number') lastVersion = message.version;
    void (async () => {
      const cloud = normalizeVaultSnapshot({
        ...(message.snapshot && typeof message.snapshot === 'object' ? (message.snapshot as object) : {}),
        version: typeof message.version === 'number' ? message.version : 0,
      });
      const local = snapshot ?? emptySnapshot();
      if (snapshotFingerprint(cloud) === snapshotFingerprint(local)) {
        await adoptSnapshot(cloud, 'remote', { emitChange: false });
        setPhase('connected', true);
        return;
      }
      try {
        const mergedRaw = await authFetch('POST', '/api/vault/merge', {
          snapshot: vaultSnapshotDto(local),
          preview: false,
        });
        const merged = normalizeVaultSnapshot(mergedRaw);
        await adoptSnapshot(merged, 'merge', { emitChange: true });
        // The merge persisted the merged snapshot: adopt its version and
        // return to the connected state (the server broadcasts the change to
        // every other device itself).
        lastSyncedAt = Math.floor(now() / 1000);
        setPhase('connected', true);
        if (pushWanted) pushNow();
      } catch (error) {
        const message = isCommandError(error) ? error.message : '合并笔记失败';
        setPhase('error', false, message);
      }
    })();
  }

  function handleMessage(data: unknown): void {
    let message: SocketJson;
    try {
      const text = typeof data === 'string' ? data : String(data);
      message = JSON.parse(text) as SocketJson;
    } catch {
      return;
    }
    switch (message.type) {
      case 'snapshot':
      case 'update': {
        if (!message.snapshot || typeof message.snapshot !== 'object') return;
        if (message.patches === true) serverSupportsPatch = true;
        if (message.blockSync === true) serverSupportsBlockSync = true;
        const incoming = normalizeVaultSnapshot({
          ...(message.snapshot as object),
          version: typeof message.version === 'number' ? message.version : 0,
        });
        const isBaseline = !baselineReady;
        const same = snapshot !== null && snapshotFingerprint(snapshot) === snapshotFingerprint(incoming);
        const isUpdate = message.type === 'update';
        void adoptSnapshot(incoming, isUpdate ? 'remote' : 'merge', {
          emitChange: !isBaseline && !same,
        }).then(() => {
          if (!connected || phase === 'connecting' || phase === 'error') setPhase('connected', true);
          if (pushWanted) pushNow();
        });
        break;
      }
      case 'ack': {
        if (typeof message.version === 'number') {
          lastVersion = message.version;
          if (snapshot) snapshot = { ...snapshot, version: message.version };
        }
        lastSyncedAt = Math.floor(now() / 1000);
        setPhase('connected', true);
        if (pushWanted) pushNow();
        break;
      }
      case 'conflict':
        handleConflict(message);
        break;
      case 'note-text':
        void handleRemoteNoteText(message);
        break;
      case 'note-block-ack':
        void handleNoteBlockAck(message);
        break;
      case 'note-block-ops':
        void handleRemoteBlockOps(message);
        break;
      case 'note-blocks-state':
        void handleNoteBlocksState(message);
        break;
      case 'note-text-state':
        stateRequested.delete(typeof message.note_uid === 'string' ? message.note_uid : '');
        void handleRemoteNoteText(message);
        break;
      case 'note-conflict':
        void handleNoteConflict(message);
        break;
      case 'note-ack':
        handleNoteAck(message);
        break;
      case 'note-error':
        handleNoteError(message);
        break;
      case 'ping':
        sendFrame({ type: 'pong' });
        break;
      case 'pong':
        break;
      case 'error': {
        const code = typeof message.code === 'string' ? message.code : '';
        const text = typeof message.message === 'string' ? message.message : '';
        if (code === 'session_revoked') {
          // The server also reports `session_revoked` when the 15-minute
          // access token simply expired. Rotate the token once before giving
          // up: a valid refresh keeps the live channel running; a rejected
          // refresh means the device/session really is gone.
          void handleSessionRevoked();
          return;
        }
        lastError = text || '同步出错，请稍后重试';
        phase = 'error';
        connected = false;
        publishStatus();
        break;
      }
      default:
        break;
    }
  }

  function socketUrl(session: Session): string {
    const base = websocketOrigin(session.serverUrl || host.origin);
    return `${base}/api/web/vault?token=${encodeURIComponent(session.access)}`;
  }

  function stopSocket(): void {
    started = false;
    closedByUs = true;
    connecting = false;
    reconnectNeedsRefresh = false;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    const current = socket;
    socket = null;
    if (current) {
      try {
        current.close();
      } catch {
        // Already closed.
      }
    }
  }

  /** The session is finished: stop reconnecting, report, show `error`. */
  function loseSession(): void {
    stopSocket();
    host.setSession(null);
    host.onSessionLost();
    lastError = '登录状态已失效，请重新登录';
    phase = 'error';
    connected = false;
    publishStatus();
  }

  /**
   * Connect once a fresh access token is stored.
   *
   * A drop is usually the server closing the socket because the 15-minute
   * access token expired, so after an unexpected close (or when the stored
   * session is older than 12 minutes) the token is rotated first through the
   * single-flight refresh shared with RPC and collab identity. That keeps the
   * rotating refresh token from ever being presented twice.
   */
  function connect(): void {
    if (!started || socket || connecting) return;
    const session = host.getSession();
    if (!session) {
      stopSocket();
      setPhase('offline', false);
      return;
    }
    const stale = sessionNeedsRefresh(session);
    const force = reconnectNeedsRefresh;
    reconnectNeedsRefresh = false;
    if (!stale && !force) {
      dial();
      return;
    }
    connecting = true;
    if (phase !== 'connecting') setPhase('connecting', false);
    void refreshSessionSingleFlight(session, host.fetchImpl).then(
      (next) => {
        connecting = false;
        host.setSession(next);
        if (started) dial();
      },
      (error: unknown) => {
        connecting = false;
        if (!started) return;
        if (isTransientAuthError(error)) {
          // Offline or server hiccup: keep the session and back off.
          lastError = '无法刷新登录状态，正在重试';
          publishStatus();
          reconnectNeedsRefresh = true;
          scheduleRetry();
          return;
        }
        loseSession();
      },
    );
  }

  /** Dial the vault socket with the stored (fresh) session. */
  function dial(): void {
    if (!started || socket) return;
    const session = host.getSession();
    if (!session) {
      stopSocket();
      setPhase('offline', false);
      return;
    }
    const factory: SocketFactory =
      host.socketFactory ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    let current: SocketLike;
    serverSupportsPatch = false;
    serverSupportsBlockSync = false;
    noteBlocksRequested.clear();
    try {
      current = factory(socketUrl(session));
    } catch (error) {
      setPhase('error', false, error instanceof Error ? error.message : '无法连接同步服务器');
      reconnectNeedsRefresh = true;
      scheduleRetry();
      return;
    }
    socket = current;
    if (phase !== 'connecting') setPhase('connecting', false);
    current.addEventListener('open', () => {
      if (socket !== current) return;
      attempt = 0;
    });
    current.addEventListener('message', (event: { data?: unknown }) => {
      if (socket !== current) return;
      handleMessage(event?.data);
    });
    current.addEventListener('close', () => {
      if (socket !== current) return;
      socket = null;
      connected = false;
      if (!started || closedByUs) return;
      phase = 'connecting';
      lastError = '与同步服务器的连接已断开，正在重连';
      publishStatus();
      // Unexpected drop: rotate the token before the next attempt.
      reconnectNeedsRefresh = true;
      scheduleRetry();
    });
    current.addEventListener('error', () => {
      // The close handler schedules the retry.
    });
  }

  function scheduleRetry(): void {
    if (!started) return;
    if (retryTimer) clearTimeout(retryTimer);
    const delay = RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)];
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (started) {
        closedByUs = false;
        connect();
      }
    }, delay);
  }

  /**
   * The server sent `session_revoked`. It also sends this when the access
   * token simply expired, so try one refresh: a valid refresh keeps the live
   * channel; a rejected one ends the session.
   */
  async function handleSessionRevoked(): Promise<void> {
    if (connecting) return;
    const session = host.getSession();
    // Detach the dead socket without flipping `started` off.
    const current = socket;
    socket = null;
    connected = false;
    if (current) {
      try {
        current.close();
      } catch {
        // Already closed.
      }
    }
    if (!session || !started) {
      loseSession();
      return;
    }
    connecting = true;
    if (phase !== 'connecting') {
      phase = 'connecting';
      publishStatus();
    }
    void refreshSessionSingleFlight(session, host.fetchImpl).then(
      (next) => {
        connecting = false;
        host.setSession(next);
        if (!started) return;
        closedByUs = false;
        attempt = 0;
        dial();
      },
      (error: unknown) => {
        connecting = false;
        if (!started) return;
        if (isTransientAuthError(error)) {
          // Cannot tell whether the session is gone: keep it, back off and
          // rotate again on the next attempt.
          reconnectNeedsRefresh = true;
          scheduleRetry();
          return;
        }
        loseSession();
      },
    );
  }

  return {
    async status(serverUrl?: string): Promise<VaultSyncStateDto> {
      const session = sessionOrThrow();
      const info = await fetchSummary();
      const cloudSnapshot = normalizeVaultSnapshot({
        version: info.version,
        folders: info.folders,
        notes: info.notes,
      });
      const cloudCounts = info.counts;
      const cloudExists = info.exists && (cloudCounts.folders > 0 || cloudCounts.notes > 0);
      const local = snapshot ?? cloudSnapshot;
      const live = phaseStatus();
      const email = session.email || null;
      const server =
        serverUrl && /^https?:\/\//.test(serverUrl)
          ? serverUrl
          : displayServerUrl(session.serverUrl || host.origin);
      return {
        local_is_pristine: false,
        local_counts: { folders: local.folders.length, notes: local.notes.length },
        cloud_exists: cloudExists,
        cloud_version: info.exists ? info.version : null,
        cloud_counts: cloudCounts,
        recommendation: 'choose',
        // In the browser the server snapshot *is* the local vault: there is no
        // second copy that could conflict, so the first-sync dialog is skipped.
        already_synced: true,
        initialized: true,
        email,
        last_synced_at: live.last_synced_at ?? Math.floor(now() / 1000),
        server_url: server,
        live_phase: live.phase,
        live_connected: live.connected,
        local_tree: vaultTree(local),
        cloud_tree: vaultTree(cloudSnapshot),
      };
    },

    async upload(): Promise<VaultSyncResultDto> {
      const local = snapshot ?? (await fetchSnapshot());
      const answer = await authFetch('PUT', '/api/vault/snapshot', vaultSnapshotDto(local));
      const version = typeof answer?.version === 'number' ? answer.version : local.version + 1;
      const counts: VaultCountsDto = answer?.counts
        ? { folders: Number(answer.counts.folders) || 0, notes: Number(answer.counts.notes) || 0 }
        : vaultCounts(local);
      await adoptSnapshot({ ...local, version }, 'upload', { emitChange: false });
      return vaultSyncResult(version, counts, 'upload', now());
    },

    async pull(): Promise<VaultSyncResultDto> {
      const cloud = await fetchSnapshot();
      if (cloud.folders.length === 0 && cloud.notes.length === 0) {
        throw errorOf('NOT_FOUND', '服务器上还没有这个账号的笔记，无法用服务器内容覆盖本机');
      }
      await adoptSnapshot(cloud, 'pull', { emitChange: true });
      return vaultSyncResult(cloud.version, vaultCounts(cloud), 'pull', now());
    },

    async mergePreview(): Promise<VaultMergePreviewDto> {
      const cloud = await fetchSnapshot();
      const local = snapshot ?? cloud;
      const mergedRaw = await authFetch('POST', '/api/vault/merge', {
        snapshot: vaultSnapshotDto(local),
        preview: true,
      });
      const merged = normalizeVaultSnapshot(mergedRaw);
      const counts: VaultCountsDto = mergedRaw?.counts
        ? { folders: Number(mergedRaw.counts.folders) || 0, notes: Number(mergedRaw.counts.notes) || 0 }
        : vaultCounts(merged);
      const localTree = vaultTree(local);
      const cloudTree = vaultTree(cloud);
      const mergedTree = vaultTree(merged);
      return {
        local: localTree,
        cloud: cloudTree,
        merged: mergedTree,
        merged_snapshot: vaultSnapshotDto(merged),
        changes: diffVaultSnapshots(local, cloud, merged),
        counts,
        cloud_version: cloud.version,
        local_count: localTree.counts.folders + localTree.counts.notes,
        cloud_count: cloudTree.counts.folders + cloudTree.counts.notes,
      };
    },

    async mergeApply(): Promise<VaultSyncResultDto> {
      const local = snapshot ?? (await fetchSnapshot());
      const mergedRaw = await authFetch('POST', '/api/vault/merge', {
        snapshot: vaultSnapshotDto(local),
        preview: false,
      });
      const merged = normalizeVaultSnapshot(mergedRaw);
      const counts: VaultCountsDto = mergedRaw?.counts
        ? { folders: Number(mergedRaw.counts.folders) || 0, notes: Number(mergedRaw.counts.notes) || 0 }
        : vaultCounts(merged);
      await adoptSnapshot(merged, 'merge', { emitChange: true });
      return vaultSyncResult(merged.version, counts, 'merge', now());
    },

    /** Keep only the server's (or the client's) exclusive items in the merge. */
    async mergeKeep(_serverUrl: string | undefined, keep: 'all' | 'server' | 'client'): Promise<VaultSyncResultDto> {
      if (keep === 'all') {
        return this.mergeApply();
      }
      // Browser vault == server snapshot; compute the merged preview without
      // writing, drop the items exclusive to the other side, then PUT once.
      const cloud = await fetchSnapshot();
      const local = snapshot ?? cloud;
      const mergedRaw = await authFetch('POST', '/api/vault/merge', {
        snapshot: vaultSnapshotDto(local),
        preview: true,
      });
      const merged = normalizeVaultSnapshot(mergedRaw);
      const changes = diffVaultSnapshots(local, cloud, merged);
      const removed = new Set<string>();
      for (const change of changes) {
        if (keep === 'server' && change.kind === 'local-only') removed.add(change.uid);
        else if (keep === 'client' && change.kind === 'remote-only') removed.add(change.uid);
      }
      // Drop descendants of removed folders/notes (folders and notes alike).
      let grew = true;
      while (grew) {
        grew = false;
        for (const folder of merged.folders) {
          if (folder.parent_uid && removed.has(folder.parent_uid) && !removed.has(folder.uid)) {
            removed.add(folder.uid);
            grew = true;
          }
        }
        for (const note of merged.notes) {
          if (removed.has(note.parent_uid) && !removed.has(note.uid)) {
            removed.add(note.uid);
            grew = true;
          }
        }
      }
      const narrowed = normalizeVaultSnapshot({
        ...vaultSnapshotDto(merged),
        folders: merged.folders.filter((folder) => !removed.has(folder.uid)),
        notes: merged.notes.filter((note) => !removed.has(note.uid) && !removed.has(note.parent_uid)),
      });
      const answer = await authFetch('PUT', '/api/vault/snapshot', vaultSnapshotDto(narrowed));
      const version = typeof answer?.version === 'number' ? answer.version : narrowed.version + 1;
      const withVersion = { ...narrowed, version };
      const counts: VaultCountsDto = answer?.counts
        ? { folders: Number(answer.counts.folders) || 0, notes: Number(answer.counts.notes) || 0 }
        : vaultCounts(withVersion);
      await adoptSnapshot(withVersion, 'merge', { emitChange: true });
      return vaultSyncResult(version, counts, 'merge', now());
    },

    async start(): Promise<VaultLiveStatusDto> {
      sessionOrThrow();
      if (started) {
        if (!socket && !retryTimer) {
          closedByUs = false;
          attempt = 0;
          connect();
        }
        return phaseStatus();
      }
      started = true;
      closedByUs = false;
      attempt = 0;
      setPhase('connecting', false);
      connect();
      return phaseStatus();
    },

    async stop(): Promise<VaultLiveStatusDto> {
      stopSocket();
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = null;
      pushWanted = false;
      setPhase('offline', false);
      return phaseStatus();
    },

    async pushLocal(): Promise<VaultLiveStatusDto> {
      if (!started || !connected) pushWanted = true;
      else pushNow();
      return phaseStatus();
    },

    async sendNote(noteUid: string, markdown: string): Promise<VaultLiveStatusDto> {
      const uid = noteUid.trim();
      if (!uid) return phaseStatus();
      // Offline: the IndexedDB cache/outbox already holds the edit; the next
      // full save/merge after reconnect converges it.
      if (!started || !connected || !socket) return phaseStatus();
      const base = noteBases.get(uid);
      const local = snapshotNote(uid);
      const baseUpdatedAt = base?.updatedAt ?? local?.updated_at;
      pendingNotes.set(uid, { markdown, mergedFromRemote: false });
      patchSnapshotNote(uid, markdown, local?.updated_at ?? baseUpdatedAt ?? '');
      // While a frame is in flight the newest body waits in `pendingNotes`
      // and goes out as a compact patch after the ack/conflict.
      if (!inFlightNotes.has(uid)) transmitNote(uid, markdown, baseUpdatedAt);
      return phaseStatus();
    },

    liveStatus(): VaultLiveStatusDto {
      return phaseStatus();
    },

    async record(): Promise<VaultSyncStateDto> {
      const session = host.getSession();
      const local = snapshot ?? emptySnapshot();
      const live = phaseStatus();
      return {
        local_is_pristine: false,
        local_counts: vaultCounts(local),
        cloud_exists: false,
        cloud_version: null,
        cloud_counts: { folders: 0, notes: 0 },
        recommendation: 'choose',
        already_synced: false,
        initialized: false,
        email: session?.email ?? null,
        last_synced_at: live.last_synced_at,
        server_url: session ? displayServerUrl(session.serverUrl || host.origin) : '',
        live_phase: live.phase,
        live_connected: live.connected,
        local_tree: vaultTree(local),
        cloud_tree: { items: [], counts: { folders: 0, notes: 0 }, latest_updated_at: null },
      };
    },

    async noteIds(uids: string[]): Promise<Record<string, number>> {
      return resolveIds(uids);
    },

    async noteDocId(noteUid: string): Promise<string | null> {
      const ids = await resolveIds([noteUid]);
      const id = ids[noteUid];
      return typeof id === 'number' ? `note-${id}` : null;
    },

    async fingerprint(): Promise<string> {
      const local = snapshot ?? (await fetchSnapshot());
      return snapshotFingerprint(local);
    },

    async exportSnapshot(): Promise<VaultSnapshotDto> {
      const cloud = await fetchSnapshot();
      return vaultSnapshotDto(cloud);
    },

    async applySnapshot(input: VaultSnapshotDto): Promise<ApplyReportDto> {
      const snapshotIn = normalizeVaultSnapshot(input);
      const answer = await authFetch('PUT', '/api/vault/snapshot', vaultSnapshotDto(snapshotIn));
      const version = typeof answer?.version === 'number' ? answer.version : snapshotIn.version + 1;
      await adoptSnapshot({ ...snapshotIn, version }, 'merge', { emitChange: true });
      const counts = vaultCounts(snapshotIn);
      return { nodes: counts.folders + counts.notes, folders: counts.folders, notes: counts.notes };
    },

    localNoteSaved(noteId: number, markdown: string): void {
      selfWrites.set(noteId, { markdown, at: now() });
      if (selfWrites.size > 64) {
        const oldest = [...selfWrites.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) selfWrites.delete(oldest[0]);
      }
    },

    notifyLocalSaved(): void {
      if (!started) return;
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = setTimeout(() => {
        pushTimer = null;
        if (started) pushNow();
      }, PUSH_DEBOUNCE_MS);
    },

    close(): void {
      stopSocket();
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = null;
      pushWanted = false;
      phase = 'offline';
      connected = false;
      lastError = null;
      publishStatus();
    },
  };
}

export type { VaultSyncStateDto, VaultSyncResultDto, VaultMergePreviewDto, VaultLiveStatusDto };
