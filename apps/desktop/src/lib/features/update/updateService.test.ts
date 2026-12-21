import { describe, expect, it, vi } from 'vitest';
import type { UpdateInfoDto_Serialize } from '../../ipc/bindings';
import {
  DISMISSED_VERSION_KEY,
  LAST_CHECKED_KEY,
  type UpdateStorage,
} from './updateModel';
import {
  UpdateStore,
  createUpdateApi,
  type UpdateApi,
  type UpdateProgressPayload,
} from './updateService';

function memoryStorage(): UpdateStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function info(overrides: Partial<UpdateInfoDto_Serialize> = {}): UpdateInfoDto_Serialize {
  return {
    current_version: '0.1.0',
    latest_version: '0.2.0',
    has_update: true,
    release_url: 'https://github.com/NekoYume517/z-notes/releases/tag/v0.2.0',
    release_name: 'Z-Notes 0.2.0',
    notes: '## 更新内容\n\n- 新增自动更新',
    published_at: '2026-12-20T10:00:00Z',
    asset: {
      name: 'Z-Notes_0.2.0_x64-setup.exe',
      url: 'https://github.com/NekoYume517/z-notes/releases/download/v0.2.0/Z-Notes_0.2.0_x64-setup.exe',
      size: 1000,
      kind: 'installer',
    },
    checked_at: 1_700_000_000,
    ...overrides,
  };
}

