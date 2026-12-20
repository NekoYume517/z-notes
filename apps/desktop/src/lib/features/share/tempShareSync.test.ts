import { describe, expect, it, vi } from 'vitest';
import { createTempShareSyncer } from './tempShareSync';
import {
  TempShareApiError,
  type TempShareApi,
  type TempShareDocument,
  type TempShareMapping,
} from './tempShare';

const NOW = 1_700_000_000;

function mapping(overrides: Partial<TempShareMapping> = {}): TempShareMapping {
  return {
    note_id: 7,
    server_url: 'ws://127.0.0.1:8787',
    doc_id: 'temp-1',
    share_id: 's',
    owner_token: 'zt1.owner',
    share_url: 'http://127.0.0.1:8787/share?token=x',
    permission: 'write',
    title: '笔记',
    created_at: NOW,
    expires_at: NOW + 3600,
    ...overrides,
  };
}

function doc(markdown: string, version = NOW): TempShareDocument {
  return {
    doc_id: 'temp-1',
    title: '笔记',
    markdown,
    permission: 'write',
    created_at: NOW,
    expires_at: NOW + 3600,
    version,
  };
}

function makeApi() {
  return {
    create: vi.fn<TempShareApi['create']>(),
    get: vi.fn<TempShareApi['get']>(),
    push: vi.fn<TempShareApi['push']>(),
    revoke: vi.fn<TempShareApi['revoke']>(),
  };
}

function makeSyncer(api: Pick<TempShareApi, 'get' | 'push'>) {
  const applied: Array<{ noteId: number; markdown: string }> = [];
  const gone: Array<{ noteId: number; reason: string }> = [];
  const syncer = createTempShareSyncer({
    api,
    onRemoteMarkdown: (noteId, markdown) => {
      applied.push({ noteId, markdown });
    },
    onMappingGone: (noteId, reason) => {
      gone.push({ noteId, reason });
    },
    now: () => NOW,
    nowIso: () => '2026-12-20T00:00:00.000Z',
  });
  return { syncer, applied, gone };
}

