/**
 * The browser IPC adapter (N70).
 *
 * The generated desktop bindings call `invoke(command, args)`. This module is
 * the browser implementation of that one function:
 *
 * * ordinary commands go to `POST /api/web/rpc/{command}`;
 * * reads fall back to the IndexedDB cache when the network is gone;
 * * `write_note` queues an offline edit and reports a local version stamp;
 * * `sync:*` commands report the always-on server session;
 * * desktop-only capabilities (opening local files/folders, window chrome) fail
 *   with one actionable sentence instead of a blank screen or a crash.
 *
 * It is deliberately *not* a second UI: everything the shell renders still
 * comes from the desktop Svelte components.
 */

import { emit } from '../shims/event';
import {
  clearSession,
  isTransientAuthError,
  loadSession,
  loginWithPassword,
  logoutSession,
  originOf,
  refreshSessionSingleFlight,
  registerAccount,
  saveSession,
  sessionNeedsRefresh,
  websocketOrigin,
  type FetchLike,
  type Session,
} from './auth';
import {
  openCache,
  type CachedNote,
  type CachedSummary,
  type NoteCache,
} from './cache';
import * as offlineProjection from './offline';
import { callCommand, isNetworkFailure, type CommandError } from './rpc';
import { openNoteSocket, type NoteSocket, type SocketFactory } from './socket';
import { createHistoryApi } from './history';
import { createAiClient, type AiClient } from './ai';
import { runWebNoteTool } from './aiNoteTools';
import { createVaultSync, type VaultSync } from './vault';
import { normalizeAttachmentServerInfo } from '../../../desktop/src/lib/features/sync/attachmentUrl';

const VAULT = 'z-notes-web';
const FLUSH_INTERVAL_MS = 20_000;

export interface BridgeConfig {
  fetchImpl?: FetchLike;
  cache?: NoteCache;
  origin?: string;
  socketFactory?: SocketFactory;
}

interface HostConfig extends Required<Omit<BridgeConfig, 'socketFactory'>> {
  socketFactory?: SocketFactory;
}

let host: HostConfig | null = null;
let cache: NoteCache = openCache();
const sockets = new Map<number, NoteSocket>();
let flushing = false;
let flushTimer: ReturnType<typeof setInterval> | null = null;
let sessionLost = false;
let vault: VaultSync | null = null;
let aiClient: AiClient | null = null;
/** Mutating RPCs mark a short window where the vault socket's echo of our own
 * change is not announced as a remote `vault:changed` (the RPC response
 * already updated the UI's own state). */
let localMutationUntil = 0;
const LOCAL_MUTATION_GRACE_MS = 1_200;

function historyApiInstance() {
  return createHistoryApi({
    fetchImpl: config().fetchImpl,
    origin: config().origin,
    getSession: loadSession,
    setSession: (session) => {
      if (session) saveSession(session);
      else clearSession();
    },
    onSessionLost: () => {
      sessionLost = true;
      teardownSockets();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('znotes:session-lost'));
      }
    },
  });
}

function aiClientInstance(): AiClient {
  if (aiClient) return aiClient;
  aiClient = createAiClient({
    fetchImpl: config().fetchImpl,
    origin: config().origin,
    getSession: loadSession,
    setSession: (session) => {
      if (session) saveSession(session);
      else clearSession();
    },
    emit: (name, payload) => emit(name, payload),
    cancelRemote: (requestId) =>
      callCommand(sessionHost(), 'ai_cancel', { request_id: requestId }),
    onSessionLost: () => {
      sessionLost = true;
      teardownSockets();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('znotes:session-lost'));
      }
    },
  });
  return aiClient;
}

function vaultSyncInstance(): VaultSync {
  if (vault) return vault;
  vault = createVaultSync({
    fetchImpl: config().fetchImpl,
    origin: config().origin,
    getSession: loadSession,
    setSession: (session) => {
      if (session) saveSession(session);
      else clearSession();
    },
    ...(config().socketFactory ? { socketFactory: config().socketFactory } : {}),
    onSessionLost: () => {
      sessionLost = true;
      teardownSockets();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('znotes:session-lost'));
      }
    },
    rpc: (command, args) => callCommand(sessionHost(), command, args),
    persistNote: (noteUid, noteId, markdown, updatedAt) => {
      // Keep the IndexedDB reference copy in step with the realtime body so
      // the note stays readable (and editable) when the network drops.
      if (noteId === null) return;
      void (async () => {
        const existing = await safe(cache.getNote(noteId), null);
        const now = Date.now();
        const parsed = typeof updatedAt === 'string' && updatedAt ? Date.parse(updatedAt) : NaN;
        const note: CachedNote = {
          id: noteId,
          title: offlineProjection.titleFromMarkdown(markdown),
          createdAt: existing?.createdAt ?? now,
          updatedAt: Number.isFinite(parsed) ? parsed : now,
          version: updatedAt || existing?.version || '',
          markdown,
        };
        await rememberNote(note);
      })();
      void noteUid;
    },
    emit: async (name, payload) => {
      // A local RPC mutation's own server broadcast is not a remote change.
      // Realtime per-note edits only ever arrive from another device, so they
      // are never suppressed by the local-mutation grace window.
      const realtime =
        name === 'vault:changed' &&
        !!payload &&
        typeof payload === 'object' &&
        (payload as { reason?: unknown }).reason === 'note-text';
      if (name === 'vault:changed' && !realtime && Date.now() < localMutationUntil) return;
      await emit(name, payload);
    },
  });
  return vault;
}

