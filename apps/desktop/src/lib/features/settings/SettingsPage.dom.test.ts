import { afterEach, describe, expect, it, vi } from 'vitest';

import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { AccountInfoDto_Serialize, DeviceDto_Serialize } from '../../ipc/bindings';
import { SettingsStore } from '../../stores/settings';
import SettingsPage from './SettingsPage';
import type { SettingsApi } from './devicesApi';
import { UpdateStore, type UpdateApi } from '../update/updateService';

const ACCOUNT: AccountInfoDto_Serialize = {
  signed_in: true,
  email: 'alice@example.com',
  user_id: 'user-1',
  device_id: 'device-a',
  server_url: 'ws://127.0.0.1:8787',
  device_name: '台式机',
  platform: 'windows',
};

const CURRENT: DeviceDto_Serialize = {
  device_id: 'device-a',
  name: '台式机',
  platform: 'windows',
  ip_digest: null,
  created_at: 1_700_000_000,
  last_active_at: 1_700_000_000,
  current: true,
};

const OTHER: DeviceDto_Serialize = {
  device_id: 'device-b',
  name: '笔记本',
  platform: 'macos',
  ip_digest: null,
  created_at: 1_700_000_000,
  last_active_at: 1_700_000_000,
  current: false,
};

function fakeApi() {
  const api = {
    accountInfo: vi.fn(),
    login: vi.fn(),
    browserLoginStart: vi.fn(),
    browserLoginPoll: vi.fn(),
    browserLoginCancel: vi.fn(),
    openBrowserUrl: vi.fn(),
    logout: vi.fn(),
    listDevices: vi.fn(),
    revokeDevice: vi.fn(),
    revokeAllDevices: vi.fn(),
    attachmentUsage: vi.fn(),
    storageUsage: vi.fn(),
    appInfo: vi.fn(),
    openVaultFolder: vi.fn(),
  };
  api.accountInfo.mockResolvedValue(ACCOUNT);
  api.login.mockResolvedValue(ACCOUNT);
  api.browserLoginStart.mockResolvedValue({
    flow_id: 'flow-1',
    user_code: 'ABCD-1234',
    authorize_url: 'http://127.0.0.1:8787/authorize?code=ABCD1234',
    expires_in: 600,
    interval: 2,
  });
  api.browserLoginPoll.mockResolvedValue({ status: 'approved', account: ACCOUNT });
  api.browserLoginCancel.mockResolvedValue(undefined);
  api.openBrowserUrl.mockResolvedValue(undefined);
  api.logout.mockResolvedValue({ ...ACCOUNT, signed_in: false, email: null });
  api.listDevices.mockResolvedValue([CURRENT, OTHER]);
  api.revokeDevice.mockResolvedValue({ device_id: OTHER.device_id, revoked_sessions: 1 });
  api.revokeAllDevices.mockResolvedValue({ revoked: [CURRENT.device_id, OTHER.device_id], failed: [] });
  api.attachmentUsage.mockResolvedValue({ total_bytes: 2048, total_count: 2, kinds: [], top_notes: [] });
  api.storageUsage.mockResolvedValue({
    vault_path: 'D:/Notes',
    total_bytes: 2048,
    note_bytes: 1024,
    attachment_bytes: 1024,
    db_bytes: 8192,
    note_count: 3,
    attachment_count: 2,
    attachment_file_count: 2,
    by_type: [
      { kind: 'text', bytes: 1024, count: 3 },
      { kind: 'image', bytes: 1024, count: 2 },
      { kind: 'video', bytes: 0, count: 0 },
      { kind: 'file', bytes: 0, count: 0 },
    ],
    by_folder: [
      {
        title: '默认',
        bytes: 2048,
        note_count: 3,
        attachment_count: 2,
        bytes_by_type: [
          { kind: 'text', bytes: 1024, count: 3 },
          { kind: 'image', bytes: 1024, count: 2 },
          { kind: 'video', bytes: 0, count: 0 },
          { kind: 'file', bytes: 0, count: 0 },
        ],
      },
    ],
    attachment_kinds: [{ kind: 'image', bytes: 1024, count: 2 }],
  });
  api.appInfo.mockResolvedValue({ version: '0.1.0', build_time: 1_700_000_000 });
  api.openVaultFolder.mockResolvedValue(undefined);
  return api as unknown as SettingsApi & typeof api;
}

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

