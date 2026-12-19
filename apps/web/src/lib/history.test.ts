import { beforeEach, describe, expect, it } from 'vitest';

import { clearSession, loadSession, saveSession, type Session } from './auth';
import { configureBridge, invoke } from './bridge';
import { MemoryCache } from './cache';

const ORIGIN = 'http://127.0.0.1:8787';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'u@example.com',
  deviceId: 'web-device',
  serverUrl: ORIGIN,
  issuedAt: Date.now(),
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface Seen {
  url: string;
  method: string;
  authorization: string | null;
  contentType: string | null;
  body: unknown;
}

function record(url: string, init?: RequestInit): Seen {
  const headers = new Headers(init?.headers);
  return {
    url,
    method: init?.method ?? 'GET',
    authorization: headers.get('authorization'),
    contentType: headers.get('content-type'),
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  };
}

const HISTORY = {
  versions: [
    {
      id: 'v2',
      created_at: '2026-12-20T01:02:03.000Z',
      author: 'u@example.com',
      device: '办公室电脑',
      chars: 128,
      preview: '第一段开头…',
      current: true,
    },
    {
      id: 'v1',
      created_at: '2026-12-19T08:00:00.000Z',
      author: 'u@example.com',
      device: '笔记本',
      chars: 64,
      preview: '更早的版本',
      current: false,
    },
  ],
  attribution: [
    {
      hash: 'abc123',
      preview: '第一段',
      author: 'u@example.com',
      device: '办公室电脑',
      updated_at: '2026-12-20T01:02:03.000Z',
    },
  ],
};

const DETAIL = {
  id: 'v1',
  created_at: '2026-12-19T08:00:00.000Z',
  author: 'u@example.com',
  device: '笔记本',
  markdown: '# 标题\n\n正文',
};

const ROLLBACK = {
  version: 9,
  updated_at: '2026-12-20T02:00:00.000Z',
  markdown: '恢复后的正文',
  title: '会议记录',
};

function setup(handler: (seen: Seen) => Promise<Response> | Response) {
  saveSession({ ...SESSION });
  const seen: Seen[] = [];
  configureBridge({
    origin: ORIGIN,
    cache: new MemoryCache(),
    fetchImpl: async (url, init) => {
      const entry = record(url, init);
      seen.push(entry);
      return handler(entry);
    },
  });
  return seen;
}

beforeEach(() => {
  clearSession();
});

