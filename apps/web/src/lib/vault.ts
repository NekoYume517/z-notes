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
import { refreshSession, websocketOrigin, type FetchLike, type Session } from './auth';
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
  liveStatus(): VaultLiveStatusDto;
  record(): Promise<VaultSyncStateDto>;
  noteIds(uids: string[]): Promise<Record<string, number>>;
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
  snapshot?: unknown;
  code?: string;
  message?: string;
  [key: string]: unknown;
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
          session = await refreshSession(session, host.fetchImpl);
          host.setSession(session);
        } catch {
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
    const after = normalizeVaultSnapshot({ ...vaultSnapshotDto(incoming), version: incoming.version });
    const hadBaseline = baselineReady;
    snapshot = after;
    lastVersion = after.version;
    lastSyncedAt = Math.floor(now() / 1000);
    baselineReady = true;
    if (!options.emitChange || !hadBaseline) return;
    const { changedNoteUids, removedUids } = classifyVaultChanges(before, after);
    const remoteChanged = changedNoteUids.filter((uid) => !isSelfEcho(uid, after));
    if (remoteChanged.length === 0 && removedUids.length === 0) return;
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
      case 'ping':
        sendFrame({ type: 'pong' });
        break;
      case 'pong':
        break;
      case 'error': {
        const code = typeof message.code === 'string' ? message.code : '';
        const text = typeof message.message === 'string' ? message.message : '';
        if (code === 'session_revoked') {
          // Stop the socket first, then notify the host (whose teardown would
          // otherwise overwrite the state with offline). The final state stays
          // error so the settings row explains why syncing stopped.
          stopSocket();
          host.onSessionLost();
          lastError = '登录状态已失效，请重新登录';
          phase = 'error';
          connected = false;
          publishStatus();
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

  function connect(): void {
    if (!started) return;
    const session = host.getSession();
    if (!session) {
      stopSocket();
      setPhase('offline', false);
      return;
    }
    const factory: SocketFactory =
      host.socketFactory ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    let current: SocketLike;
    try {
      current = factory(socketUrl(session));
    } catch (error) {
      setPhase('error', false, error instanceof Error ? error.message : '无法连接同步服务器');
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
