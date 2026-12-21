import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type {
  AccountInfoDto_Serialize,
  VaultLiveStatusDto,
  VaultSyncResultDto,
  VaultSyncStateDto,
  VaultTreeDto,
} from '../../ipc/bindings';
import LoginGate from './LoginGate';
import type { SettingsApi } from '../settings/devicesApi';
import type { VaultSyncApi } from '../sync/vaultSync';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));

const ACCOUNT: AccountInfoDto_Serialize = {
  signed_in: true,
  email: 'alice@example.com',
  user_id: 'user-1',
  device_id: 'desktop-1',
  server_url: 'ws://127.0.0.1:8787',
  device_name: 'DESKTOP-TEST',
  platform: 'windows',
};

const START = {
  flow_id: 'flow-1',
  user_code: 'ABCD-1234',
  authorize_url: 'http://127.0.0.1:8787/authorize?code=ABCD1234',
  expires_in: 600,
  interval: 2,
};

const EMPTY_TREE: VaultTreeDto = { items: [], counts: { folders: 0, notes: 0 }, latest_updated_at: null };

function syncState(partial: Partial<VaultSyncStateDto> = {}): VaultSyncStateDto {
  return {
    local_is_pristine: true,
    local_counts: { folders: 1, notes: 2 },
    cloud_exists: false,
    cloud_version: null,
    cloud_counts: { folders: 0, notes: 0 },
    recommendation: 'upload_local',
    already_synced: false,
    initialized: false,
    email: 'alice@example.com',
    last_synced_at: null,
    server_url: 'ws://127.0.0.1:8787',
    live_phase: 'offline',
    live_connected: false,
    local_tree: { ...EMPTY_TREE, counts: { folders: 1, notes: 2 } },
    cloud_tree: EMPTY_TREE,
    ...partial,
  };
}

function result(action: string): VaultSyncResultDto {
  return {
    version: 4,
    counts: { folders: 1, notes: 2 },
    applied: { nodes: 3, folders: 1, notes: 2 },
    initialized: true,
    last_synced_at: 1_700_000_000,
    action,
  };
}

function live(partial: Partial<VaultLiveStatusDto> = {}): VaultLiveStatusDto {
  return {
    phase: 'offline',
    connected: false,
    server_url: null,
    last_error: null,
    last_synced_at: null,
    last_version: null,
    ...partial,
  };
}

function fakeSettingsApi(overrides: Partial<SettingsApi> = {}) {
  const api = {
    accountInfo: vi.fn().mockResolvedValue(ACCOUNT),
    login: vi.fn().mockResolvedValue(ACCOUNT),
    browserLoginStart: vi.fn().mockResolvedValue(START),
    browserLoginPoll: vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending', account: null })
      .mockResolvedValue({ status: 'approved', account: ACCOUNT }),
    browserLoginCancel: vi.fn().mockResolvedValue(undefined),
    openBrowserUrl: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(ACCOUNT),
    listDevices: vi.fn().mockResolvedValue([]),
    revokeDevice: vi.fn(),
    revokeAllDevices: vi.fn(),
    attachmentUsage: vi.fn(),
    appInfo: vi.fn(),
    openVaultFolder: vi.fn(),
    ...overrides,
  };
  return api as typeof api & SettingsApi;
}

function fakeVaultApi(overrides: Partial<VaultSyncApi> = {}) {
  const api = {
    status: vi.fn().mockResolvedValue(syncState()),
    upload: vi.fn().mockResolvedValue(result('upload')),
    pull: vi.fn().mockResolvedValue(result('pull')),
    mergePreview: vi.fn().mockResolvedValue({
      local: EMPTY_TREE,
      cloud: EMPTY_TREE,
      merged: EMPTY_TREE,
      merged_snapshot: { version: 0, folders: [], notes: [] },
      changes: [],
      counts: { folders: 0, notes: 0 },
      cloud_version: 0,
      local_count: 0,
      cloud_count: 0,
    }),
    mergeApply: vi.fn().mockResolvedValue(result('merge')),
    mergeKeep: vi.fn().mockResolvedValue(result('merge')),
    start: vi.fn().mockResolvedValue(live({ phase: 'connected', connected: true, server_url: 'ws://127.0.0.1:8787' })),
    stop: vi.fn().mockResolvedValue(live()),
    pushLocal: vi.fn().mockResolvedValue(live()),
    sendNote: vi.fn().mockResolvedValue(live()),
    liveStatus: vi.fn().mockResolvedValue(live()),
    record: vi.fn().mockResolvedValue(syncState()),
    exportSnapshot: vi.fn(),
    applySnapshot: vi.fn(),
    noteIds: vi.fn().mockResolvedValue({}),
    noteDocId: vi.fn().mockResolvedValue(null),
    ...overrides,
  };
  return api as unknown as VaultSyncApi & typeof api;
}