describe('note history commands over REST', () => {
  it('sends list, read and rollback to the right URLs with the bearer token', async () => {
    const seen = setup(({ url, method }) => {
      if (method === 'GET' && url.endsWith('/api/vault/notes/note-1/history')) return jsonResponse(HISTORY);
      if (method === 'GET' && url.endsWith('/api/vault/notes/note-1/versions/v1')) return jsonResponse(DETAIL);
      if (method === 'POST' && url.endsWith('/api/vault/notes/note-1/rollback')) return jsonResponse(ROLLBACK);
      return jsonResponse({ error: 'not_found', message: '找不到' }, 404);
    });

    const history = await invoke<any>('note_history_list', { noteUid: 'note-1' });
    expect(history).toEqual(HISTORY);
    expect(history.versions[0].current).toBe(true);

    const detail = await invoke<any>('note_history_read', { noteUid: 'note-1', versionId: 'v1' });
    expect(detail).toEqual(DETAIL);

    const rolled = await invoke<any>('note_history_rollback', { noteUid: 'note-1', versionId: 'v1' });
    expect(rolled).toEqual(ROLLBACK);
    expect(rolled.version).toBe(9);

    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatchObject({
      url: `${ORIGIN}/api/vault/notes/note-1/history`,
      method: 'GET',
      authorization: 'Bearer za1.access',
      body: undefined,
    });
    expect(seen[1]).toMatchObject({
      url: `${ORIGIN}/api/vault/notes/note-1/versions/v1`,
      method: 'GET',
      authorization: 'Bearer za1.access',
      body: undefined,
    });
    expect(seen[2]).toMatchObject({
      url: `${ORIGIN}/api/vault/notes/note-1/rollback`,
      method: 'POST',
      authorization: 'Bearer za1.access',
      contentType: 'application/json',
      body: { version_id: 'v1' },
    });
  });

  it('encodes the note uid and version id path segments', async () => {
    const seen = setup(() => jsonResponse(DETAIL));
    await invoke('note_history_read', { noteUid: 'a/b', versionId: 'v 1' });
    expect(seen[0].url).toBe(`${ORIGIN}/api/vault/notes/a%2Fb/versions/v%201`);
  });

  it('refreshes the session once on 401 and retries with the new token', async () => {
    let historyCalls = 0;
    const seen = setup(({ url, authorization }) => {
      if (url.endsWith('/api/auth/refresh')) {
        return jsonResponse({
          access_token: 'za2.access',
          refresh_token: 'zr2.refresh',
          user_id: 'user-1',
          device_id: 'web-device',
          expires_in: 900,
        });
      }
      historyCalls += 1;
      if (authorization === 'Bearer za1.access') {
        return jsonResponse({ error: 'unauthorized', message: 'token expired' }, 401);
      }
      if (authorization === 'Bearer za2.access') return jsonResponse(HISTORY);
      return jsonResponse({ error: 'unauthorized', message: 'bad token' }, 401);
    });

    const history = await invoke<any>('note_history_list', { noteUid: 'note-1' });
    expect(history).toEqual(HISTORY);
    expect(historyCalls).toBe(2);
    expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      `GET ${ORIGIN}/api/vault/notes/note-1/history`,
      `POST ${ORIGIN}/api/auth/refresh`,
      `GET ${ORIGIN}/api/vault/notes/note-1/history`,
    ]);
    expect(seen[2].authorization).toBe('Bearer za2.access');
    const session = loadSession();
    expect(session?.access).toBe('za2.access');
    expect(session?.refresh).toBe('zr2.refresh');
  });

  it('reports session lost when the refresh token is rejected', async () => {
    setup(({ url }) => {
      if (url.endsWith('/api/auth/refresh')) {
        return jsonResponse({ error: 'invalid_refresh', message: 'expired' }, 401);
      }
      return jsonResponse({ error: 'unauthorized', message: 'token expired' }, 401);
    });
    let lost = 0;
    const onLost = () => {
      lost += 1;
    };
    window.addEventListener('znotes:session-lost', onLost);
    try {
      const error = await invoke('note_history_rollback', { noteUid: 'note-1', versionId: 'v1' }).catch(
        (reason) => reason,
      );
      expect(error).toMatchObject({ code: 'UNAUTHORIZED', message: '登录已过期，请重新登录' });
      expect(lost).toBe(1);
      expect(loadSession()).toBeNull();
    } finally {
      window.removeEventListener('znotes:session-lost', onLost);
    }
  });

  it('passes the server error message through on 404', async () => {
    setup(() => jsonResponse({ error: 'not_found', message: '这条笔记不存在' }, 404));
    const error = await invoke('note_history_list', { noteUid: 'missing' }).catch((reason) => reason);
    expect(error).toMatchObject({
      code: 'not_found',
      message: '这条笔记不存在',
      detail: null,
    });
  });

  it('falls back to an http status error when the body is not JSON', async () => {
    setup(() => new Response('oops', { status: 502 }));
    const error = await invoke('note_history_read', { noteUid: 'note-1', versionId: 'v1' }).catch(
      (reason) => reason,
    );
    expect(error).toMatchObject({
      code: 'http_502',
      message: '服务器返回 502',
      detail: null,
    });
  });

  it('maps a network failure to network_error', async () => {
    saveSession({ ...SESSION });
    configureBridge({
      origin: ORIGIN,
      cache: new MemoryCache(),
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    const error = await invoke('note_history_list', { noteUid: 'note-1' }).catch((reason) => reason);
    expect(error).toMatchObject({
      code: 'network_error',
      message: '无法连接服务器，请检查网络',
      detail: null,
    });
  });

  it('refuses to call the server without a signed-in session', async () => {
    const seen = setup(() => jsonResponse(HISTORY));
    clearSession();
    const error = await invoke('note_history_list', { noteUid: 'note-1' }).catch((reason) => reason);
    expect(error).toMatchObject({ code: 'UNAUTHORIZED', message: '请先登录' });
    expect(seen).toHaveLength(0);
  });
});