describe('temporary share syncer', () => {
  it('pulls server edits into a clean local note', async () => {
    const api = makeApi();
    api.get.mockResolvedValue(doc('服务器改过的正文', NOW + 10));
    const { syncer, applied } = makeSyncer(api);
    const result = await syncer.sync(mapping(), '服务器改过的正文');
    // Same content → nothing to push/apply.
    expect(result.status).toBe('synced');
    expect(result.pushed).toBe(false);
    expect(result.applied).toBe(false);
    expect(applied).toHaveLength(0);

    api.get.mockResolvedValue(doc('远端新内容', NOW + 20));
    const fresh = makeSyncer(api);
    const pulled = await fresh.syncer.sync(mapping(), '本地旧内容');
    // First sync without a remembered base treats local as the base, so the
    // server body wins for lines the local side did not change.
    expect(pulled.status).toBe('synced');
    expect(pulled.applied).toBe(true);
    expect(fresh.applied[0]).toEqual({ noteId: 7, markdown: '远端新内容' });
    expect(api.push).not.toHaveBeenCalled();
  });

  it('pushes local edits with the base body as an optimistic guard', async () => {
    const api = makeApi();
    api.get.mockResolvedValue(doc('原始正文'));
    api.push.mockResolvedValue({ markdown: '本地新正文', version: NOW + 1 });
    const { syncer, applied } = makeSyncer(api);
    syncer.seed(7, '原始正文');
    const result = await syncer.sync(mapping(), '本地新正文');
    expect(result).toMatchObject({ status: 'synced', pushed: true, applied: false, merged: '本地新正文' });
    expect(api.push).toHaveBeenCalledWith(
      'ws://127.0.0.1:8787',
      'temp-1',
      'zt1.owner',
      '本地新正文',
      '原始正文',
    );
    expect(applied).toHaveLength(0);
    expect(syncer.baseFor(7)).toBe('本地新正文');
  });

  it('merges non-overlapping edits from both sides', async () => {
    const api = makeApi();
    api.get.mockResolvedValue(doc('第一行\n第二行\n远端第三行'));
    api.push.mockImplementation(async (_url, _doc, _token, markdown) => ({ markdown, version: NOW + 2 }));
    const { syncer, applied } = makeSyncer(api);
    syncer.seed(7, '第一行\n第二行\n第三行');
    const result = await syncer.sync(mapping(), '本地第一行\n第二行\n第三行');
    expect(result.status).toBe('synced');
    expect(result.pushed).toBe(true);
    expect(result.applied).toBe(true);
    const pushedMarkdown = api.push.mock.calls[0][3] as string;
    expect(pushedMarkdown).toContain('本地第一行');
    expect(pushedMarkdown).toContain('第二行');
    expect(pushedMarkdown).toContain('远端第三行');
    expect(applied[0].markdown).toBe(pushedMarkdown);
  });

  it('merges once more and retries on a 409 conflict', async () => {
    const api = makeApi();
    api.get.mockResolvedValue(doc('基础'));
    api.push
      .mockRejectedValueOnce(new TempShareApiError(409, 'conflict', '服务器上的内容已被修改', '分享页的新版本'))
      .mockResolvedValueOnce({ markdown: '分享页的新版本\n本地追加', version: NOW + 3 });
    const { syncer, applied } = makeSyncer(api);
    syncer.seed(7, '基础');
    const result = await syncer.sync(mapping(), '基础\n本地追加');
    expect(result.status).toBe('synced');
    expect(api.push).toHaveBeenCalledTimes(2);
    expect(api.push.mock.calls[1][4]).toBe('分享页的新版本');
    const finalText = api.push.mock.calls[1][3] as string;
    expect(finalText).toContain('分享页的新版本');
    expect(finalText).toContain('本地追加');
    expect(applied[0].markdown).toBe(finalText);
  });

  it('reports expired, revoked/invalid and missing mappings', async () => {
    const api = makeApi();
    const { syncer, gone } = makeSyncer(api);

    api.get.mockRejectedValueOnce(new TempShareApiError(410, 'share_expired', '过期'));
    expect(await syncer.sync(mapping(), 'x')).toEqual({ status: 'gone', reason: 'expired' });

    api.get.mockRejectedValueOnce(new TempShareApiError(404, 'temp_share_not_found', '没了'));
    expect(await syncer.sync(mapping(), 'x')).toEqual({ status: 'gone', reason: 'expired' });

    api.get.mockRejectedValueOnce(new TempShareApiError(401, 'invalid_token', '无效'));
    expect(await syncer.sync(mapping(), 'x')).toEqual({ status: 'gone', reason: 'invalid' });

    expect(gone).toEqual([
      { noteId: 7, reason: 'expired' },
      { noteId: 7, reason: 'expired' },
      { noteId: 7, reason: 'invalid' },
    ]);
  });

  it('keeps everything in place while the network is down', async () => {
    const api = makeApi();
    api.get.mockRejectedValue(new TempShareApiError(0, 'network_error', 'offline'));
    const { syncer, gone } = makeSyncer(api);
    syncer.seed(7, 'base');
    const result = await syncer.sync(mapping(), 'local edit');
    expect(result.status).toBe('offline');
    expect(gone).toHaveLength(0);
    expect(syncer.baseFor(7)).toBe('base');

    // The push path also reports offline and keeps the server body as base so
    // the next attempt pushes the local edit again.
    api.get.mockResolvedValue(doc('base'));
    api.push.mockRejectedValueOnce(new TempShareApiError(0, 'network_error', 'offline'));
    const retry = await syncer.sync(mapping(), 'local edit');
    expect(retry.status).toBe('offline');
    expect(syncer.baseFor(7)).toBe('base');
  });

  it('coalesces concurrent syncs and runs the newest body once', async () => {
    const api = makeApi();
    let release: (value: TempShareDocument) => void = () => {};
    const pending = new Promise<TempShareDocument>((resolve) => {
      release = resolve;
    });
    api.get.mockReturnValueOnce(pending);
    api.get.mockResolvedValue(doc('base'));
    api.push.mockImplementation(async (_url, _doc, _token, markdown) => ({ markdown, version: NOW + 1 }));
    const { syncer } = makeSyncer(api);
    syncer.seed(7, 'base');
    const first = syncer.sync(mapping(), 'local one');
    const second = syncer.sync(mapping(), 'local two');
    release(doc('base'));
    await Promise.all([first, second]);
    const pushed = api.push.mock.calls.map((call) => call[3]);
    expect(pushed[pushed.length - 1]).toBe('local two');
  });
});