function markLocalMutation(): void {
  localMutationUntil = Date.now() + LOCAL_MUTATION_GRACE_MS;
}

function noteVaultSaved(noteId: number, content: string): void {
  const instance = vaultSyncInstance();
  instance.localNoteSaved(noteId, content);
  instance.notifyLocalSaved();
}

/** Commands whose success changes the vault snapshot (own broadcast is silent). */
const MUTATING_RPC = new Set([
  'write_note',
  'save_note',
  'create_note',
  'create_node',
  'capture_note',
  'rename_node',
  'move_node',
  'reorder_node',
  'delete_node',
  'trash_node',
  'update_note_title',
  'set_note_type',
  'set_node_created_at',
  'restore_node',
  'restore_trash',
  'open_daily_note',
  'import_into',
  'import_files',
]);

function config(): HostConfig {
  if (!host) {
    host = {
      fetchImpl: globalThis.fetch.bind(globalThis),
      cache,
      origin: originOf(),
    };
  }
  return host;
}

/** Wire the adapter; `main.ts` calls this once before mounting the app. */
export function configureBridge(options: BridgeConfig = {}): void {
  if (options.cache) cache = options.cache;
  if (options.fetchImpl) config().fetchImpl = options.fetchImpl;
  if (options.origin) config().origin = options.origin;
  if (options.socketFactory) config().socketFactory = options.socketFactory;
  config().cache = cache;
  // A reconfigured transport (tests, a new server) must not keep the old
  // vault socket bound to the previous fetch/session.
  vault?.close();
  vault = null;
  aiClient?.close();
  aiClient = null;
  localMutationUntil = 0;
  const isTest =
    typeof import.meta !== 'undefined' &&
    (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test';
  if (!isTest) installFlushHooks();
}

export function currentSession(): Session | null {
  return loadSession();
}

export function isSessionLost(): boolean {
  return sessionLost;
}

export function markSessionRestored(): void {
  sessionLost = false;
}

function sessionHost() {
  return {
    fetchImpl: config().fetchImpl,
    getSession: loadSession,
    setSession: (session: Session | null) => {
      if (session) saveSession(session);
      else clearSession();
    },
    origin: config().origin,
    onSessionLost: () => {
      sessionLost = true;
      teardownSockets();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('znotes:session-lost'));
      }
    },
  };
}

function teardownSockets(): void {
  for (const socket of sockets.values()) socket.close();
  sockets.clear();
  vault?.close();
}

function statusDto() {
  return {
    phase: 'idle',
    pending_ops: 0,
    pending_segments: 0,
    last_synced_at: null,
    last_error: null,
    server_url: config().origin,
    consecutive_failures: 0,
    retry_at: null,
  } as Record<string, unknown>;
}

function accountInfo() {
  const session = loadSession();
  if (!session) {
    return {
      signed_in: false,
      email: null,
      user_id: null,
      device_id: null,
      server_url: config().origin,
      device_name: '浏览器',
      platform: 'web',
    } as Record<string, unknown>;
  }
  return {
    signed_in: true,
    email: session.email,
    user_id: session.userId,
    device_id: session.deviceId,
    server_url: config().origin,
    device_name: '浏览器',
    platform: 'web',
  } as Record<string, unknown>;
}

function unsupported(command: string, message: string): never {
  throw {
    code: 'INVALID_QUERY',
    message,
    detail: command,
  } satisfies CommandError;
}

function stringArg(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Mirrors `znotes_core::attachments::MAX_ATTACHMENT_BYTES` (50 MiB). */
const MAX_WEB_ATTACHMENT_BYTES = 50 * 1024 * 1024;

function sessionOrigin(session: Session): string {
  return (session.serverUrl || config().origin)
    .replace(/^ws:/i, 'http:')
    .replace(/^wss:/i, 'https:')
    .replace(/\/+$/, '');
}

function loseWebSession(): void {
  clearSession();
  sessionLost = true;
  teardownSockets();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('znotes:session-lost'));
  }
}

/**
 * Obtain a session for a raw HTTP upload. When `force` is true a refresh is
 * attempted regardless of the stored token age (the server just answered 401);
 * a transient refresh failure keeps the session for a later retry, while a
 * rejected refresh signs the browser out.
 */
async function uploadSession(force: boolean): Promise<Session> {
  const current = loadSession();
  if (!current) {
    throw { code: 'UNAUTHORIZED', message: '请先登录' } satisfies CommandError;
  }
  if (!force && !sessionNeedsRefresh(current)) return current;
  try {
    const next = await refreshSessionSingleFlight(current, config().fetchImpl);
    saveSession(next);
    return next;
  } catch (error) {
    if (isTransientAuthError(error)) {
      if (!force) return current;
      throw new Error('无法连接服务器');
    }
    loseWebSession();
    throw { code: 'UNAUTHORIZED', message: '登录已过期，请重新登录' } satisfies CommandError;
  }
}