function fakeApi(overrides: Partial<UpdateApi> = {}) {
  let progressHandler: ((progress: UpdateProgressPayload) => void) | null = null;
  let unsubscribed = 0;
  const api = {
    check: vi.fn(async (): Promise<UpdateInfoDto_Serialize> => info()),
    download: vi.fn(async (_url: string, assetName: string) => ({
      path: `C:/Temp/znotes-updates/1/${assetName}`,
      size: 1000,
      name: assetName,
    })),
    install: vi.fn(async () => {}),
    openRelease: vi.fn(async () => {}),
    listenProgress: vi.fn(async (handler: (progress: UpdateProgressPayload) => void) => {
      progressHandler = handler;
      return () => {
        progressHandler = null;
        unsubscribed += 1;
      };
    }),
    emitProgress(progress: UpdateProgressPayload) {
      progressHandler?.(progress);
    },
    get hasListener() {
      return progressHandler !== null;
    },
    get unsubscribed() {
      return unsubscribed;
    },
  };
  return Object.assign(api, overrides) as typeof api & UpdateApi;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('UpdateStore check', () => {
  it('records an up-to-date result, persists the check time and hides the prompt', async () => {
    const storage = memoryStorage();
    const api = fakeApi({
      check: vi.fn(async () => info({ latest_version: '0.1.0', has_update: false })),
    });
    const store = new UpdateStore({ api, storage, now: () => 1_700_000_000_000 });
    const result = await store.check();
    expect(result?.has_update).toBe(false);
    expect(store.phase).toBe('latest');
    expect(store.promptOpen).toBe(false);
    expect(store.lastCheckedAt).toBe(1_700_000_000_000);
    expect(storage.data.get(LAST_CHECKED_KEY)).toBe('1700000000000');
  });

  it('opens the prompt automatically when an update is found and the version was not dismissed', async () => {
    const storage = memoryStorage();
    const store = new UpdateStore({ api: fakeApi(), storage, now: () => 1000 });
    await store.check();
    expect(store.phase).toBe('available');
    expect(store.promptOpen).toBe(true);
    expect(store.info?.latest_version).toBe('0.2.0');
  });

  it('dismissing remembers the version and suppresses later automatic prompts', async () => {
    const storage = memoryStorage();
    const api = fakeApi();
    const store = new UpdateStore({ api, storage, now: () => 1000 });
    await store.check();
    expect(store.promptOpen).toBe(true);
    store.dismissPrompt();
    expect(store.promptOpen).toBe(false);
    expect(storage.data.get(DISMISSED_VERSION_KEY)).toBe('0.2.0');

    await store.check();
    expect(store.phase).toBe('available');
    expect(store.promptOpen).toBe(false);
  });

  it('manual checks still show the prompt for a dismissed version', async () => {
    const storage = memoryStorage();
    const api = fakeApi();
    const store = new UpdateStore({ api, storage, now: () => 1000 });
    await store.check();
    store.dismissPrompt();
    expect(store.promptOpen).toBe(false);
    await store.check({ manual: true });
    expect(store.promptOpen).toBe(true);
  });

  it('a newer version prompts again after an older one was dismissed', async () => {
    const storage = memoryStorage();
    const api = fakeApi();
    const store = new UpdateStore({ api, storage, now: () => 1000 });
    await store.check();
    store.dismissPrompt();
    api.check.mockResolvedValueOnce(info({ latest_version: '0.3.0' }));
    await store.check();
    expect(store.promptOpen).toBe(true);
  });

  it('surfaces check failures without opening the prompt', async () => {
    const api = fakeApi({
      check: vi.fn(async () => {
        throw new Error('检查更新失败：无法连接 GitHub');
      }),
    });
    const store = new UpdateStore({ api, storage: null, now: () => 1000 });
    const result = await store.check();
    expect(result).toBeNull();
    expect(store.phase).toBe('error');
    expect(store.error).toBe('检查更新失败：无法连接 GitHub');
    expect(store.promptOpen).toBe(false);
  });

  it('shares one request between concurrent checks', async () => {
    const pending = deferred<UpdateInfoDto_Serialize>();
    const api = fakeApi({ check: vi.fn(() => pending.promise) });
    const store = new UpdateStore({ api, storage: null, now: () => 1000 });
    const first = store.check();
    const second = store.check();
    expect(store.phase).toBe('checking');
    expect(api.check).toHaveBeenCalledTimes(1);
    pending.resolve(info());
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(store.phase).toBe('available');
  });

  it('uses the server check timestamp when present and falls back to now otherwise', async () => {
    const api = fakeApi({
      check: vi.fn(async () => info({ checked_at: null })),
    });
    const store = new UpdateStore({ api, storage: null, now: () => 555000 });
    await store.check();
    expect(store.lastCheckedAt).toBe(555000);
  });
});

describe('UpdateStore install', () => {
  it('downloads with progress, then installs and reports the started phase', async () => {
    const pending = deferred<{ path: string; size: number | null; name: string }>();
    const api = fakeApi({ download: vi.fn(() => pending.promise) });
    const store = new UpdateStore({ api, storage: null, now: () => 1000 });
    await store.check();

    const run = store.startInstall();
    await vi.waitFor(() => expect(api.download).toHaveBeenCalledTimes(1));
    expect(store.installPhase).toBe('downloading');
    expect(store.busy).toBe(true);
    api.emitProgress({ downloaded: 250, total: 1000, percent: 25 });
    expect(store.progress).toEqual({ downloaded: 250, total: 1000, percent: 25 });
    api.emitProgress({ downloaded: 500, total: null, percent: null });
    // Falls back to the asset size for the percentage when the event omits it.
    expect(store.progress).toEqual({ downloaded: 500, total: 1000, percent: 50 });

    pending.resolve({
      path: 'C:/Temp/znotes-updates/1/Z-Notes_0.2.0_x64-setup.exe',
      size: 1000,
      name: 'Z-Notes_0.2.0_x64-setup.exe',
    });
    const ok = await run;
    expect(ok).toBe(true);
    expect(api.download).toHaveBeenCalledWith(
      'https://github.com/NekoYume517/z-notes/releases/download/v0.2.0/Z-Notes_0.2.0_x64-setup.exe',
      'Z-Notes_0.2.0_x64-setup.exe',
    );
    expect(api.install).toHaveBeenCalledWith(
      'C:/Temp/znotes-updates/1/Z-Notes_0.2.0_x64-setup.exe',
      'installer',
    );
    expect(store.installPhase).toBe('started');
    expect(store.progress).toEqual({ downloaded: 1000, total: 1000, percent: 100 });
    expect(store.downloaded?.name).toBe('Z-Notes_0.2.0_x64-setup.exe');
    expect(api.hasListener).toBe(false);
    expect(api.unsubscribed).toBe(1);
    expect(store.busy).toBe(false);
  });

  it('reports download errors and allows a retry', async () => {
    const api = fakeApi();
    api.download.mockRejectedValueOnce(new Error('下载更新失败：文件不完整，请重试'));
    const store = new UpdateStore({ api, storage: null, now: () => 1000 });
    await store.check();
    expect(await store.startInstall()).toBe(false);
    expect(store.installPhase).toBe('error');
    expect(store.installError).toBe('下载更新失败：文件不完整，请重试');
    expect(api.install).not.toHaveBeenCalled();

    expect(await store.startInstall()).toBe(true);
    expect(store.installPhase).toBe('started');
    expect(store.installError).toBe('');
    expect(api.download).toHaveBeenCalledTimes(2);
  });

  it('reports install errors after a successful download', async () => {
    const api = fakeApi();
    api.install.mockRejectedValueOnce(new Error('无法启动安装程序'));
    const store = new UpdateStore({ api, storage: null, now: () => 1000 });
    await store.check();
    expect(await store.startInstall()).toBe(false);
    expect(store.installPhase).toBe('error');
    expect(store.installError).toBe('无法启动安装程序');
    expect(store.downloaded).not.toBeNull();

    expect(await store.startInstall()).toBe(true);
    expect(api.install).toHaveBeenCalledTimes(2);
  });

  it('fails clearly when the release has no downloadable asset', async () => {
    const api = fakeApi({
      check: vi.fn(async () => info({ asset: null })),
    });
    const store = new UpdateStore({ api, storage: null, now: () => 1000 });
    await store.check();
    expect(await store.startInstall()).toBe(false);
    expect(store.installPhase).toBe('error');
    expect(store.installError).toContain('没有可下载的更新文件');
    expect(api.download).not.toHaveBeenCalled();
  });

  it('ignores install attempts when no update is available and blocks double starts', async () => {
    const api = fakeApi({
      check: vi.fn(async () => info({ has_update: false, latest_version: '0.1.0' })),
    });
    const store = new UpdateStore({ api, storage: null, now: () => 1000 });
    await store.check();
    expect(await store.startInstall()).toBe(false);
    expect(api.download).not.toHaveBeenCalled();

    const pending = deferred<{ path: string; size: number | null; name: string }>();
    const api2 = fakeApi({ download: vi.fn(() => pending.promise) });
    const store2 = new UpdateStore({ api: api2, storage: null, now: () => 1000 });
    await store2.check();
    const first = store2.startInstall();
    await vi.waitFor(() => expect(api2.download).toHaveBeenCalledTimes(1));
    expect(await store2.startInstall()).toBe(false);
    pending.resolve({ path: 'C:/Temp/x.exe', size: 10, name: 'x.exe' });
    expect(await first).toBe(true);
    expect(store2.installPhase).toBe('started');
    // Already started: further clicks are a no-op success.
    expect(await store2.startInstall()).toBe(true);
    expect(api2.download).toHaveBeenCalledTimes(1);
  });

  it('still completes when the progress event bridge is unavailable', async () => {
    const api = fakeApi({
      listenProgress: vi.fn(async () => {
        throw new Error('no event bridge');
      }),
    });
    const store = new UpdateStore({ api, storage: null, now: () => 1000 });
    await store.check();
    expect(await store.startInstall()).toBe(true);
    expect(store.installPhase).toBe('started');
    expect(store.progress?.percent).toBe(100);
  });
});

describe('UpdateStore release page + backend wrapper', () => {
  it('opens the release URL (falling back to the releases page for unsafe URLs)', async () => {
    const api = fakeApi();
    const store = new UpdateStore({ api, storage: null, now: () => 1000 });
    await store.check();
    await store.openReleasePage();
    expect(api.openRelease).toHaveBeenCalledWith(
      'https://github.com/NekoYume517/z-notes/releases/tag/v0.2.0',
    );
    store.info = info({ release_url: 'javascript:alert(1)' });
    await store.openReleasePage();
    expect(api.openRelease).toHaveBeenLastCalledWith(
      'https://github.com/NekoYume517/z-notes/releases',
    );
  });

  it('unwraps command envelopes and surfaces AppError messages', async () => {
    const bindings = {
      updateCheck: vi.fn(async (): Promise<unknown> => ({ status: 'ok', data: info() })),
      updateDownload: vi.fn(async () => ({
        status: 'ok',
        data: { path: 'C:/Temp/a.exe', size: 10, name: 'a.exe' },
      })),
      updateInstall: vi.fn(async () => ({ status: 'ok', data: null })),
      openBrowserUrl: vi.fn(async () => ({ status: 'ok', data: null })),
    };
    const api = createUpdateApi(bindings as never);
    expect((await api.check()).latest_version).toBe('0.2.0');
    expect((await api.download('https://github.com/x', 'a.exe')).path).toBe('C:/Temp/a.exe');
    await api.install('C:/Temp/a.exe', 'installer');
    await api.openRelease('https://github.com/NekoYume517/z-notes/releases');
    expect(bindings.updateDownload).toHaveBeenCalledWith('https://github.com/x', 'a.exe');
    expect(bindings.updateInstall).toHaveBeenCalledWith('C:/Temp/a.exe', 'installer');
    expect(bindings.openBrowserUrl).toHaveBeenCalledWith(
      'https://github.com/NekoYume517/z-notes/releases',
    );

    bindings.updateCheck.mockResolvedValueOnce({
      status: 'error',
      error: { code: 'IO', message: '检查更新失败：无法连接 GitHub', detail: null },
    });
    await expect(api.check()).rejects.toThrow('检查更新失败：无法连接 GitHub');
  });
});
