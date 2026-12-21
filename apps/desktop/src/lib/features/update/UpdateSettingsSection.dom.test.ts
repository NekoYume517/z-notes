import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { UpdateInfoDto_Serialize } from '../../ipc/bindings';
import { SettingsStore, SETTINGS_STORAGE_KEY, type SettingsStorage } from '../../stores/settings';
import UpdateSettingsSection from './UpdateSettingsSection';
import { UpdateStore, type UpdateApi, type UpdateProgressPayload } from './updateService';

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.restoreAllMocks();
});

const LATEST: UpdateInfoDto_Serialize = {
  current_version: '0.1.0',
  latest_version: '0.1.0',
  has_update: false,
  release_url: 'https://github.com/NekoYume517/z-notes/releases',
  release_name: '',
  notes: '',
  published_at: null,
  asset: null,
  checked_at: 1_700_000_000,
};

const AVAILABLE: UpdateInfoDto_Serialize = {
  current_version: '0.1.0',
  latest_version: '0.2.0',
  has_update: true,
  release_url: 'https://github.com/NekoYume517/z-notes/releases/tag/v0.2.0',
  release_name: 'Z-Notes 0.2.0',
  notes: '## 更新内容\n\n- **新功能**：自动更新\n- 修复若干问题',
  published_at: '2026-12-20T10:00:00Z',
  asset: {
    name: 'Z-Notes_0.2.0_x64-setup.exe',
    url: 'https://github.com/NekoYume517/z-notes/releases/download/v0.2.0/Z-Notes_0.2.0_x64-setup.exe',
    size: 1024,
    kind: 'installer',
  },
  checked_at: 1_700_000_000,
};

