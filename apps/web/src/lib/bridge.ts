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
  loadSession,
  loginWithPassword,
  logoutSession,
  originOf,
  registerAccount,
  saveSession,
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
    await rememberNote(note);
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
    case 'app_info':
      return { version: 'web-0.1.0', build_time: null } as T;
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
    case 'collab_identity': {
      const session = loadSession();
      return (session ? {
        server_url: session.serverUrl,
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
      const created = await callCommand(sessionHost(), command, params);
      if (created && typeof created === 'object' && 'node' in created) {
        await rememberNote(cacheNoteFromDto(created));
      }
      return created as T;
    }
    default:
      break;
  }
  return (await callCommand(sessionHost(), command, params)) as T;
}

/** Re-exported for the login screen. */
export { loginWithPassword, originOf, registerAccount, websocketOrigin };
export type { Session };