function mountPage(
  api: SettingsApi,
  store = new SettingsStore(null),
  onaccountchange?: (signedIn: boolean) => Promise<void>,
  extra: Record<string, unknown> = {},
) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(createElement(SettingsPage, {
    settings: store, api, onaccountchange,
    browserPollIntervalMs: 5,
    vaultPath: 'D:/Notes', dbPath: 'D:/Notes/.znotes/index.db',
    ...extra,
  })));
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return target;
}

async function waitFor(fn: () => void): Promise<void> {
  await vi.waitFor(fn);
}

describe('SettingsPage', () => {
  it('shows the signed-in account and both devices', async () => {
    const api = fakeApi();
    const target = mountPage(api);
    await waitFor(() => {
      expect(target.querySelector('[data-testid="account-email"]')?.textContent).toContain(
        'alice@example.com',
      );
    });
    await waitFor(() => {
      expect(target.querySelectorAll('[data-testid="device-row"]').length).toBe(2);
    });
    expect(target.textContent).toContain('当前设备');
    expect(target.textContent).toContain('笔记本');
  });

  it('explains the signed-out state instead of showing an empty device list', async () => {
    const api = fakeApi();
    api.accountInfo.mockResolvedValue({ ...ACCOUNT, signed_in: false, email: null });
    const target = mountPage(api);
    await waitFor(() => {
      expect(target.textContent).toContain('尚未登录');
    });
    expect(target.textContent).toContain('登录账号后');
    expect(api.listDevices).not.toHaveBeenCalled();
  });

  it('shows a network error with a retry action', async () => {
    const api = fakeApi();
    api.listDevices.mockRejectedValueOnce(new Error('无法连接服务器（127.0.0.1:8787）'));
    const target = mountPage(api);
    await waitFor(() => {
      expect(target.textContent).toContain('无法连接服务器');
    });
    expect(buttonByText(target, '重试')).toBeTruthy();
    flushSync(() => buttonByText(target, '重试').click());
    await waitFor(() => {
      expect(target.querySelectorAll('[data-testid="device-row"]').length).toBe(2);
    });
  });

  it('kicks a device after confirmation and removes it immediately', async () => {
    const api = fakeApi();
    const target = mountPage(api);
    await waitFor(() => {
      expect(target.querySelectorAll('[data-testid="device-row"]').length).toBe(2);
    });
    flushSync(() => buttonByText(target, '退出该设备').click());
    expect(target.textContent).toContain('确认退出');
    flushSync(() => buttonByText(target, '确认退出').click());
    await waitFor(() => {
      expect(api.revokeDevice).toHaveBeenCalledWith('device-b');
    });
    await waitFor(() => {
      expect(target.querySelectorAll('[data-testid="device-row"]').length).toBe(1);
    });
    expect(target.textContent).not.toContain('笔记本');
  });

  it('signs out everywhere after confirmation', async () => {
    const api = fakeApi();
    api.revokeAllDevices.mockImplementation(async () => {
      api.accountInfo.mockResolvedValue({ ...ACCOUNT, signed_in: false, email: null });
      return { revoked: [CURRENT.device_id, OTHER.device_id], failed: [] };
    });
    const target = mountPage(api);
    await waitFor(() => {
      expect(target.querySelectorAll('[data-testid="device-row"]').length).toBe(2);
    });
    flushSync(() => buttonByText(target, '退出所有设备').click());
    expect(target.textContent).toContain('所有设备');
    flushSync(() => buttonByText(target, '确认退出').click());
    await waitFor(() => {
      expect(api.revokeAllDevices).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(target.textContent).toContain('尚未登录');
    });
  });

  it('logs in through browser authorization and then loads the server device list', async () => {
    const api = fakeApi();
    api.accountInfo.mockResolvedValue({ ...ACCOUNT, signed_in: false, email: null });
    const onaccountchange = vi.fn().mockResolvedValue(undefined);
    const target = mountPage(api, new SettingsStore(null), onaccountchange);
    await waitFor(() => {
      expect(buttonByText(target, '在浏览器中登录')).toBeTruthy();
    });
    // No client-side password form on the 我的 page.
    expect(target.querySelector('input[type="password"]')).toBeNull();
    flushSync(() => buttonByText(target, '在浏览器中登录').click());
    await waitFor(() => {
      expect(api.browserLoginStart).toHaveBeenCalledWith('ws://127.0.0.1:8787');
    });
    await waitFor(() => {
      expect(api.browserLoginPoll).toHaveBeenCalledWith('flow-1');
    });
    expect(onaccountchange).toHaveBeenCalledWith(true);
    expect(target.textContent).not.toContain('访问令牌');
    await waitFor(() => {
      expect(target.querySelectorAll('[data-testid="device-row"]').length).toBe(2);
    });
  });

  it('disconnects on logout and clears login even if disconnect fails', async () => {
    const api = fakeApi();
    const onaccountchange = vi.fn().mockRejectedValue(new Error('断开失败'));
    const target = mountPage(api, new SettingsStore(null), onaccountchange);
    await waitFor(() => expect(target.querySelector('[data-testid="account-email"]')).not.toBeNull());
    flushSync(() => buttonByText(target, '退出登录').click());
    await waitFor(() => expect(api.logout).toHaveBeenCalledOnce());
    expect(onaccountchange).toHaveBeenCalledWith(false);
    await waitFor(() => expect(buttonByText(target, '在浏览器中登录')).toBeTruthy());
  });

  it('labels the account tab 我的 and shows the redesigned profile / data cards', async () => {
    const api = fakeApi();
    const target = mountPage(api);
    await waitFor(() => expect(target.querySelector('[data-testid="account-email"]')).not.toBeNull());
    const navButton = Array.from(target.querySelectorAll('nav button')).find(
      (button) => button.textContent?.trim() === '我的',
    );
    expect(navButton).toBeTruthy();
    expect(target.textContent).not.toContain('账号与同步');
    flushSync(() => (navButton as HTMLButtonElement).click());
    const section = target.querySelector('section[aria-labelledby="settings-account"]') as HTMLElement;
    expect(section.textContent).toContain('管理个人资料与工作区数据。');
    expect(section.querySelector('.account-profile-card')).not.toBeNull();
    expect(section.querySelector('.account-avatar')?.textContent).toBe('A');
    expect(section.textContent).toContain('同步服务器');
    expect(section.textContent).toContain('数据与连接');
    expect(section.textContent).toContain('离线使用');
    expect(section.textContent).toContain('导出与导入数据包');
  });

  it('applies an autosave delay change to the store immediately', async () => {
    const api = fakeApi();
    const store = new SettingsStore(null);
    const target = mountPage(api, store);
    const slider = target.querySelector(
      'input[aria-label="自动保存延迟"]',
    ) as HTMLInputElement;
    expect(slider.value).toBe('500');
    flushSync(() => {
      slider.value = '1200';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(store.autosaveDelayMs).toBe(1200);
  });

  it('toggles the display-only paragraph first-line indent preference', async () => {
    const api = fakeApi();
    const store = new SettingsStore(null);
    const target = mountPage(api, store);
    const toggle = target.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="段落首行缩进"]',
    )!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.textContent).toBe('已关闭');
    flushSync(() => toggle.click());
    expect(store.firstLineIndent).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.textContent).toBe('已开启');
    expect(target.textContent).toContain('不会写入 Markdown 文件');
    flushSync(() => toggle.click());
    expect(store.firstLineIndent).toBe(false);
  });

  it('renders the redesigned storage section from storage_usage', async () => {
    const api = fakeApi();
    const target = mountPage(api);
    flushSync(() => buttonByText(target, '存储').click());
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-summary"]')).not.toBeNull();
    });
    expect(api.storageUsage).toHaveBeenCalledWith('D:/Notes/.znotes/index.db');
    expect(target.querySelector('[data-testid="storage-path"]')?.textContent).toBe('D:/Notes');
    expect(target.querySelector('[data-testid="storage-summary-attachments"]')?.textContent).toContain('2');
    expect(target.querySelector('[data-testid="storage-type-text"]')?.textContent).toContain('文本');
    expect(target.querySelector('[data-testid="storage-folder-row"]')?.textContent).toContain('默认');
    expect(target.textContent).toContain('0.1.0');
  });

  it('adds an 更新 tab with the updater section (browser fallback by default)', async () => {
    const api = fakeApi();
    const target = mountPage(api);
    const navButton = Array.from(target.querySelectorAll('nav button')).find(
      (button) => button.textContent?.trim() === '更新',
    );
    expect(navButton).toBeTruthy();
    flushSync(() => (navButton as HTMLButtonElement).click());
    await waitFor(() => expect(target.querySelector('[data-testid="update-settings"]')).not.toBeNull());
    expect(target.textContent).toContain('自动更新仅在 Z-Notes 桌面端可用');
    expect(target.querySelector('[data-testid="update-check-button"]')).toBeNull();
  });

  it('shows the desktop updater controls on the 更新 tab when running in Tauri', async () => {
    const api = fakeApi();
    const updateApi: UpdateApi = {
      check: vi.fn(async () => ({
        current_version: '0.1.0',
        latest_version: '0.1.0',
        has_update: false,
        release_url: 'https://github.com/NekoYume517/z-notes/releases',
        release_name: '',
        notes: '',
        published_at: null,
        asset: null,
        checked_at: 1_700_000_000,
      })),
      download: vi.fn(),
      install: vi.fn(),
      openRelease: vi.fn(),
      listenProgress: vi.fn(async () => () => {}),
    };
    const updateStore = new UpdateStore({ api: updateApi, storage: null, now: () => 1_700_000_000_000 });
    const target = mountPage(api, new SettingsStore(null), undefined, {
      updateStore,
      desktop: true,
    });
    const navButton = Array.from(target.querySelectorAll('nav button')).find(
      (button) => button.textContent?.trim() === '更新',
    );
    flushSync(() => (navButton as HTMLButtonElement).click());
    await waitFor(() => {
      expect(target.querySelector('[data-testid="update-check-button"]')).not.toBeNull();
    });
    expect(target.textContent).toContain('启动与更新');
    expect(target.textContent).toContain('自动检查更新');
    expect(target.textContent).toContain('检查间隔');
    const check = target.querySelector<HTMLButtonElement>('[data-testid="update-check-button"]');
    expect(check).not.toBeNull();
    flushSync(() => check!.click());
    await waitFor(() => expect(updateApi.check).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(target.querySelector('[data-testid="update-latest"]')?.textContent).toContain(
        '已是最新版本 v0.1.0',
      );
    });
  });

  it('opens the vault folder through the shared open-external path', async () => {
    const api = fakeApi();
    const target = mountPage(api);
    flushSync(() => buttonByText(target, '存储').click());
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-path"]')?.textContent).toBe('D:/Notes');
    });
    flushSync(() => buttonByText(target, '在文件夹中打开').click());
    await waitFor(() => {
      expect(api.openVaultFolder).toHaveBeenCalledWith('D:/Notes');
    });
  });
});
