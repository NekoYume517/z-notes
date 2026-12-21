import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { UpdateInfoDto_Serialize } from '../../ipc/bindings';
import { DISMISSED_VERSION_KEY, type UpdateStorage } from './updateModel';
import { UpdateStore, type UpdateApi, type UpdateProgressPayload } from './updateService';
import UpdatePrompt from './UpdatePrompt';

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.restoreAllMocks();
});

const UPDATE: UpdateInfoDto_Serialize = {
  current_version: '0.1.0',
  latest_version: '0.2.0',
  has_update: true,
  release_url: 'https://github.com/NekoYume517/z-notes/releases/tag/v0.2.0',
  release_name: 'Z-Notes 0.2.0',
  notes: '## 更新内容\n\n- **新功能**：支持 [自动更新](https://github.com/NekoYume517/z-notes/releases)\n\n```ts\nconst v = "0.2.0";\n```',
  published_at: '2026-12-20T10:00:00Z',
  asset: {
    name: 'Z-Notes_0.2.0_x64-setup.exe',
    url: 'https://github.com/NekoYume517/z-notes/releases/download/v0.2.0/Z-Notes_0.2.0_x64-setup.exe',
    size: 2048,
    kind: 'installer',
  },
  checked_at: 1_700_000_000,
};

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

function fakeApi(overrides: Partial<UpdateApi> = {}) {
  let progressHandler: ((progress: UpdateProgressPayload) => void) | null = null;
  const api = {
    check: vi.fn(async (): Promise<UpdateInfoDto_Serialize> => UPDATE),
    download: vi.fn(async (_url: string, assetName: string) => ({
      path: `C:/Temp/znotes-updates/1/${assetName}`,
      size: 2048,
      name: assetName,
    })),
    install: vi.fn(async () => {}),
    openRelease: vi.fn(async () => {}),
    listenProgress: vi.fn(async (handler: (progress: UpdateProgressPayload) => void) => {
      progressHandler = handler;
      return () => {
        progressHandler = null;
      };
    }),
    emitProgress(progress: UpdateProgressPayload) {
      progressHandler?.(progress);
    },
  };
  return Object.assign(api, overrides) as typeof api & UpdateApi;
}

async function mountPrompt(options: {
  api?: ReturnType<typeof fakeApi>;
  storage?: ReturnType<typeof memoryStorage>;
} = {}) {
  const api = options.api ?? fakeApi();
  const storage = options.storage ?? memoryStorage();
  const store = new UpdateStore({ api, storage, now: () => 1_700_000_000_000 });
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(createElement(UpdatePrompt, { store })));
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  await store.check();
  return { target, api, store, storage };
}

