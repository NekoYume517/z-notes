import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SESSION_REFRESH_AGE_MS,
  clearSession,
  loadSession,
  saveSession,
  type FetchLike,
  type Session,
} from './auth';
import { configureBridge, invoke } from './bridge';
import { MemoryCache } from './cache';
import { listen } from '../shims/event';
import type { SocketFactory, SocketLike } from './socket';

const NOW = Date.now();
const BASE_SESSION: Session = {
  access: 'za1.old',
  refresh: 'zr1.old',
  userId: 'user-1',
  email: 'u@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: NOW,
};

function stale(ageMs = SESSION_REFRESH_AGE_MS + 60_000): Session {
  return { ...BASE_SESSION, issuedAt: NOW - ageMs };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const TOKENS = {
  access_token: 'za1.fresh',
  refresh_token: 'zr1.fresh',
  token_type: 'Bearer',
  expires_in: 900,
  user_id: 'user-1',
  device_id: 'web-device',
};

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
    for (const handler of [...(this.handlers.get(type) ?? [])]) handler(event);
  }
  emitText(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }
}

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function setup(
  session: Session,
  options: {
    refresh?: FetchLike;
    socketFactory?: SocketFactory;
  } = {},
) {
  saveSession({ ...session });
  const sockets: FakeSocket[] = [];
  const factory: SocketFactory = (url) => {
    const socket = new FakeSocket();
    (socket as any).url = url;
    sockets.push(socket);
    return options.socketFactory ? options.socketFactory(url) : socket;
  };
  const refreshCalls: string[] = [];
  const refresh: FetchLike =
    options.refresh ??
    (async (url, init) => {
      refreshCalls.push(url);
      return jsonResponse(TOKENS);
    });
  const baseFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.endsWith('/api/auth/refresh')) return refresh(url, init);
    if (url.endsWith('/api/vault/snapshot')) return jsonResponse({ version: 1, folders: [], notes: [] });
    if (url.endsWith('/api/web/rpc/list_tree')) return jsonResponse({ status: 'ok', data: [] });
    return jsonResponse({ status: 'ok', data: null });
  };
  configureBridge({ fetchImpl: baseFetch, cache: new MemoryCache(), socketFactory: factory });
  return { sockets, refreshCalls };
}

beforeEach(() => {
  clearSession();
  vi.restoreAllMocks();
});