const mounted: Array<{ destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-theme-preference');
  document.documentElement.style.colorScheme = '';
  document.body.innerHTML = '';
});

function mount(api: SettingsApi, vaultApi: VaultSyncApi) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const onaccountchange = vi.fn().mockResolvedValue(undefined);
  const onvaultchanged = vi.fn();
  const onclose = vi.fn();
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(LoginGate, {
        api,
        vaultApi,
        onaccountchange,
        onvaultchanged,
        onclose,
        pollIntervalMs: 5,
      }),
    ),
  );
  mounted.push({
    destroy: () => {
      root.unmount();
      target.remove();
    },
  });
  return { onaccountchange, onvaultchanged, onclose };
}

function buttonByText(text: string): HTMLButtonElement {
  const found = Array.from(document.body.querySelectorAll('button')).find(
    button => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

describe('LoginGate', () => {
  it('renders the Z-Notes split brand shell with browser login and theme toggle', () => {
    const api = fakeSettingsApi();
    const vault = fakeVaultApi();
    mount(api, vault);
    const text = document.body.textContent ?? '';
    expect(text).toContain('Z-NOTES · 本地优先的笔记工作区');
    expect(text).toContain('笔记有序，');
    expect(text).toContain('思考有着落。');
    expect(text).toContain('记录笔记 / 整理知识 / 同步协作');
    expect(text).toContain('你的笔记工作区');
    expect(text).toContain('登录 Z-Notes');
    expect(text).toContain('在浏览器中登录');
    expect(text).toContain('连接其他自建服务器');
    expect(text).toContain('不连接服务器，离线使用');
    // No reference product branding or copy.
    for (const forbidden of ['文件箱', 'JIAOJIANBOX', '通知有序', '待办有着落']) {
      expect(text).not.toContain(forbidden);
    }
    expect(document.querySelector('input[type="password"]')).toBeNull();

    flushSync(() => (document.querySelector('button[aria-label="深色"]') as HTMLButtonElement).click());
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(localStorage.getItem('znotes.theme')).toBe('dark');
    flushSync(() => (document.querySelector('button[aria-label="浅色"]') as HTMLButtonElement).click());
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(localStorage.getItem('znotes.theme')).toBe('light');
    flushSync(() => (document.querySelector('button[aria-label="跟随系统"]') as HTMLButtonElement).click());
    expect(document.documentElement.getAttribute('data-theme-preference')).toBe('system');
  });

  it('uploads the local vault after browser approval and closes the gate', async () => {
    let releasePending: () => void = () => {};
    const pendingGate = new Promise<void>(resolve => {
      releasePending = resolve;
    });
    const poll = vi
      .fn()
      .mockImplementationOnce(async () => {
        await pendingGate;
        return { status: 'pending', account: null };
      })
      .mockResolvedValue({ status: 'approved', account: ACCOUNT });
    const api = fakeSettingsApi({ browserLoginPoll: poll });
    const vault = fakeVaultApi();
    const { onaccountchange, onvaultchanged, onclose } = mount(api, vault);
    flushSync(() => buttonByText('在浏览器中登录').click());
    await vi.waitFor(() => expect(api.browserLoginStart).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="browser-login-code"]')?.textContent).toBe('ABCD-1234'));
    releasePending();
    await vi.waitFor(() => expect(vault.upload).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    await vi.waitFor(() => expect(vault.start).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    await vi.waitFor(() => expect(onclose).toHaveBeenCalledTimes(1));
    expect(onaccountchange).toHaveBeenCalledWith(true);
    expect(vault.status).toHaveBeenCalledWith('ws://127.0.0.1:8787');
    expect(vault.pull).not.toHaveBeenCalled();
    expect(onvaultchanged).not.toHaveBeenCalled();
  });

  it('pulls the cloud vault when the local vault only holds seeded notes', async () => {
    const api = fakeSettingsApi();
    const status = syncState({
      local_is_pristine: true,
      cloud_exists: true,
      cloud_version: 7,
      cloud_counts: { folders: 1, notes: 5 },
      recommendation: 'pull_cloud',
    });
    const vault = fakeVaultApi({ status: vi.fn().mockResolvedValue(status) });
    const { onvaultchanged, onclose } = mount(api, vault);
    flushSync(() => buttonByText('在浏览器中登录').click());
    await vi.waitFor(() => expect(vault.pull).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    await vi.waitFor(() => expect(onvaultchanged).toHaveBeenCalledWith('pull'));
    await vi.waitFor(() => expect(onclose).toHaveBeenCalledTimes(1));
    expect(vault.upload).not.toHaveBeenCalled();
  });

  it('opens the merge dialog when both sides hold real data and closes the gate afterwards', async () => {
    const api = fakeSettingsApi();
    const status = syncState({
      local_is_pristine: false,
      local_counts: { folders: 2, notes: 3 },
      cloud_exists: true,
      cloud_version: 9,
      cloud_counts: { folders: 1, notes: 4 },
      recommendation: 'choose',
    });
    const vault = fakeVaultApi({ status: vi.fn().mockResolvedValue(status) });
    const { onclose } = mount(api, vault);
    flushSync(() => buttonByText('在浏览器中登录').click());
    await vi.waitFor(() => expect(document.body.textContent).toContain('这台电脑和服务器上都有笔记'));
    await vi.waitFor(() => expect(vault.mergePreview).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    expect(onclose).not.toHaveBeenCalled();
    expect(vault.upload).not.toHaveBeenCalled();
    expect(vault.pull).not.toHaveBeenCalled();
    flushSync(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await vi.waitFor(() => expect(onclose).toHaveBeenCalledTimes(1));
    expect(vault.mergeApply).not.toHaveBeenCalled();
  });

  it('returns to the login screen with a notice when the browser denies the request', async () => {
    const api = fakeSettingsApi({
      browserLoginPoll: vi.fn().mockResolvedValue({ status: 'denied', account: null }),
    });
    const vault = fakeVaultApi();
    const { onclose } = mount(api, vault);
    flushSync(() => buttonByText('在浏览器中登录').click());
    await vi.waitFor(() => expect(document.body.textContent).toContain('已在浏览器中取消登录'));
    expect(onclose).not.toHaveBeenCalled();
    expect(vault.status).not.toHaveBeenCalled();
    expect(buttonByText('在浏览器中登录')).toBeTruthy();
  });

  it('shows the expired notice and keeps the gate open', async () => {
    const api = fakeSettingsApi({
      browserLoginPoll: vi.fn().mockResolvedValue({ status: 'expired', account: null }),
    });
    const vault = fakeVaultApi();
    const { onclose } = mount(api, vault);
    flushSync(() => buttonByText('在浏览器中登录').click());
    await vi.waitFor(() => expect(document.body.textContent).toContain('登录请求已过期，请重新发起登录'));
    expect(onclose).not.toHaveBeenCalled();
  });

  it('shows a start error without closing the gate', async () => {
    const api = fakeSettingsApi({
      browserLoginStart: vi.fn().mockRejectedValue(new Error('无法连接服务器（127.0.0.1:8787），请检查网络与服务器地址')),
    });
    const vault = fakeVaultApi();
    const { onclose } = mount(api, vault);
    flushSync(() => buttonByText('在浏览器中登录').click());
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('无法连接服务器'));
    expect(onclose).not.toHaveBeenCalled();
  });

  it('remembers the offline choice and closes the gate immediately', () => {
    const api = fakeSettingsApi();
    const vault = fakeVaultApi();
    const { onclose } = mount(api, vault);
    flushSync(() => buttonByText('不连接服务器，离线使用').click());
    expect(localStorage.getItem('znotes.loginGate.offline')).toBe('1');
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(api.browserLoginStart).not.toHaveBeenCalled();
    expect(vault.status).not.toHaveBeenCalled();
  });

  it('shows a retryable error when the first sync check fails after login', async () => {
    const api = fakeSettingsApi();
    const vault = fakeVaultApi({
      status: vi.fn().mockRejectedValueOnce(new Error('无法连接服务器')).mockResolvedValue(syncState()),
    });
    const { onclose } = mount(api, vault);
    flushSync(() => buttonByText('在浏览器中登录').click());
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('无法检查同步状态：无法连接服务器'));
    expect(onclose).not.toHaveBeenCalled();
    flushSync(() => buttonByText('进入工作区').click());
    expect(onclose).toHaveBeenCalledTimes(1);
  });
});