describe('UpdatePrompt', () => {
  it('shows the new version, metadata and rendered Markdown release notes in a scrollable box', async () => {
    const { target } = await mountPrompt();
    const dialog = target.querySelector('[data-testid="update-prompt"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.textContent).toContain('发现新版本 v0.2.0');
    expect(dialog.textContent).toContain('当前版本 v0.1.0');
    expect(dialog.textContent).toContain('2026-12-20');
    expect(dialog.textContent).toContain('安装包');
    expect(dialog.textContent).toContain('2.0 KB');
    const notes = dialog.querySelector('[data-testid="update-prompt-notes"]') as HTMLElement;
    expect(notes.className).toContain('update-notes-scroll');
    expect(notes.querySelector('h2')?.textContent).toBe('更新内容');
    expect(notes.querySelector('strong')?.textContent).toBe('新功能');
    const link = notes.querySelector('a') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://github.com/NekoYume517/z-notes/releases');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(notes.querySelector('pre code')?.textContent).toContain('const v = "0.2.0"');
    expect(notes.textContent).not.toContain('##');
    expect(notes.textContent).not.toContain('**');
  });

  it('stays hidden until an update prompt is opened', () => {
    const api = fakeApi();
    const store = new UpdateStore({ api, storage: null, now: () => 1000 });
    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = createRoot(target);
    flushSync(() => instance.render(createElement(UpdatePrompt, { store })));
    mounted.push({
      target,
      destroy: () => {
        instance.unmount();
        target.remove();
      },
    });
    expect(target.querySelector('[data-testid="update-prompt"]')).toBeNull();
  });

  it('dismisses with 稍后 and remembers the skipped version', async () => {
    const { target, store, storage } = await mountPrompt();
    flushSync(() => target.querySelector<HTMLButtonElement>('[data-testid="update-prompt-later"]')!.click());
    expect(store.promptOpen).toBe(false);
    expect(target.querySelector('[data-testid="update-prompt"]')).toBeNull();
    expect(storage.data.get(DISMISSED_VERSION_KEY)).toBe('0.2.0');
  });

  it('closes on Escape and on the close button when idle', async () => {
    const { target, store } = await mountPrompt();
    const dialog = target.querySelector('[data-testid="update-prompt"]') as HTMLElement;
    flushSync(() => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(store.promptOpen).toBe(false);

    await store.check({ manual: true });
    expect(store.promptOpen).toBe(true);
    flushSync(() => target.querySelector<HTMLButtonElement>('.update-prompt-close')!.click());
    expect(store.promptOpen).toBe(false);
  });

  it('opens the GitHub release page', async () => {
    const { target, api } = await mountPrompt();
    flushSync(() => target.querySelector<HTMLButtonElement>('[data-testid="update-prompt-release"]')!.click());
    await vi.waitFor(() => expect(api.openRelease).toHaveBeenCalledTimes(1));
    expect(api.openRelease).toHaveBeenCalledWith(
      'https://github.com/NekoYume517/z-notes/releases/tag/v0.2.0',
    );
  });

  it('downloads with live progress and then installs the asset', async () => {
    let finishDownload: (value: { path: string; size: number | null; name: string }) => void = () => {};
    let finishInstall: () => void = () => {};
    const api = fakeApi({
      download: vi.fn(
        () =>
          new Promise<{ path: string; size: number | null; name: string }>((resolve) => {
            finishDownload = resolve;
          }),
      ),
      install: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishInstall = resolve;
          }),
      ),
    });
    const { target, store } = await mountPrompt({ api });
    flushSync(() => target.querySelector<HTMLButtonElement>('[data-testid="update-prompt-install"]')!.click());
    await vi.waitFor(() => expect(api.download).toHaveBeenCalledTimes(1));
    expect(target.querySelector('[data-testid="update-prompt-install"]')?.textContent).toBe('正在下载…');
    // While busy, 稍后/关闭 are disabled and Escape does not dismiss.
    expect(target.querySelector<HTMLButtonElement>('[data-testid="update-prompt-later"]')!.disabled).toBe(true);
    expect(target.querySelector<HTMLButtonElement>('.update-prompt-close')!.disabled).toBe(true);
    flushSync(() => {
      target.querySelector('[data-testid="update-prompt"]')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(store.promptOpen).toBe(true);

    flushSync(() => api.emitProgress({ downloaded: 1024, total: 2048, percent: 50 }));
    const progress = target.querySelector('[data-testid="update-progress"]') as HTMLElement;
    expect(progress.textContent).toContain('已下载 50%');
    expect(progress.textContent).toContain('1.0 KB / 2.0 KB');
    expect(progress.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('50');

    flushSync(() =>
      finishDownload({
        path: 'C:/Temp/znotes-updates/1/Z-Notes_0.2.0_x64-setup.exe',
        size: 2048,
        name: 'Z-Notes_0.2.0_x64-setup.exe',
      }),
    );
    await vi.waitFor(() => expect(api.install).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(target.textContent).toContain('正在启动更新'));
    finishInstall();
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="update-started"]')).not.toBeNull();
    });
    expect(target.querySelector('[data-testid="update-started"]')?.textContent).toContain(
      '安装程序已启动',
    );
    expect(api.install).toHaveBeenCalledWith(
      'C:/Temp/znotes-updates/1/Z-Notes_0.2.0_x64-setup.exe',
      'installer',
    );
    expect(target.querySelector('[data-testid="update-prompt-install"]')).toBeNull();
    expect(store.installPhase).toBe('started');
  });

  it('shows install failures and retries from the prompt', async () => {
    const api = fakeApi();
    api.download.mockRejectedValueOnce(new Error('下载更新失败：文件不完整，请重试'));
    const { target } = await mountPrompt({ api });
    flushSync(() => target.querySelector<HTMLButtonElement>('[data-testid="update-prompt-install"]')!.click());
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="update-install-error"]')?.textContent).toContain(
        '文件不完整',
      );
    });
    const retry = target.querySelector<HTMLButtonElement>('[data-testid="update-prompt-install"]')!;
    expect(retry.textContent).toBe('重试');
    flushSync(() => retry.click());
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="update-started"]')).not.toBeNull();
    });
    expect(api.download).toHaveBeenCalledTimes(2);
  });
});