describe('vault socket token renewal', () => {
  it('refreshes a stale session before the first connect and dials with the new token', async () => {
    const { sockets, refreshCalls } = setup(stale());
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    expect(refreshCalls).toHaveLength(1);
    for (let i = 0; i < 10 && sockets.length === 0; i += 1) await tick();
    expect(sockets).toHaveLength(1);
    expect((sockets[0] as any).url).toContain('token=za1.fresh');
    expect(loadSession()?.access).toBe('za1.fresh');
    expect(loadSession()?.issuedAt).toBeGreaterThanOrEqual(NOW);
    await invoke('vault_sync_stop');
  });

  it('does not refresh a fresh session before connecting', async () => {
    const { sockets, refreshCalls } = setup(BASE_SESSION);
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    expect(refreshCalls).toHaveLength(0);
    expect(sockets).toHaveLength(1);
    expect((sockets[0] as any).url).toContain('token=za1.old');
    await invoke('vault_sync_stop');
  });

  it('rotates the token after an unexpected socket drop and reconnects with it', async () => {
    const { sockets, refreshCalls } = setup(BASE_SESSION);
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    expect(sockets).toHaveLength(1);
    sockets[0].emit('open', {});
    // The server closes the socket when the access token expires.
    sockets[0].close();
    for (let i = 0; i < 60 && sockets.length < 2; i += 1) await tick(25);
    expect(refreshCalls).toHaveLength(1);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect((sockets[1] as any).url).toContain('token=za1.fresh');
    await invoke('vault_sync_stop');
  });

  it('shares one refresh between concurrent RPC 401 and a stale vault start', async () => {
    let refreshes = 0;
    const refresh: FetchLike = async () => {
      refreshes += 1;
      await tick(15);
      return jsonResponse(TOKENS);
    };
    const { sockets } = setup(stale(), { refresh });
    const rpcHost = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith('/api/auth/refresh')) return refresh(url, init);
      if (url.includes('/api/web/rpc/')) {
        const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? '');
        if (auth !== 'Bearer za1.fresh') return jsonResponse({ error: 'invalid_token' }, 401);
        return jsonResponse({ status: 'ok', data: { ok: true } });
      }
      return jsonResponse({ status: 'ok', data: null });
    };
    configureBridge({ fetchImpl: rpcHost as any, cache: new MemoryCache(), socketFactory: (url) => {
      const fake = new FakeSocket();
      (fake as any).url = url;
      sockets.push(fake);
      return fake;
    } });
    const both = await Promise.allSettled([
      invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' }),
      invoke('ping', { name: null }),
    ]);
    expect(both[0].status).toBe('fulfilled');
    // The RPC path retried once after the shared refresh and succeeded.
    expect(both[1].status).toBe('fulfilled');
    expect(refreshes).toBe(1);
    await invoke('vault_sync_stop');
  });

  it('stops reconnecting and emits session-lost when the refresh token is rejected', async () => {
    const { sockets } = setup(stale(), {
      refresh: async () => jsonResponse({ error: 'invalid_credentials' }, 401),
    });
    let lost = 0;
    const onLost = () => {
      lost += 1;
    };
    window.addEventListener('znotes:session-lost', onLost);
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    for (let i = 0; i < 10; i += 1) await tick();
    expect(lost).toBe(1);
    expect(sockets).toHaveLength(0);
    expect(loadSession()).toBeNull();
    const live = await invoke<any>('vault_sync_live_status');
    expect(live).toMatchObject({ phase: 'error', connected: false, last_error: '登录状态已失效，请重新登录' });
    window.removeEventListener('znotes:session-lost', onLost);
  });

  it('keeps the session on a network failure while refreshing and retries later', async () => {
    let calls = 0;
    const { sockets } = setup(stale(), {
      refresh: async () => {
        calls += 1;
        if (calls === 1) throw new TypeError('Failed to fetch');
        return jsonResponse(TOKENS);
      },
    });
    let lost = 0;
    const onLost = () => {
      lost += 1;
    };
    window.addEventListener('znotes:session-lost', onLost);
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    await tick();
    expect(lost).toBe(0);
    expect(loadSession()?.refresh).toBe('zr1.old');
    for (let i = 0; i < 40 && sockets.length === 0; i += 1) await tick(25);
    expect(calls).toBe(2);
    expect(sockets.length).toBeGreaterThanOrEqual(1);
    expect((sockets[0] as any).url).toContain('token=za1.fresh');
    await invoke('vault_sync_stop');
    window.removeEventListener('znotes:session-lost', onLost);
  });

  it('refreshes once on a session_revoked frame when the access token merely expired', async () => {
    const { sockets, refreshCalls } = setup(BASE_SESSION);
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    expect(sockets).toHaveLength(1);
    sockets[0].emit('open', {});
    let lost = 0;
    const onLost = () => {
      lost += 1;
    };
    window.addEventListener('znotes:session-lost', onLost);
    sockets[0].emitText({ type: 'error', code: 'session_revoked', message: 'token expired' });
    for (let i = 0; i < 20 && sockets.length < 2; i += 1) await tick(10);
    expect(refreshCalls).toHaveLength(1);
    expect(lost).toBe(0);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect((sockets[1] as any).url).toContain('token=za1.fresh');
    await invoke('vault_sync_stop');
    window.removeEventListener('znotes:session-lost', onLost);
  });

  it('still ends the session when session_revoked is followed by a rejected refresh', async () => {
    const { sockets } = setup(BASE_SESSION, {
      refresh: async () => jsonResponse({ error: 'session_revoked' }, 401),
    });
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    sockets[0].emit('open', {});
    let lost = 0;
    const onLost = () => {
      lost += 1;
    };
    window.addEventListener('znotes:session-lost', onLost);
    sockets[0].emitText({ type: 'error', code: 'session_revoked', message: 'the session has been revoked' });
    for (let i = 0; i < 10; i += 1) await tick();
    expect(lost).toBe(1);
    expect(loadSession()).toBeNull();
    const live = await invoke<any>('vault_sync_live_status');
    expect(live).toMatchObject({ phase: 'error', connected: false });
    window.removeEventListener('znotes:session-lost', onLost);
  });
});

