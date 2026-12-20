import { beforeEach, describe, expect, it } from 'vitest';

import { clearSession, saveSession, type Session } from './auth';
import { flushOutbox, configureBridge, invoke } from './bridge';
import { MemoryCache, type CachedNote } from './cache';
import { NetworkFailure, callCommand, type RpcHost } from './rpc';
import { listen, type UnlistenFn } from '../shims/event';
import type { SocketFactory, SocketLike } from './socket';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'u@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

function seedSession(): void {
  saveSession({ ...SESSION });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const offlineFetch = async (): Promise<Response> => {
  throw new TypeError('Failed to fetch');
};

function noteDto(id: number, title: string, markdown: string, version = 'v1'): Record<string, unknown> {
  return {
    node: {
      id,
      uid: `web-note-${id}`,
      parent_id: 0,
      node_type: 'note',
      title,
      icon: null,
      sort: id,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: version,
      deleted: false,
    },
    blocks: [
      {
        id: 1,
        uid: `block-${id}`,
        block_type: 'raw_block',
        sort: 0,
        content: markdown,
        props: '{}',
        parent_block_id: null,
      },
    ],
  };
}

class FakeSocket implements SocketLike {
  handlers = new Map<string, Array<(event: any) => void>>();
  sent: string[] = [];
  addEventListener(type: 'open' | 'message' | 'close' | 'error', handler: (event: any) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler);
    this.handlers.set(type, list);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.emit('close', {});
  }
  emit(type: string, event: any): void {
    for (const handler of this.handlers.get(type) ?? []) handler(event);
  }
  emitText(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }
}

beforeEach(() => {
  clearSession();
});

describe('RPC transport', () => {
  it('posts the command and unwraps the specta envelope', async () => {
    seedSession();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const host: RpcHost = {
      fetchImpl: async (url, init) => {
        requests.push({ url, init });
        return jsonResponse({ status: 'ok', data: { pong: 'world' } });
      },
      getSession: () => ({ ...SESSION }),
      setSession: () => {},
      origin: SESSION.serverUrl,
    };
    const result = await callCommand(host, 'ping', { name: null });
    expect(result).toEqual({ pong: 'world' });
    expect(requests[0].url).toBe('http://127.0.0.1:8787/api/web/rpc/ping');
    expect((requests[0].init?.headers as Record<string, string>).authorization).toBe(
      'Bearer za1.access',
    );
    expect(JSON.parse(String(requests[0].init?.body))).toEqual({ name: null });
  });

  it('refreshes once on 401 and replays the command', async () => {
    seedSession();
    let current = { ...SESSION };
    const urls: string[] = [];
    const host: RpcHost = {
      fetchImpl: async (url) => {
        urls.push(url);
        if (url.endsWith('/api/auth/refresh')) {
          return jsonResponse({
            access_token: 'za1.new',
            refresh_token: 'zr1.new',
            token_type: 'Bearer',
            expires_in: 900,
            user_id: 'user-1',
            device_id: 'web-device',
          });
        }
        if (urls.filter((entry) => entry.endsWith('/rpc/ping')).length === 1) {
          return jsonResponse({ error: 'invalid_token', message: 'expired' }, 401);
        }
        return jsonResponse({ status: 'ok', data: { pong: 'again' } });
      },
      getSession: () => current,
      setSession: (session) => {
        if (session) current = session;
      },
      origin: SESSION.serverUrl,
    };
    const result = await callCommand(host, 'ping');
    expect(result).toEqual({ pong: 'again' });
    expect(current.access).toBe('za1.new');
    expect(urls).toEqual([
      'http://127.0.0.1:8787/api/web/rpc/ping',
      'http://127.0.0.1:8787/api/auth/refresh',
      'http://127.0.0.1:8787/api/web/rpc/ping',
    ]);
  });

  it('marks connection failures as offline', async () => {
    seedSession();
    const host: RpcHost = {
      fetchImpl: offlineFetch,
      getSession: () => ({ ...SESSION }),
      setSession: () => {},
      origin: SESSION.serverUrl,
    };
    await expect(callCommand(host, 'ping')).rejects.toBeInstanceOf(NetworkFailure);
  });
});