function bytesArg(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  return new Uint8Array(0);
}

/**
 * Browser implementation of the desktop `import_attachment` command.
 *
 * The shared editor drops/pastes `File` objects and calls this IPC command
 * with the raw bytes. On the desktop it stores the blob in the local vault
 * database; in the browser there is no local vault, so the bytes are uploaded
 * to the account-scoped server endpoint (`POST /api/vault/attachments`) which
 * stores the payload once in the global content-addressed blob table, records
 * the per-account attachment row linked to the snapshot note and returns the
 * metadata the editor turns into an image / attachment card.
 */
async function importWebAttachment(params: Record<string, unknown>): Promise<unknown> {
  const noteIdRaw = params.noteId ?? params.note_id;
  const noteId = typeof noteIdRaw === 'number' ? noteIdRaw : Number(noteIdRaw);
  if (!Number.isFinite(noteId)) {
    throw { code: 'INVALID_QUERY', message: '缺少笔记编号，无法添加附件' } satisfies CommandError;
  }
  const fileName =
    stringArg(params.fileName) ?? stringArg(params.file_name) ?? 'attachment';
  const bytes = bytesArg(params.bytes);
  if (bytes.byteLength > MAX_WEB_ATTACHMENT_BYTES) {
    throw {
      code: 'TOO_LARGE',
      message: '文件过大（上限 50 MB）',
      detail: `size=${bytes.byteLength} max=${MAX_WEB_ATTACHMENT_BYTES}`,
    } satisfies CommandError;
  }
  let session = await uploadSession(false);
  const url =
    `${sessionOrigin(session)}/api/vault/attachments` +
    `?filename=${encodeURIComponent(fileName)}&note_id=${encodeURIComponent(String(noteId))}`;
  const send = async (access: string): Promise<Response> => {
    try {
      return await config().fetchImpl(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${access}` },
        body: bytes as unknown as BodyInit,
      });
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : '无法连接服务器');
    }
  };
  let response = await send(session.access);
  if (response.status === 401) {
    session = await uploadSession(true);
    response = await send(session.access);
    if (response.status === 401) {
      loseWebSession();
      throw { code: 'UNAUTHORIZED', message: '登录已过期，请重新登录' } satisfies CommandError;
    }
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    if (response.status === 413) {
      throw {
        code: 'TOO_LARGE',
        message: '文件过大（上限 50 MB）',
        detail: `size=${bytes.byteLength} max=${MAX_WEB_ATTACHMENT_BYTES}`,
      } satisfies CommandError;
    }
    throw {
      code: typeof body?.error === 'string' ? body.error : `http_${response.status}`,
      message: typeof body?.message === 'string' ? body.message : '附件上传失败',
      detail: typeof body?.detail === 'string' ? body.detail : null,
    } satisfies CommandError;
  }
  const name = typeof body?.name === 'string' ? body.name : '';
  if (!name) {
    throw { code: 'INTERNAL', message: '附件上传响应缺少文件名' } satisfies CommandError;
  }
  const href = typeof body?.href === 'string' ? body.href : `assets/${name}`;
  return {
    id: 0,
    uid: `web-attachment-${name}`,
    node_id: noteId,
    hash: typeof body?.hash === 'string' ? body.hash : '',
    mime: typeof body?.mime === 'string' ? body.mime : null,
    size: Number(body?.size) || bytes.byteLength,
    path: href,
    href,
    filename: typeof body?.filename === 'string' ? body.filename : name,
    kind: typeof body?.kind === 'string' ? body.kind : 'file',
    deduplicated: Boolean(body?.deduplicated),
  };
}

/* -------------------------------------------------------------------------- */
/* Cache projections                                                          */
/* -------------------------------------------------------------------------- */

function parseTime(value: unknown, fallback: number): number {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function markdownFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return '';
  const contents = blocks
    .map((block) => (block && typeof block === 'object' ? (block as Record<string, unknown>).content : ''))
    .filter((content): content is string => typeof content === 'string');
  if (contents.length === 1) return contents[0];
  return contents.filter((content) => content.trim()).join('\n\n');
}

function cacheNoteFromDto(dto: any): CachedNote {
  const node = dto?.node ?? {};
  const now = Date.now();
  const markdown = markdownFromBlocks(dto?.blocks);
  return {
    id: Number(node.id),
    title: typeof node.title === 'string' && node.title ? node.title : offlineProjection.titleFromMarkdown(markdown),
    createdAt: parseTime(node.created_at, now),
    updatedAt: parseTime(node.updated_at, now),
    version: typeof node.updated_at === 'string' ? node.updated_at : '',
    markdown,
  };
}

function summariesFromPage(page: any): CachedSummary[] {
  const rows = Array.isArray(page?.notes) ? page.notes : Array.isArray(page?.items) ? page.items : [];
  return rows.map((row: any) => ({
    id: Number(row.id),
    title: typeof row.title === 'string' ? row.title : '',
    createdAt: parseTime(row.created_at, Date.now()),
    updatedAt: parseTime(row.updated_at, Date.now()),
  }));
}

async function safe<T>(work: Promise<T>, fallback?: T): Promise<T | undefined> {
  try {
    return await work;
  } catch {
    return fallback;
  }
}

async function rememberNote(note: CachedNote): Promise<void> {
  await safe(cache.putNote(note));
  const list = await safe(cache.getList(), null);
  if (list) {
    const summary: CachedSummary = {
      id: note.id,
      title: note.title,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    };
    const index = list.findIndex((entry) => entry.id === note.id);
    if (index >= 0) list[index] = summary;
    else list.unshift(summary);
    await safe(cache.putList(list));
  }
}

/* -------------------------------------------------------------------------- */
/* Live sockets                                                               */
/* -------------------------------------------------------------------------- */

function ensureSocket(noteId: number): void {
  if (sockets.has(noteId) || !loadSession()) return;
  const socket = openNoteSocket({
    session: loadSession()!,
    noteId,
    factory: config().socketFactory,
    sessionProvider: loadSession,
    fetchImpl: config().fetchImpl,
    onText: (text, kind) => {
      void (async () => {
        const cached = await safe(cache.getNote(noteId), null);
        if (!cached || cached.markdown === text) return;
        const now = Date.now();
        await safe(
          cache.putNote({
            ...cached,
            markdown: text,
            title: offlineProjection.titleFromMarkdown(text),
            updatedAt: kind === 'update' ? now : cached.updatedAt,
            version: kind === 'update' ? offlineProjection.offlineVersion(now) : cached.version,
          }),
        );
        if (kind === 'update') {
          void emit('sync:doc-update', { doc_id: `note-${noteId}`, note_id: noteId });
        }
      })();
    },
    onRemoteChange: () => {
      // The event above is the notification; nothing else to do here.
    },
    onClosed: () => {
      sockets.delete(noteId);
    },
  });
  sockets.set(noteId, socket);
}

/* -------------------------------------------------------------------------- */
/* Offline outbox                                                             */
/* -------------------------------------------------------------------------- */

async function saveOffline(noteId: number, content: string, expected: string | null): Promise<unknown> {
  const existing = await safe(cache.getNote(noteId), null);
  if (expected && existing && existing.version && existing.version !== expected) {
    throw {
      code: 'CONFLICT',
      message: '笔记已被外部修改。',
      detail: existing.version,
    } satisfies CommandError;
  }
  const now = Date.now();
  const version = offlineProjection.offlineVersion(now);
  const note: CachedNote = {
    id: noteId,
    title: offlineProjection.titleFromMarkdown(content),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    version,
    markdown: content,
  };
  await safe(cache.putNote(note));
  await rememberNote(note);
  await safe(cache.enqueue({ noteId, content, queuedAt: now }));
  await safe(cache.deleteDraft(noteId));
  return { note_id: noteId, mtime: version };
}

/** Upload queued offline edits in order. Safe to call repeatedly. */
export async function flushOutbox(): Promise<number> {
  if (flushing || !loadSession()) return 0;
  flushing = true;
  let sent = 0;
  try {
    for (const entry of await cache.peekOutbox()) {
      try {
        const data = (await callCommand(sessionHost(), 'write_note', {
          dbPath: VAULT,
          noteId: entry.noteId,
          content: entry.content,
          expectedMtime: null,
        })) as any;
        const cached = await safe(cache.getNote(entry.noteId), null);
        const now = Date.now();
        await safe(
          cache.putNote({
            id: entry.noteId,
            title: offlineProjection.titleFromMarkdown(entry.content),
            createdAt: cached?.createdAt ?? now,
            updatedAt: now,
            version: typeof data?.mtime === 'string' ? data.mtime : offlineProjection.offlineVersion(now),
            markdown: entry.content,
          }),
        );
        if (entry.queueId !== undefined) await safe(cache.removeOutbox(entry.queueId));
        noteVaultSaved(entry.noteId, entry.content);
        sent += 1;
      } catch (error) {
        if (isNetworkFailure(error)) break;
        // A server-side rejection would loop forever: drop it, the body is
        // still in the note cache for the user to retry from the editor.
        if (entry.queueId !== undefined) await safe(cache.removeOutbox(entry.queueId));
      }
    }
  } finally {
    flushing = false;
  }
  return sent;
}

function installFlushHooks(): void {
  if (typeof window === 'undefined' || flushTimer !== null) return;
  window.addEventListener('online', () => {
    void flushOutbox();
  });
  flushTimer = setInterval(() => {
    void flushOutbox();
  }, FLUSH_INTERVAL_MS);
}

/* -------------------------------------------------------------------------- */
/* invoke                                                                     */
/* -------------------------------------------------------------------------- */

async function onlineOrOffline(
  command: string,
  args: Record<string, unknown>,
  readFallback: () => Promise<unknown>,
): Promise<unknown> {
  try {
    return await callCommand(sessionHost(), command, args);
  } catch (error) {
    if (isNetworkFailure(error)) return readFallback();
    throw error;
  }
}

async function listNotes(args: Record<string, unknown>): Promise<unknown> {
  const data = (await onlineOrOffline('list_notes', args, async () => {
    const list = (await cache.getList()) ?? [];
    const page = args.page as any;
    return offlineProjection.pageFromCache(
      list,
      page?.sort ?? 'updated',
      page?.desc ?? true,
      page?.limit ?? 50,
      page?.cursor ?? null,
    );
  })) as any;
  const summaries = summariesFromPage(data);
  if (summaries.length > 0 || !(await cache.getList())) {
    await safe(cache.putList(summaries));
  }
  // Warm the body cache for every listed note, so a later network loss still
  // leaves all visible notes readable and editable offline.
  if (summaries.length > 0) void prefetchBodies(summaries);
  return data;
}

async function prefetchBodies(summaries: CachedSummary[]): Promise<void> {
  const pending = summaries.slice(0, 50).map((summary) => summary.id);
  const worker = async (): Promise<void> => {
    for (let id = pending.shift(); id !== undefined; id = pending.shift()) {
      if (await safe(cache.getNote(id), null)) continue;
      try {
        const dto = await callCommand(sessionHost(), 'get_note', {
          dbPath: VAULT,
          id,
        });
        await rememberNote(cacheNoteFromDto(dto));
      } catch {
        // A single unreadable note must not stop the prefetch of the rest.
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

async function listNotesPage(args: Record<string, unknown>): Promise<unknown> {
  return onlineOrOffline('list_notes_page', args, async () => {
    const list = (await cache.getList()) ?? [];
    const page = args.page as any;
    return offlineProjection.listPageFromCache(
      list,
      page?.filter?.sort ?? 'updated',
      page?.filter?.desc ?? true,
      page?.limit ?? 50,
      page?.cursor ?? null,
    );
  });
}

async function listTreeOrCache(args: Record<string, unknown>): Promise<unknown> {
  return onlineOrOffline('list_tree', args, async () =>
    offlineProjection.treeFromCache(await cache.allNotes()),
  );
}

async function getNote(args: Record<string, unknown>): Promise<unknown> {
  const noteId = Number(args.id);
  try {
    const dto = (await callCommand(sessionHost(), 'get_note', args)) as any;
    const note = cacheNoteFromDto(dto);
    // Keep the offline cache warm without delaying the caller: the body is
    // already in hand and an IndexedDB write must not stall the editor.
    void rememberNote(note);
    ensureSocket(note.id);
    return dto;
  } catch (error) {
    if (!isNetworkFailure(error)) throw error;
    const cached = await cache.getNote(noteId);
    if (!cached) {
      throw {
        code: 'NOT_FOUND',
        message: '当前离线，且本机没有这篇笔记的副本。',
      } satisfies CommandError;
    }
    return offlineProjection.noteDtoFromCache(cached);
  }
}

async function writeNote(args: Record<string, unknown>): Promise<unknown> {
  const noteId = Number(args.noteId);
  const content = typeof args.content === 'string' ? args.content : '';
  const expected = typeof args.expectedMtime === 'string' ? args.expectedMtime : null;
  try {
    const data = (await callCommand(sessionHost(), 'write_note', args)) as any;
    const cached = await safe(cache.getNote(noteId), null);
    const now = Date.now();
    await rememberNote({
      id: noteId,
      title: offlineProjection.titleFromMarkdown(content),
      createdAt: cached?.createdAt ?? now,
      updatedAt: now,
      version: typeof data?.mtime === 'string' ? data.mtime : offlineProjection.offlineVersion(now),
      markdown: content,
    });
    await safe(cache.deleteDraft(noteId));
    sockets.get(noteId)?.send(content);
    noteVaultSaved(noteId, content);
    return data;
  } catch (error) {
    if (!isNetworkFailure(error)) throw error;
    return saveOffline(noteId, content, expected);
  }
}

async function saveDraft(args: Record<string, unknown>): Promise<unknown> {
  const noteId = Number(args.noteId);
  const content = typeof args.content === 'string' ? args.content : '';
  const savedAt = new Date().toISOString();
  const baseMtime = typeof args.baseMtime === 'string' ? args.baseMtime : null;
  await safe(cache.putDraft({ noteId, content, savedAt, baseMtime }));
  try {
    return await callCommand(sessionHost(), 'save_draft', args);
  } catch (error) {
    if (isNetworkFailure(error)) return { note_id: noteId, content, saved_at: savedAt, base_mtime: baseMtime };
    throw error;
  }
}

async function readDraft(args: Record<string, unknown>): Promise<unknown> {
  const noteId = Number(args.noteId);
  try {
    return await callCommand(sessionHost(), 'read_draft', args);
  } catch (error) {
    if (!isNetworkFailure(error)) throw error;
    return cache.getDraft(noteId);
  }
}

async function discardDraft(args: Record<string, unknown>): Promise<unknown> {
  await safe(cache.deleteDraft(Number(args.noteId)));
  try {
    return await callCommand(sessionHost(), 'discard_draft', args);
  } catch (error) {
    if (isNetworkFailure(error)) return true;
    throw error;
  }
}

async function listDrafts(args: Record<string, unknown>): Promise<unknown> {
  try {
    return await callCommand(sessionHost(), 'list_drafts', args);
  } catch (error) {
    if (!isNetworkFailure(error)) throw error;
    const drafts = await cache.allDrafts();
    const notes = await cache.allNotes();
    return drafts.map((draft) => ({
      note_id: draft.noteId,
      title: notes.find((note) => note.id === draft.noteId)?.title ?? '',
      saved_at: draft.savedAt,
      base_mtime: draft.baseMtime,
      note_mtime: notes.find((note) => note.id === draft.noteId)?.version ?? null,
      newer_than_note: false,
    }));
  }
}

async function search(args: Record<string, unknown>): Promise<unknown> {
  try {
    return await callCommand(sessionHost(), 'search', args);
  } catch (error) {
    if (!isNetworkFailure(error)) throw error;
    return {
      items: offlineProjection.searchCache(
        await cache.allNotes(),
        typeof args.query === 'string' ? args.query : '',
        Number(args.limit) || 50,
      ),
      has_more: false,
      next_cursor: null,
      mode: 'substring',
    };
  }
}

async function accountLogin(args: Record<string, unknown>): Promise<unknown> {
  const email = typeof args.email === 'string' ? args.email : '';
  const password = typeof args.password === 'string' ? args.password : '';
  const session = await loginWithPassword(email, password, {
    fetchImpl: config().fetchImpl,
    serverUrl: config().origin,
  });
  markSessionRestored();
  saveSession(session);
  void flushOutbox();
  return accountInfo();
}

/** The one function the generated bindings call. */
export async function invoke<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const params = args ?? {};
  switch (command) {
    case 'open_vault':
      return {
        vault_path: VAULT,
        db_path: VAULT,
        notes_dir: 'notes',
        capture_dir: 'inbox',
      } as T;
    case 'attachment_server_info': {
      // Shared shell resolver for Markdown `assets/<name>` references: the
      // browser has no local vault, so media loads from the server's
      // account attachment endpoint with the access token in the query.
      let session = loadSession();
      if (!session) return null as T;
      if (sessionNeedsRefresh(session)) {
        try {
          session = await refreshSessionSingleFlight(session, config().fetchImpl);
          saveSession(session);
        } catch (error) {
          if (!isTransientAuthError(error)) {
            sessionLost = true;
            teardownSockets();
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('znotes:session-lost'));
            }
            return null as T;
          }
        }
      }
      const baseUrl = (session.serverUrl || config().origin)
        .replace(/^ws:/i, 'http:')
        .replace(/^wss:/i, 'https:');
      return normalizeAttachmentServerInfo({ baseUrl, token: session.access }) as T;
    }
    case 'app_info':
      return { version: 'web-0.1.0', build_time: null } as T;
    case 'storage_usage':
      // The browser has no local vault database; the shared settings storage
      // page asks the server to aggregate the account snapshot and attachment
      // rows instead of showing a hard-coded empty breakdown.
      return (await callCommand(sessionHost(), 'storage_usage', {
        dbPath: stringArg(params.dbPath) ?? VAULT,
      })) as T;
    case 'import_attachment':
      return (await importWebAttachment(params)) as T;
    case 'import_attachment_from_path':
      return unsupported(
        command,
        '浏览器端不能读取本地文件路径，请直接把文件拖入编辑器或点击「附件」选择文件。',
      );
    case 'account_info':
      return accountInfo() as T;
    case 'account_login':
      return (await accountLogin(params)) as T;
    case 'account_logout': {
      const session = loadSession();
      if (session) await logoutSession(session, config().fetchImpl);
      clearSession();
      teardownSockets();
      return accountInfo() as T;
    }
    case 'account_browser_login_start':
    case 'account_browser_login_poll':
    case 'account_browser_login_cancel':
      // The browser build is already a browser session: it never runs the
      // desktop first-launch gate or its device-authorization commands.
      throw {
        code: 'INVALID_QUERY',
        message: '网页端已通过当前会话登录，无需浏览器授权',
      } satisfies CommandError;
    case 'open_browser_url': {
      const url = typeof params.url === 'string' ? params.url.trim() : '';
      if (!/^https?:\/\//i.test(url)) {
        throw {
          code: 'INVALID_QUERY',
          message: '只能打开 http:// 或 https:// 地址',
        } satisfies CommandError;
      }
      if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer');
      return null as T;
    }
    case 'collab_identity': {
      // AppShell polls this every 45 s and reconnects the editor's presence
      // room when the token changes. Rotate a session older than 12 minutes
      // here (single-flight with RPC / vault socket) so the room never
      // captures an access token that is about to expire.
      let session = loadSession();
      if (session && sessionNeedsRefresh(session)) {
        try {
          session = await refreshSessionSingleFlight(session, config().fetchImpl);
          saveSession(session);
        } catch (error) {
          if (isTransientAuthError(error)) {
            // Offline: keep the current identity so the room can keep trying
            // with the token it has; the next poll retries the refresh.
          } else {
            sessionLost = true;
            teardownSockets();
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('znotes:session-lost'));
            }
            return null as T;
          }
        }
      }
      // Whole-vault presence room expects a WebSocket scheme; the web login
      // stores the http(s) origin, so normalise it here (the editor also
      // tolerates http, but ws is the canonical form).
      const wsUrl = session?.serverUrl
        ? session.serverUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
        : session?.serverUrl;
      return (session ? {
        server_url: wsUrl,
        token: session.access,
        role: 'write',
        display_name: session.email,
      } : null) as T;
    }
    case 'sync_status':
    case 'sync_connect':
    case 'sync_now':
    case 'sync_disconnect':
    case 'sync_apply_local_note':
      return statusDto() as T;
    case 'vault_sync_status':
      return (await vaultSyncInstance().status(stringArg(params.serverUrl))) as T;
    case 'vault_sync_upload':
      markLocalMutation();
      return (await vaultSyncInstance().upload(stringArg(params.serverUrl))) as T;
    case 'vault_sync_pull':
      return (await vaultSyncInstance().pull(stringArg(params.serverUrl))) as T;
    case 'vault_sync_merge_preview':
      return (await vaultSyncInstance().mergePreview(stringArg(params.serverUrl))) as T;
    case 'vault_sync_merge_apply':
      markLocalMutation();
      return (await vaultSyncInstance().mergeApply(stringArg(params.serverUrl))) as T;
    case 'vault_sync_merge_keep': {
      markLocalMutation();
      const keep = stringArg(params.keep);
      const normalized: 'all' | 'server' | 'client' =
        keep === 'server' ? 'server' : keep === 'client' ? 'client' : 'all';
      return (await vaultSyncInstance().mergeKeep(stringArg(params.serverUrl), normalized)) as T;
    }
    case 'vault_sync_start':
      return (await vaultSyncInstance().start(stringArg(params.serverUrl))) as T;
    case 'vault_sync_stop':
      return (await vaultSyncInstance().stop()) as T;
    case 'vault_sync_push_local':
      return (await vaultSyncInstance().pushLocal()) as T;
    case 'vault_sync_send_note': {
      const noteUid = typeof params.noteUid === 'string'
        ? params.noteUid
        : typeof params.note_uid === 'string'
          ? params.note_uid
          : '';
      const markdown = typeof params.markdown === 'string' ? params.markdown : '';
      return (await vaultSyncInstance().sendNote(noteUid, markdown)) as T;
    }
    case 'vault_sync_live_status':
      return vaultSyncInstance().liveStatus() as T;
    case 'vault_sync_record':
      return (await vaultSyncInstance().record()) as T;
    case 'vault_sync_note_doc_id': {
      const noteUid = typeof params.noteUid === 'string'
        ? params.noteUid
        : typeof params.note_uid === 'string'
          ? params.note_uid
          : '';
      return (await vaultSyncInstance().noteDocId(noteUid)) as T;
    }
    case 'vault_note_ids':
      return {
        ids: await vaultSyncInstance().noteIds(
          Array.isArray(params.uids) ? params.uids.filter((item): item is string => typeof item === 'string') : [],
        ),
      } as T;
    case 'vault_local_fingerprint':
      return (await vaultSyncInstance().fingerprint()) as T;
    case 'export_vault_snapshot':
      return (await vaultSyncInstance().exportSnapshot()) as T;
    case 'applied_vault_snapshot':
      markLocalMutation();
      return (await vaultSyncInstance().applySnapshot(params.snapshot as any)) as T;
    case 'note_history_list': {
      const noteUid = typeof params.noteUid === 'string'
        ? params.noteUid
        : typeof params.note_uid === 'string'
          ? params.note_uid
          : '';
      return (await historyApiInstance().list(noteUid)) as T;
    }
    case 'note_history_read': {
      const noteUid = typeof params.noteUid === 'string'
        ? params.noteUid
        : typeof params.note_uid === 'string'
          ? params.note_uid
          : '';
      const versionId = typeof params.versionId === 'string'
        ? params.versionId
        : typeof params.version_id === 'string'
          ? params.version_id
          : '';
      return (await historyApiInstance().read(noteUid, versionId)) as T;
    }
    case 'note_history_rollback': {
      const noteUid = typeof params.noteUid === 'string'
        ? params.noteUid
        : typeof params.note_uid === 'string'
          ? params.note_uid
          : '';
      const versionId = typeof params.versionId === 'string'
        ? params.versionId
        : typeof params.version_id === 'string'
          ? params.version_id
          : '';
      return (await historyApiInstance().rollback(noteUid, versionId)) as T;
    }
    case 'preferences_get':
      return (await callCommand(sessionHost(), 'preferences_get', params)) as T;
    case 'preferences_update':
    case 'ai_config_update':
      // The server stores preferences inside the account snapshot and
      // broadcasts a snapshot update; suppress this tab's own echo (the UI
      // already applied the returned DTO).
      markLocalMutation();
      return (await callCommand(sessionHost(), command, params)) as T;
    case 'ai_list_models':
    case 'ai_summarize':
    case 'ai_usage_summary':
      return (await callCommand(sessionHost(), command, params)) as T;
    case 'ai_chat': {
      const request = (params.request && typeof params.request === 'object'
        ? params.request
        : params) as Parameters<AiClient['startChat']>[0];
      return (await aiClientInstance().startChat(request)) as T;
    }
    case 'ai_cancel': {
      const requestId =
        typeof params.requestId === 'string'
          ? params.requestId
          : typeof params.request_id === 'string'
            ? params.request_id
            : '';
      return (await aiClientInstance().cancelChat(requestId)) as T;
    }
    case 'ai_fetch': {
      const url = typeof params.url === 'string' ? params.url.trim() : '';
      if (!/^https?:\/\//i.test(url)) {
        throw { code: 'INVALID_QUERY', message: '沙箱 fetch 只允许 http:// 或 https:// 地址' } satisfies CommandError;
      }
      const method = typeof params.method === 'string' && params.method ? params.method.toUpperCase() : 'GET';
      const headers =
        params.headers && typeof params.headers === 'object'
          ? (params.headers as Record<string, string>)
          : undefined;
      const body =
        typeof params.body === 'string' && method !== 'GET' && method !== 'HEAD' ? params.body : undefined;
      let response: Response;
      try {
        response = await config().fetchImpl(url, { method, headers, body });
      } catch (error) {
        throw {
          code: 'NETWORK',
          message:
            '浏览器端网络请求失败（可能受 CORS 跨域限制），请确认目标允许跨域访问，或在桌面端使用该功能：' +
            (error instanceof Error ? error.message : String(error)),
        } satisfies CommandError;
      }
      const fullText = await response.text();
      const limit = 512 * 1024;
      const truncated = fullText.length > limit;
      const text = truncated ? fullText.slice(0, limit) : fullText;
      const outHeaders: Record<string, string> = {};
      try {
        response.headers.forEach((value, key) => {
          outHeaders[key.toLowerCase()] = value;
        });
      } catch {
        // Header iteration is best-effort.
      }
      return {
        status: response.status,
        ok: response.ok,
        headers: outHeaders,
        body: text,
        truncated,
      } as T;
    }
    case 'ai_note_tool': {
      const name = typeof params.name === 'string' ? params.name : '';
      let toolArgs: Record<string, unknown> = {};
      if (typeof params.arguments === 'string' && params.arguments.trim()) {
        try {
          const parsed: unknown = JSON.parse(params.arguments);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            toolArgs = parsed as Record<string, unknown>;
          }
        } catch {
          toolArgs = {};
        }
      }
      return (await runWebNoteTool(name, toolArgs, {
        call: (command, args) => callCommand(sessionHost(), command, args),
        markMutation: () => markLocalMutation(),
        notifySaved: () => vaultSyncInstance().notifyLocalSaved(),
      })) as T;
    }
    case 'ai_js_result':
      return true as T;
    case 'mcp_server_status':
    case 'mcp_server_update_config':
    case 'mcp_server_start':
    case 'mcp_server_stop':
    case 'mcp_server_regenerate_token':
    case 'mcp_server_test':
      return unsupported(command, 'MCP 通道仅在桌面端 Z-Notes 中可用；浏览器端无法启动本机 MCP 服务。');
    case 'open_vault_folder':
      return unsupported(command, '浏览器无法打开本地文件夹；请在桌面端使用该功能。');
    case 'open_external': {
      const path = typeof params.path === 'string' ? params.path : '';
      if (/^(https?:|mailto:|tel:)/i.test(path) && typeof window !== 'undefined') {
        window.open(path, '_blank', 'noopener,noreferrer');
        return null as T;
      }
      return unsupported(command, '浏览器只能打开网页链接，本地文件请在桌面端打开。');
    }
    case 'hide_capture':
      return null as T;
    case 'list_tree':
      return listTreeOrCache(params) as Promise<T>;
    case 'list_notes':
      return listNotes(params) as Promise<T>;
    case 'list_notes_page':
      return listNotesPage(params) as Promise<T>;
    case 'get_note':
      return getNote(params) as Promise<T>;
    case 'write_note':
      return writeNote(params) as Promise<T>;
    case 'save_draft':
      return saveDraft(params) as Promise<T>;
    case 'read_draft':
      return readDraft(params) as Promise<T>;
    case 'discard_draft':
      return discardDraft(params) as Promise<T>;
    case 'list_drafts':
      return listDrafts(params) as Promise<T>;
    case 'search':
      return search(params) as Promise<T>;
    case 'create_note':
    case 'create_node':
    case 'capture_note': {
      markLocalMutation();
      const created = await callCommand(sessionHost(), command, params);
      if (created && typeof created === 'object' && 'node' in created) {
        await rememberNote(cacheNoteFromDto(created));
      }
      noteVaultSaved(Number((created as any)?.node?.id), markdownFromBlocks((created as any)?.blocks));
      return created as T;
    }
    default:
      break;
  }
  if (MUTATING_RPC.has(command)) markLocalMutation();
  const result = (await callCommand(sessionHost(), command, params)) as T;
  if (MUTATING_RPC.has(command)) vaultSyncInstance().notifyLocalSaved();
  return result;
}

/** Re-exported for the login screen. */
export { loginWithPassword, originOf, registerAccount, websocketOrigin };
export type { Session };