describe('collab_identity token freshness', () => {
  it('returns the refreshed token for a stale session', async () => {
    let calls = 0;
    const fetchImpl = async (url: string): Promise<Response> => {
      if (url.endsWith('/api/auth/refresh')) {
        calls += 1;
        return jsonResponse(TOKENS);
      }
      return jsonResponse({ status: 'ok', data: null });
    };
    saveSession(stale());
    configureBridge({ fetchImpl: fetchImpl as any, cache: new MemoryCache() });
    const identity = await invoke<any>('collab_identity');
    expect(calls).toBe(1);
    expect(identity).toMatchObject({ token: 'za1.fresh', server_url: 'ws://127.0.0.1:8787' });
    expect(loadSession()?.access).toBe('za1.fresh');
    // A second call within the freshness window reuses the token.
    const again = await invoke<any>('collab_identity');
    expect(calls).toBe(1);
    expect(again.token).toBe('za1.fresh');
  });

  it('does not refresh a fresh session', async () => {
    let calls = 0;
    const fetchImpl = async (url: string): Promise<Response> => {
      if (url.endsWith('/api/auth/refresh')) calls += 1;
      return jsonResponse({ status: 'ok', data: null });
    };
    saveSession(BASE_SESSION);
    configureBridge({ fetchImpl: fetchImpl as any, cache: new MemoryCache() });
    const identity = await invoke<any>('collab_identity');
    expect(calls).toBe(0);
    expect(identity.token).toBe('za1.old');
  });

  it('returns null and reports session-lost when the refresh token was rejected', async () => {
    const fetchImpl = async (url: string): Promise<Response> => {
      if (url.endsWith('/api/auth/refresh')) return jsonResponse({ error: 'invalid_credentials' }, 401);
      return jsonResponse({ status: 'ok', data: null });
    };
    saveSession(stale());
    configureBridge({ fetchImpl: fetchImpl as any, cache: new MemoryCache() });
    let lost = 0;
    const onLost = () => {
      lost += 1;
    };
    window.addEventListener('znotes:session-lost', onLost);
    const identity = await invoke<any>('collab_identity');
    expect(identity).toBeNull();
    expect(lost).toBe(1);
    expect(loadSession()).toBeNull();
    window.removeEventListener('znotes:session-lost', onLost);
  });
});

describe('note socket token renewal', () => {
  it('rotates the token after a note socket drops', async () => {
    const { openNoteSocket } = await import('./socket');
    const refreshCalls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      refreshCalls.push(url);
      return jsonResponse(TOKENS);
    };
    const sockets: FakeSocket[] = [];
    const socket = openNoteSocket({
      session: BASE_SESSION,
      noteId: 5,
      fetchImpl,
      factory: (url) => {
        const fake = new FakeSocket();
        (fake as any).url = url;
        sockets.push(fake);
        return fake;
      },
      sessionProvider: loadSession,
      onText: () => {},
    });
    expect(sockets).toHaveLength(1);
    expect((sockets[0] as any).url).toContain('token=za1.old');
    sockets[0].close();
    for (let i = 0; i < 30 && sockets.length < 2; i += 1) await tick(50);
    expect(refreshCalls.length).toBe(1);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect((sockets[1] as any).url).toContain('token=za1.fresh');
    socket.close();
  });
});
