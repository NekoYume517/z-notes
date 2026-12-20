import { describe, expect, it, vi } from 'vitest';
import {
  TempShareApiError,
  createTempShareApi,
  describeTempShareError,
  mappingFromCreated,
  normalizeTempShareMapping,
  tempShareHttpBase,
  tempShareMappingActive,
  tempShareRemaining,
  type TempShareCreated,
  type TempShareMapping,
} from './tempShare';
import { tempShareEntryAvailability } from '../shell/sessionGuards';

const OWNER_TOKEN = `zt1.${'a'.repeat(64)}`;
const SHARE_TOKEN = `zs1.${'b'.repeat(32)}.${'c'.repeat(64)}`;

function created(overrides: Partial<TempShareCreated> = {}): TempShareCreated {
  return {
    doc_id: 'temp-0123456789abcdef',
    share_id: 'b'.repeat(32),
    token: SHARE_TOKEN,
    owner_token: OWNER_TOKEN,
    permission: 'write',
    title: '临时笔记',
    created_at: 1_700_000_000,
    expires_at: 1_700_003_600,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('temp share API client', () => {
  it('creates anonymously over HTTP with the single note body', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse({ ...created(), ok: true }, 201);
    });
    const api = createTempShareApi({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await api.create({
      serverUrl: 'ws://127.0.0.1:8787',
      title: '临时笔记',
      markdown: '# 正文\n\n只有这一篇',
      permission: 'write',
      expiresInSecs: 3600,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:8787/api/temp-shares');
    expect(calls[0].init?.method).toBe('POST');
    const headers = calls[0].init?.headers as Headers;
    expect(headers.get('authorization')).toBeNull();
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      markdown: '# 正文\n\n只有这一篇',
      title: '临时笔记',
      permission: 'write',
      expires_in_secs: 3600,
    });
    expect(result).toEqual(created());
  });

  it('reads, pushes (with optimistic base) and revokes using the owner token', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        return jsonResponse({
          doc_id: 'temp-1',
          title: '笔记',
          markdown: '服务器正文',
          permission: 'read',
          created_at: 1,
          expires_at: 2,
          version: 1700,
        });
      }
      if (method === 'PUT') {
        return jsonResponse({ ok: true, doc_id: 'temp-1', markdown: '新正文', version: 1701 });
      }
      return new Response(null, { status: 204 });
    });
    const api = createTempShareApi({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const doc = await api.get('http://127.0.0.1:8787', 'temp-1', OWNER_TOKEN);
    expect(doc.markdown).toBe('服务器正文');
    expect(doc.permission).toBe('read');
    expect(doc.version).toBe(1700);

    const pushed = await api.push('ws://127.0.0.1:8787', 'temp-1', OWNER_TOKEN, '新正文', '服务器正文');
    expect(pushed).toEqual({ markdown: '新正文', version: 1701 });
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({
      markdown: '新正文',
      base_markdown: '服务器正文',
    });

    await api.revoke('http://127.0.0.1:8787', 'temp-1', OWNER_TOKEN);
    expect(calls[2].init?.method).toBe('DELETE');

    for (const call of calls) {
      expect((call.init?.headers as Headers).get('authorization')).toBe(`Bearer ${OWNER_TOKEN}`);
    }
    expect(calls[0].url).toBe('http://127.0.0.1:8787/api/temp-shares/temp-1');
  });

  it('surfaces a 409 conflict together with the newer server body', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        { error: 'conflict', message: '服务器上的内容已被修改', markdown: '别人的新版本' },
        409,
      ),
    );
    const api = createTempShareApi({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const error = await api
      .push('http://127.0.0.1:8787', 'temp-1', OWNER_TOKEN, '本地', '旧版本')
      .catch((reason) => reason);
    expect(error).toBeInstanceOf(TempShareApiError);
    expect(error.status).toBe(409);
    expect(error.code).toBe('conflict');
    expect(error.serverMarkdown).toBe('别人的新版本');
  });

  it('maps network failures and readable Chinese error copy', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    });
    const api = createTempShareApi({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const error = await api
      .create({ serverUrl: 'http://127.0.0.1:8787', title: '', markdown: '', permission: 'read', expiresInSecs: 60 })
      .catch((reason) => reason);
    expect(error.code).toBe('network_error');
    expect(describeTempShareError(error)).toContain('无法连接分享服务器');
    expect(describeTempShareError(new TempShareApiError(429, 'rate_limited', 'x'))).toContain('频繁');
    expect(describeTempShareError(new TempShareApiError(413, 'too_large', 'x'))).toContain('过大');
    expect(describeTempShareError(new TempShareApiError(410, 'share_expired', 'x'))).toContain('已过期');
    expect(describeTempShareError(new TempShareApiError(401, 'invalid_token', 'x'))).toContain('凭证无效');
  });

  it('rejects malformed create responses', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ doc_id: 'note-1', token: 'nope' }, 201));
    const api = createTempShareApi({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(
      api.create({ serverUrl: 'http://127.0.0.1:8787', title: '', markdown: '', permission: 'read', expiresInSecs: 60 }),
    ).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('temp share mapping helpers', () => {
  it('builds the share link from the create response and normalises DTOs', () => {
    const mapping = mappingFromCreated({
      noteId: 7,
      serverUrl: 'ws://127.0.0.1:8787',
      title: '标题',
      created: created(),
    });
    expect(mapping.note_id).toBe(7);
    expect(mapping.server_url).toBe('ws://127.0.0.1:8787');
    expect(mapping.share_url).toBe(`http://127.0.0.1:8787/share?token=${encodeURIComponent(SHARE_TOKEN)}`);
    expect(mapping.owner_token).toBe(OWNER_TOKEN);
    expect(mapping.permission).toBe('write');

    const normalized = normalizeTempShareMapping({
      note_id: 7,
      server_url: 'ws://127.0.0.1:8787',
      doc_id: 'temp-1',
      share_id: 's',
      owner_token: OWNER_TOKEN,
      share_url: 'http://127.0.0.1:8787/share?token=x',
      permission: 'write',
      title: 't',
      created_at: null,
      expires_at: null,
    });
    expect(normalized.created_at).toBe(0);
    expect(normalized.expires_at).toBe(0);
    expect(normalized.permission).toBe('write');
  });

  it('reports active/expired and remaining time', () => {
    const mapping: Pick<TempShareMapping, 'expires_at'> = { expires_at: 1_000 };
    expect(tempShareMappingActive(mapping, 999)).toBe(true);
    expect(tempShareMappingActive(mapping, 1_000)).toBe(false);
    expect(tempShareRemaining(1_000, 900)).toContain('分钟');
    expect(tempShareRemaining(1_000, 1_000)).toBe('已过期');
  });

  it('converts server addresses to the HTTP origin', () => {
    expect(tempShareHttpBase('ws://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(tempShareHttpBase('wss://notes.example.com/prefix/')).toBe('https://notes.example.com/prefix');
    expect(tempShareHttpBase('https://notes.example.com')).toBe('https://notes.example.com');
  });
});

describe('tempShareEntryAvailability', () => {
  it('offers the signed-out share entry whenever a server address exists', () => {
    expect(tempShareEntryAvailability('ws://127.0.0.1:8787')).toEqual({
      available: true,
      serverUrl: 'ws://127.0.0.1:8787',
      reason: '',
    });
    const missing = tempShareEntryAvailability('');
    expect(missing.available).toBe(false);
    expect(missing.reason.length).toBeGreaterThan(0);
  });
});