function memoryStorage(): SettingsStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function fakeApi(overrides: Partial<UpdateApi> = {}) {
  let progressHandler: ((progress: UpdateProgressPayload) => void) | null = null;
  const api = {
    check: vi.fn(async (): Promise<UpdateInfoDto_Serialize> => AVAILABLE),
    download: vi.fn(async (_url: string, assetName: string) => ({
      path: `C:/Temp/znotes-updates/1/${assetName}`,
      size: 1024,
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

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

function mountSection(options: {
  api?: ReturnType<typeof fakeApi>;
  settings?: SettingsStore;
  desktop?: boolean;
  currentVersion?: string;
  nowMs?: number;
}) {
  const api = options.api ?? fakeApi();
  const settings = options.settings ?? new SettingsStore(memoryStorage());
  const store = new UpdateStore({
    api,
    storage: null,
    now: () => options.nowMs ?? 1_700_000_000_000,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() =>
    instance.render(
      createElement(UpdateSettingsSection, {
        settings,
        store,
        currentVersion: options.currentVersion ?? '0.1.0',
        desktop: options.desktop ?? true,
      }),
    ),
  );
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return { target, api, settings, store };
}

describe('UpdateSettingsSection', () => {
  it('toggles automatic checks and the interval, persisting both to settings', () => {
    const settings = new SettingsStore(memoryStorage());
    const { target } = mountSection({ settings });
    expect(target.textContent).toContain('启动与更新');
    const toggle = target.querySelector<HTMLButtonElement>('[data-testid="update-auto-switch"]')!;
    expect(toggle.getAttribute('role')).toBe('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.textContent).toBe('已开启');
    const intervalButtons = Array.from(
      target.querySelectorAll<HTMLButtonElement>('.update-interval-button'),
    );
    expect(intervalButtons.map((b) => b.textContent)).toEqual([
      '每小时',
      '每 6 小时',
      '每 12 小时',
      '每 24 小时',
    ]);
    expect(intervalButtons.find((b) => b.getAttribute('aria-pressed') === 'true')?.textContent).toBe(
      '每 12 小时',
    );

    flushSync(() => intervalButtons.find((b) => b.dataset.hours === '6')!.click());
    expect(settings.updateIntervalHours).toBe(6);
    expect(
      Array.from(target.querySelectorAll<HTMLButtonElement>('.update-interval-button')).find(
        (b) => b.getAttribute('aria-pressed') === 'true',
      )?.textContent,
    ).toBe('每 6 小时');
    expect(target.textContent).toContain('每 6 小时检查一次 GitHub 发布版本');

    flushSync(() => toggle.click());
    expect(settings.autoUpdateCheck).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.textContent).toBe('已关闭');
    expect(
      Array.from(target.querySelectorAll<HTMLButtonElement>('.update-interval-button')).every(
        (b) => b.disabled,
      ),
    ).toBe(true);
    const persisted = settings.snapshot();
    expect(persisted.autoUpdateCheck).toBe(false);
    expect(persisted.updateIntervalHours).toBe(6);
    expect(SETTINGS_STORAGE_KEY).toBe('znotes.settings');
  });

  it('runs a manual check and shows the up-to-date status and check time', async () => {
    const api = fakeApi({ check: vi.fn(async () => LATEST) });
    const { target } = mountSection({ api, nowMs: 1_700_000_000_000 });
    expect(target.textContent).toContain('当前版本 v0.1.0');
    expect(target.textContent).toContain('尚未检查更新');

    flushSync(() => target.querySelector<HTMLButtonElement>('[data-testid="update-check-button"]')!.click());
    expect(api.check).toHaveBeenCalledTimes(1);
    expect(target.querySelector('[data-testid="update-check-button"]')?.textContent).toBe('正在检查…');
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="update-latest"]')?.textContent).toContain(
        '已是最新版本 v0.1.0',
      );
    });
    expect(target.querySelector('[data-testid="update-check-button"]')?.textContent).toBe('检查更新');
    expect(target.textContent).toContain('上次检查');

    flushSync(() => target.querySelector<HTMLButtonElement>('[data-testid="update-open-release"]')!.click());
    await vi.waitFor(() => expect(api.openRelease).toHaveBeenCalledTimes(1));
    expect(api.openRelease).toHaveBeenCalledWith('https://github.com/NekoYume517/z-notes/releases');
  });

  it('shows a new version with rendered Markdown notes, then downloads and installs it', async () => {
    let finishDownload: (value: { path: string; size: number | null; name: string }) => void = () => {};
    const api = fakeApi({
      download: vi.fn(
        () =>
          new Promise<{ path: string; size: number | null; name: string }>((resolve) => {
            finishDownload = resolve;
          }),
      ),
    });
    const { target } = mountSection({ api });
    flushSync(() => target.querySelector<HTMLButtonElement>('[data-testid="update-check-button"]')!.click());
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="update-available"]')).not.toBeNull();
    });
    const card = target.querySelector('[data-testid="update-available"]') as HTMLElement;
    expect(card.textContent).toContain('发现新版本 v0.2.0');
    expect(card.textContent).toContain('当前版本 v0.1.0');
    expect(card.textContent).toContain('2026-12-20');
    expect(card.textContent).toContain('安装包');
    const notes = target.querySelector('[data-testid="update-notes-scroll"]') as HTMLElement;
    expect(notes.className).toContain('update-notes-scroll');
    expect(notes.querySelector('h2')?.textContent).toBe('更新内容');
    expect(notes.querySelector('strong')?.textContent).toBe('新功能');
    expect(notes.querySelectorAll('li').length).toBe(2);
    expect(notes.textContent).not.toContain('##');

    const install = target.querySelector<HTMLButtonElement>('[data-testid="update-install-button"]')!;
    expect(install.textContent).toBe('立即更新');
    flushSync(() => install.click());
    await vi.waitFor(() => expect(api.download).toHaveBeenCalledTimes(1));
    flushSync(() => api.emitProgress({ downloaded: 512, total: 1024, percent: 50 }));
    const progress = target.querySelector('[data-testid="update-progress"]') as HTMLElement;
    expect(progress).not.toBeNull();
    expect(progress.textContent).toContain('已下载 50%');
    expect(progress.textContent).toContain('512 B / 1.0 KB');
    expect(progress.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('50');
    expect(progress.querySelector<HTMLElement>('.update-progress-fill')?.style.width).toBe('50%');

    flushSync(() =>
      finishDownload({
        path: 'C:/Temp/znotes-updates/1/Z-Notes_0.2.0_x64-setup.exe',
        size: 1024,
        name: 'Z-Notes_0.2.0_x64-setup.exe',
      }),
    );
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
    expect(target.querySelector('[data-testid="update-install-button"]')).toBeNull();
  });

  it('shows check errors and retries on demand', async () => {
    const api = fakeApi();
    api.check.mockRejectedValueOnce(new Error('检查更新失败：无法连接 GitHub'));
    const { target } = mountSection({ api });
    flushSync(() => target.querySelector<HTMLButtonElement>('[data-testid="update-check-button"]')!.click());
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="update-error"]')?.textContent).toContain(
        '检查更新失败：无法连接 GitHub',
      );
    });
    const retry = buttonByText(target.querySelector('[data-testid="update-error"]') as HTMLElement, '重试');
    flushSync(() => retry.click());
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="update-available"]')).not.toBeNull();
    });
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it('shows install errors and retries', async () => {
    const api = fakeApi();
    api.download.mockRejectedValueOnce(new Error('下载更新失败：文件不完整，请重试'));
    const { target } = mountSection({ api });
    flushSync(() => target.querySelector<HTMLButtonElement>('[data-testid="update-check-button"]')!.click());
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="update-install-button"]')).not.toBeNull();
    });
    flushSync(() => target.querySelector<HTMLButtonElement>('[data-testid="update-install-button"]')!.click());
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="update-install-error"]')?.textContent).toContain(
        '文件不完整',
      );
    });
    const button = target.querySelector<HTMLButtonElement>('[data-testid="update-install-button"]')!;
    expect(button.textContent).toBe('重试');
    flushSync(() => button.click());
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="update-started"]')).not.toBeNull();
    });
    expect(api.download).toHaveBeenCalledTimes(2);
  });

  it('explains the browser fallback without calling the updater', () => {
    const api = fakeApi();
    const { target } = mountSection({ api, desktop: false });
    expect(target.textContent).toContain('自动更新仅在 Z-Notes 桌面端可用');
    expect(target.querySelector('[data-testid="update-check-button"]')).toBeNull();
    expect(target.querySelector('[data-testid="update-open-release"]')).toBeNull();
    expect(target.textContent).toContain('当前版本 v0.1.0');
    expect(api.check).not.toHaveBeenCalled();
    expect(api.openRelease).not.toHaveBeenCalled();
  });
});