describe('bridge offline behaviour', () => {
  it('keeps reads working offline and queues edits until reconnect', async () => {
    seedSession();
    const cache = new MemoryCache();
    const cached: CachedNote = {
      id: 1,
      title: '旧标题',
      createdAt: 1,
      updatedAt: 1,
      version: 'v1',
      markdown: '旧正文',
    };
    await cache.putNote(cached);
    await cache.putList([{ id: 1, title: '旧标题', createdAt: 1, updatedAt: 1 }]);
    configureBridge({ fetchImpl: offlineFetch, cache });

    const saved = await invoke<{ note_id: number; mtime: string }>('write_note', {
      dbPath: 'vault',
      noteId: 1,
      content: '# 离线新标题\n\n离线正文',
      expectedMtime: 'v1',
    });
    expect(saved.note_id).toBe(1);
    expect(saved.mtime.startsWith('offline-')).toBe(true);
    expect((await cache.getNote(1))?.markdown).toBe('# 离线新标题\n\n离线正文');
    expect(await cache.outboxCount()).toBe(1);

    // Offline reads are served from IndexedDB and keep the editor usable.
    const dto = await invoke<any>('get_note', { dbPath: 'vault', id: 1 });
    expect(dto.blocks[0].content).toBe('# 离线新标题\n\n离线正文');
    const list = await invoke<any>('list_notes', {
      dbPath: 'vault',
      page: { sort: 'updated', desc: true, limit: 50 },
    });
    expect(list.notes[0].title).toBe('离线新标题');
    const tree = await invoke<any>('list_tree', { dbPath: 'vault' });
    expect(tree.length).toBe(2);

    // Reconnect: the queued edit is uploaded exactly once, then removed.
    const writes: any[] = [];
    const onlineFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith('/api/web/rpc/write_note')) {
        writes.push(JSON.parse(String(init?.body)));
        return jsonResponse({ status: 'ok', data: { note_id: 1, mtime: '2026-12-11T00:00:00.001Z' } });
      }
      return jsonResponse({ status: 'ok', data: null });
    };
    configureBridge({ fetchImpl: onlineFetch, cache });
    const sent = await flushOutbox();
    expect(sent).toBe(1);
    expect(writes).toHaveLength(1);
    expect(writes[0].expectedMtime).toBeNull();
    expect(writes[0].content).toBe('# 离线新标题\n\n离线正文');
    expect(await cache.outboxCount()).toBe(0);
    expect((await cache.getNote(1))?.version).toBe('2026-12-11T00:00:00.001Z');
  });

  it('refuses an offline write based on a stale version', async () => {
    seedSession();
    const cache = new MemoryCache();
    await cache.putNote({
      id: 1,
      title: 'A',
      createdAt: 1,
      updatedAt: 1,
      version: 'server-v2',
      markdown: '远端内容',
    });
    configureBridge({ fetchImpl: offlineFetch, cache });
    await expect(
      invoke('write_note', {
        dbPath: 'vault',
        noteId: 1,
        content: '本地旧内容',
        expectedMtime: 'server-v1',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await cache.getNote(1))?.markdown).toBe('远端内容');
  });

  it('degrades desktop-only capabilities with a message', async () => {
    seedSession();
    configureBridge({ fetchImpl: offlineFetch, cache: new MemoryCache() });
    await expect(invoke('open_vault_folder')).rejects.toMatchObject({
      code: 'INVALID_QUERY',
    });
    await expect(invoke('open_external', { path: 'C:\\notes\\a.md' })).rejects.toMatchObject({
      code: 'INVALID_QUERY',
    });
    expect(await invoke('app_info')).toEqual({ version: 'web-0.1.0', build_time: null });
    await expect(invoke('storage_usage', { dbPath: 'z-notes-web' })).rejects.toBeInstanceOf(
      NetworkFailure,
    );
    expect((await invoke<any>('sync_status')).phase).toBe('idle');
  });
});

describe('live sync socket', () => {
  it('emits sync:doc-update for a remote edit and updates the cache', async () => {
    seedSession();
    const cache = new MemoryCache();
    await cache.putNote({
      id: 1,
      title: 'A',
      createdAt: 1,
      updatedAt: 1,
      version: 'v1',
      markdown: '原内容',
    });
    const sockets: FakeSocket[] = [];
    const factory: SocketFactory = () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    };
    const fetchImpl = async (url: string): Promise<Response> => {
      if (url.endsWith('/rpc/get_note')) {
        return jsonResponse({ status: 'ok', data: noteDto(1, 'A', '原内容') });
      }
      return jsonResponse({ status: 'ok', data: null });
    };
    configureBridge({ fetchImpl, cache, socketFactory: factory });
    const seen: any[] = [];
    const stop: UnlistenFn = await listen('sync:doc-update', (event) => seen.push(event.payload));

    await invoke('get_note', { dbPath: 'vault', id: 1 });
    expect(sockets).toHaveLength(1);
    sockets[0].emit('open', {});
    sockets[0].emitText({ type: 'snapshot', doc_id: 'note-1', text: '原内容', permission: 'write' });
    await Promise.resolve();
    expect(seen).toHaveLength(0);

    sockets[0].emitText({ type: 'update', doc_id: 'note-1', text: '远端改过的内容' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen).toEqual([{ doc_id: 'note-1', note_id: 1 }]);
    expect((await cache.getNote(1))?.markdown).toBe('远端改过的内容');
    stop();
  });
});