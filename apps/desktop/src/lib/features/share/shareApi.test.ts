/**
 * Share management client (N38).
 *
 * A fake transport pins the wire contract: paths, verbs, the admin header, the
 * JSON shapes, the one-time token rule and the errors the dialog can explain.
 */

import { describe, expect, it } from 'vitest';

import {
  ShareApiError,
  createShareApi,
  describeShareError,
  parseIssued,
  parseSummary,
  type FetchLike,
} from './shareApi';

const TOKEN = `zs1.${'a'.repeat(32)}.${'b'.repeat(64)}`;

interface RecordedCall {
  url: string;
  init: RequestInit;
}

function fakeFetch(responses: Array<() => Response>): {
  fetchImpl: FetchLike;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let index = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init: init ?? {} });
    const make = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return make();
  };
  return { fetchImpl, calls };
}

function json(body: unknown, status = 200): Response {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 400 ? 'error' : 'OK',
    json: async () => body,
    text: async () => text,
  } as unknown as Response;
}

function empty(status = 204): Response {
  return {
    ok: true,
    status,
    statusText: 'No Content',
    json: async () => {
      throw new Error('no body');
    },
    text: async () => '',
  } as unknown as Response;
}

function summary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    share_id: 'a'.repeat(32),
    doc_id: 'note-7',
    permission: 'read',
    expires_at: null,
    revoked: false,
    created_at: 1_700_000_000,
    ...overrides,
  };
}

function issued(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    share_id: 'a'.repeat(32),
    doc_id: 'note-7',
    permission: 'write',
    expires_at: 1_700_003_600,
    created_at: 1_700_000_000,
    token: TOKEN,
    ...overrides,
  };
}

function api(fetchImpl: FetchLike) {
  return createShareApi({
    serverUrl: 'ws://127.0.0.1:8787',
    accessToken: 'admin-secret',
    fetchImpl,
  });
}

function headersOf(call: RecordedCall): Headers {
  return call.init.headers as Headers;
}

describe('createShareApi', () => {
  it('lists shares over http with the admin token and no secret fields', async () => {
    const { fetchImpl, calls } = fakeFetch([() => json([summary()])]);
    const rows = await api(fetchImpl).list();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:8787/api/shares');
    expect(calls[0].init.method).toBeUndefined();
    expect(headersOf(calls[0]).get('authorization')).toBe('Bearer admin-secret');
    expect(rows).toEqual([summary()]);
  });

  it('creates a link with the document, permission and TTL', async () => {
    const { fetchImpl, calls } = fakeFetch([() => json(issued(), 201)]);
    const result = await api(fetchImpl).create({
      docId: 'note-7',
      permission: 'write',
      expiresInSecs: 3_600,
    });
    expect(result.token).toBe(TOKEN);
    expect(result.permission).toBe('write');
    expect(calls[0].url).toBe('http://127.0.0.1:8787/api/shares');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      doc_id: 'note-7',
      permission: 'write',
      expires_in_secs: 3_600,
    });
    expect(headersOf(calls[0]).get('content-type')).toBe('application/json');
  });

  it('creates a permanent link with a null TTL', async () => {
    const { fetchImpl, calls } = fakeFetch([() => json(issued({ expires_at: null }), 201)]);
    await api(fetchImpl).create({ docId: 'note-7', permission: 'read', expiresInSecs: null });
    expect(JSON.parse(String(calls[0].init.body)).expires_in_secs).toBeNull();
  });

  it('changes permission in place with PATCH', async () => {
    const { fetchImpl, calls } = fakeFetch([
      () => json(summary({ permission: 'write' })),
    ]);
    const updated = await api(fetchImpl).update('a'.repeat(32), { permission: 'write' });
    expect(updated.permission).toBe('write');
    expect(calls[0].url).toBe(`http://127.0.0.1:8787/api/shares/${'a'.repeat(32)}`);
    expect(calls[0].init.method).toBe('PATCH');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ permission: 'write' });
  });

  it('sets a new expiry or clears it with never_expires', async () => {
    const { fetchImpl, calls } = fakeFetch([
      () => json(summary({ expires_at: 1_700_003_600 })),
      () => json(summary({ expires_at: null })),
    ]);
    const client = api(fetchImpl);
    await client.update('id', { expiresInSecs: 3_600 });
    await client.update('id', { neverExpires: true });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ expires_in_secs: 3_600 });
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ never_expires: true });
  });

  it('revokes with DELETE and accepts the empty 204 response', async () => {
    const { fetchImpl, calls } = fakeFetch([() => empty()]);
    await api(fetchImpl).revoke('id');
    expect(calls[0].url).toBe('http://127.0.0.1:8787/api/shares/id');
    expect(calls[0].init.method).toBe('DELETE');
  });

  it('keeps a reverse-proxy prefix and upgrades ws to http', async () => {
    const { fetchImpl, calls } = fakeFetch([() => json([])]);
    await createShareApi({
      serverUrl: 'wss://notes.example.com/znotes',
      accessToken: 'admin',
      fetchImpl,
    }).list();
    expect(calls[0].url).toBe('https://notes.example.com/znotes/api/shares');
  });
});

describe('errors', () => {
  it('surfaces the server error code and keeps the status', async () => {
    const { fetchImpl } = fakeFetch([
      () => json({ error: 'admin_required', message: 'a valid administrator token is required' }, 401),
    ]);
    const failure = await api(fetchImpl)
      .list()
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ShareApiError);
    expect((failure as ShareApiError).status).toBe(401);
    expect((failure as ShareApiError).code).toBe('admin_required');
    expect(describeShareError(failure)).toBe('请先登录账号，再分享笔记');
  });

  it('explains the remaining server failure modes in Chinese', () => {
    expect(describeShareError(new ShareApiError(503, 'sharing_disabled', 'off'))).toContain(
      'ZNOTES_ADMIN_TOKEN',
    );
    expect(describeShareError(new ShareApiError(410, 'share_revoked', 'gone'))).toBe(
      '这个链接已经失效',
    );
    expect(describeShareError(new ShareApiError(404, 'share_not_found', 'missing'))).toBe(
      '链接不存在或已被撤销',
    );
    expect(describeShareError(new ShareApiError(400, 'invalid_ttl', 'bad'))).toContain('有效期');
    expect(describeShareError(new ShareApiError(0, 'network_error', 'reset'))).toContain(
      '无法连接服务器',
    );
    expect(describeShareError(new Error('boom'))).toBe('boom');
    expect(describeShareError('boom')).toBe('boom');
  });

  it('turns a transport rejection into a network error', async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error('connection refused');
    };
    const failure = await api(fetchImpl)
      .list()
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ShareApiError);
    expect((failure as ShareApiError).code).toBe('network_error');
  });

  it('rejects responses that do not match the share contract', async () => {
    const { fetchImpl } = fakeFetch([
      () => json([{ share_id: 'x' }]),
      () => json({ ...issued(), token: 'plain-secret' }),
    ]);
    const client = api(fetchImpl);
    await expect(client.list()).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(client.create({ docId: 'note-7', permission: 'read', expiresInSecs: null }))
      .rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('response parsers', () => {
  it('narrows summaries and issued shares', () => {
    expect(parseSummary(summary()).permission).toBe('read');
    expect(parseSummary(summary({ expires_at: 12, revoked: true }))).toMatchObject({
      expires_at: 12,
      revoked: true,
    });
    expect(parseIssued(issued()).token).toBe(TOKEN);
  });

  it('rejects unknown permissions and non-object payloads', () => {
    expect(() => parseSummary(summary({ permission: 'admin' }))).toThrow();
    expect(() => parseSummary(null)).toThrow();
    expect(() => parseIssued(issued({ token: 'nope' }))).toThrow();
  });
});