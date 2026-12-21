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
import { listen } from '@tauri-apps/api/event';
import AccountSettings from './AccountSettings';
import type { SettingsApi } from './devicesApi';
import type { VaultSyncApi } from '../sync/vaultSync';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));

const ACCOUNT: AccountInfoDto_Serialize = {
  signed_in: true,
  email: 'alice@example.com',
  user_id: 'user-1',
  device_id: 'device-a',
  server_url: 'ws://127.0.0.1:8787',
  device_name: '台式机',
  platform: 'windows',
};

const SIGNED_OUT = { ...ACCOUNT, signed_in: false, email: null, user_id: null };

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

function fakeSettingsApi(signedIn: boolean) {
  const api = {
    accountInfo: vi.fn().mockResolvedValue(signedIn ? ACCOUNT : SIGNED_OUT),
    login: vi.fn().mockResolvedValue(ACCOUNT),
    browserLoginStart: vi.fn().mockResolvedValue({
      flow_id: 'flow-1',
      user_code: 'ABCD-1234',
      authorize_url: 'http://127.0.0.1:8787/authorize?code=ABCD1234',
      expires_in: 600,
      interval: 2,
    }),
    browserLoginPoll: vi.fn().mockResolvedValue({ status: 'approved', account: ACCOUNT }),
    browserLoginCancel: vi.fn().mockResolvedValue(undefined),
    openBrowserUrl: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(SIGNED_OUT),
    listDevices: vi.fn().mockResolvedValue([]),
    revokeDevice: vi.fn(),
    revokeAllDevices: vi.fn(),
    attachmentUsage: vi.fn(),
    appInfo: vi.fn(),
    openVaultFolder: vi.fn(),
  };
  return api as unknown as SettingsApi & typeof api;
}

function fakeVaultApi(overrides: Partial<VaultSyncApi> = {}): VaultSyncApi & Record<string, ReturnType<typeof vi.fn>> {
  const api = {
    status: vi.fn().mockResolvedValue(syncState()),
    upload: vi.fn().mockResolvedValue(result('upload')),
    pull: vi.fn().mockResolvedValue(result('pull')),
    mergePreview: vi.fn(),
    mergeApply: vi.fn().mockResolvedValue(result('merge')),
    start: vi.fn().mockResolvedValue(live({ phase: 'connected', connected: true })),
    stop: vi.fn().mockResolvedValue(live()),
    pushLocal: vi.fn(),
    sendNote: vi.fn().mockResolvedValue(live()),
    liveStatus: vi.fn(),
    record: vi.fn().mockResolvedValue(syncState()),
    exportSnapshot: vi.fn(),
    applySnapshot: vi.fn(),
    noteIds: vi.fn().mockResolvedValue({}),
    noteDocId: vi.fn().mockResolvedValue(null),
    ...overrides,
  };
  return api as unknown as VaultSyncApi & Record<string, ReturnType<typeof vi.fn>>;
}

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mount(settingsApi: SettingsApi, vaultApi: VaultSyncApi, extra: Record<string, unknown> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const onaccountchange = vi.fn().mockResolvedValue(undefined);
  const onvaultchanged = vi.fn();
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(AccountSettings, {
        section: 'account',
        api: settingsApi,
        vaultApi,
        onaccountchange,
        onvaultchanged,
        browserPollIntervalMs: 5,
        ...extra,
      }),
    ),
  );
  const entry = {
    target,
    onaccountchange,
    onvaultchanged,
    destroy: () => {
      root.unmount();
      target.remove();
    },
  };
  mounted.push(entry);
  return entry;
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

function targetStart(vault: VaultSyncApi): ReturnType<typeof vi.fn> {
  return (vault as unknown as { start: ReturnType<typeof vi.fn> }).start;
}

async function submitLogin(target: HTMLElement): Promise<void> {
  await vi.waitFor(() => expect(buttonByText(target, '在浏览器中登录')).toBeTruthy());
  flushSync(() => buttonByText(target, '在浏览器中登录').click());
  await vi.waitFor(() =>
    expect(target.querySelector('[data-testid="account-email"]')?.textContent).toContain('alice@example.com'),
  );
}

describe('AccountSettings first-login vault sync', () => {
  it('uploads the local vault directly when the account has no cloud data', async () => {
    const settings = fakeSettingsApi(false);
    const vault = fakeVaultApi({ status: vi.fn().mockResolvedValue(syncState()) });
    const { target, onvaultchanged } = mount(settings, vault);
    await submitLogin(target);
    await vi.waitFor(() => expect(vault.status).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    await vi.waitFor(() => expect(vault.upload).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    expect(vault.pull).not.toHaveBeenCalled();
    expect(vault.mergePreview).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(vault.start).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    expect(onvaultchanged).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('pulls the cloud vault directly when the local vault only holds the seeded notes', async () => {
    const settings = fakeSettingsApi(false);
    const status = syncState({
      local_is_pristine: true,
      cloud_exists: true,
      cloud_version: 7,
      cloud_counts: { folders: 1, notes: 5 },
      recommendation: 'pull_cloud',
    });
    const vault = fakeVaultApi({ status: vi.fn().mockResolvedValue(status) });
    const { target, onvaultchanged } = mount(settings, vault);
    await submitLogin(target);
    await vi.waitFor(() => expect(vault.pull).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    expect(vault.upload).not.toHaveBeenCalled();
    expect(vault.mergePreview).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onvaultchanged).toHaveBeenCalledWith('pull'));
    await vi.waitFor(() => expect(vault.start).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
  });

  it('opens the choice dialog when both sides hold real data', async () => {
    const settings = fakeSettingsApi(false);
    const status = syncState({
      local_is_pristine: false,
      local_counts: { folders: 2, notes: 3 },
      cloud_exists: true,
      cloud_version: 9,
      cloud_counts: { folders: 1, notes: 4 },
      recommendation: 'choose',
    });
    const vault = fakeVaultApi({
      status: vi.fn().mockResolvedValue(status),
      mergePreview: vi.fn().mockResolvedValue({
        local: status.local_tree, cloud: status.cloud_tree, merged: status.local_tree,
        merged_snapshot: { version: 0, folders: [], notes: [] }, changes: [],
        counts: { folders: 2, notes: 3 }, cloud_version: 9, local_count: 5, cloud_count: 5,
      }),
    });
    const { target } = mount(settings, vault);
    await submitLogin(target);
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('这台电脑和服务器上都有笔记');
    expect(vault.upload).not.toHaveBeenCalled();
    expect(vault.pull).not.toHaveBeenCalled();
    // The dialog loads the merge preview.
    await vi.waitFor(() => expect(vault.mergePreview).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    // Cancelling keeps the login and does not sync.
    flushSync(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(vault.mergeApply).not.toHaveBeenCalled();
  });

  it('does not ask again when this account already completed a first sync here', async () => {
    const settings = fakeSettingsApi(false);
    const status = syncState({
      initialized: true,
      already_synced: true,
      last_synced_at: 1_700_000_000,
      cloud_exists: true,
      cloud_version: 4,
      local_is_pristine: false,
      recommendation: 'choose',
    });
    const vault = fakeVaultApi({ status: vi.fn().mockResolvedValue(status) });
    const { target } = mount(settings, vault);
    await submitLogin(target);
    await vi.waitFor(() => expect(vault.status).toHaveBeenCalled());
    await vi.waitFor(() => expect(vault.start).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    expect(vault.upload).not.toHaveBeenCalled();
    expect(vault.pull).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(target.querySelector('[data-testid="vault-sync-summary"]')?.textContent).toContain('客户端与服务器已同步');
  });

  it('shows the sync summary and live status, and reopens the dialog from 同步设置…', async () => {
    const settings = fakeSettingsApi(true);
    const status = syncState({
      initialized: true,
      already_synced: true,
      last_synced_at: 1_700_000_000,
      cloud_exists: true,
      cloud_version: 4,
      local_is_pristine: false,
      local_counts: { folders: 2, notes: 5 },
      cloud_counts: { folders: 2, notes: 5 },
      recommendation: 'choose',
      live_phase: 'connected',
      live_connected: true,
    });
    const vault = fakeVaultApi({ status: vi.fn().mockResolvedValue(status) });
    const { target } = mount(settings, vault, { liveStatus: live({ phase: 'connected', connected: true }) });
    await vi.waitFor(() => expect(target.querySelector('[data-testid="vault-sync-summary"]')?.textContent).toContain('客户端与服务器已同步'));
    expect(target.querySelector('[data-testid="vault-sync-summary"]')?.textContent).toContain('5 篇笔记、2 个文件夹');
    expect(target.querySelector('[data-testid="vault-live-status"]')?.textContent).toContain('实时同步：已连接');
    flushSync(() => buttonByText(target, '同步设置…').click());
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    expect(vault.status).toHaveBeenCalledTimes(2);
  });

  it('reports an unreachable server without blocking login and allows the dialog later', async () => {
    const settings = fakeSettingsApi(false);
    const vault = fakeVaultApi({ status: vi.fn().mockRejectedValueOnce(new Error('无法连接服务器')).mockResolvedValue(syncState({ local_is_pristine: false, cloud_exists: true, recommendation: 'choose' })) });
    const { target } = mount(settings, vault);
    await submitLogin(target);
    await vi.waitFor(() => expect(target.querySelector('[data-testid="vault-sync-error"]')?.textContent).toContain('无法连接服务器'));
    // Still signed in: the account email is rendered.
    expect(target.querySelector('[data-testid="account-email"]')?.textContent).toContain('alice@example.com');
    flushSync(() => buttonByText(target, '同步设置…').click());
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  });

  it('hides the legacy single-note sync panel for a signed-in account (no misleading 离线/重试同步/高级连接)', async () => {
    const settings = fakeSettingsApi(true);
    const status = syncState({
      initialized: true,
      already_synced: true,
      last_synced_at: 1_700_000_000,
      cloud_exists: true,
      cloud_version: 4,
      local_is_pristine: false,
      recommendation: 'choose',
      live_phase: 'connected',
      live_connected: true,
    });
    const vault = fakeVaultApi({ status: vi.fn().mockResolvedValue(status) });
    const { target } = mount(settings, vault, { liveStatus: live({ phase: 'connected', connected: true }) });
    await vi.waitFor(() => expect(target.querySelector('[data-testid="vault-live-status"]')?.textContent).toContain('实时同步：已连接'));
    const accountSection = target.querySelector('section[aria-labelledby="settings-account"]') as HTMLElement;
    expect(accountSection.querySelector('.sync-settings')).toBeNull();
    expect(accountSection.textContent).not.toContain('离线 · 重试同步');
    expect(accountSection.textContent).not.toContain('重试同步');
    expect(accountSection.textContent).not.toContain('高级连接');
    expect(accountSection.textContent).not.toContain('无法连接服务器');
    // The redesigned 我的 page: profile card + 数据与连接 rows.
    expect(accountSection.textContent).toContain('我的');
    expect(accountSection.textContent).toContain('数据与连接');
    expect(accountSection.textContent).toContain('离线使用');
    expect(accountSection.textContent).toContain('导出与导入数据包');
    // Whole-vault status row and the dialog button remain.
    expect(accountSection.querySelector('[data-testid="vault-live-status"]')?.textContent).toContain('实时同步：已连接');
    expect(accountSection.textContent).toContain('同步设置…');
  });

  it('shows the live channel last_error beneath the status row', async () => {
    const settings = fakeSettingsApi(true);
    const status = syncState({
      initialized: true,
      already_synced: true,
      last_synced_at: 1_700_000_000,
      cloud_exists: true,
      cloud_version: 4,
      local_is_pristine: false,
      recommendation: 'choose',
      live_phase: 'error',
      live_connected: false,
    });
    const vault = fakeVaultApi({ status: vi.fn().mockResolvedValue(status) });
    const { target } = mount(settings, vault, {
      liveStatus: live({ phase: 'error', connected: false, last_error: '登录状态已失效，请重新登录' }),
    });
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="vault-live-status"]')?.textContent).toContain('实时同步：连接出错'),
    );
    const error = target.querySelector('[data-testid="vault-live-error"]');
    expect(error?.textContent).toBe('登录状态已失效，请重新登录');
    expect(error?.getAttribute('role')).toBe('status');
    // Connected channels have no error line.
    const healthy = mount(settings, vault, { liveStatus: live({ phase: 'connected', connected: true, last_error: null }) });
    await vi.waitFor(() =>
      expect(healthy.target.querySelector('[data-testid="vault-live-status"]')?.textContent).toContain('实时同步：已连接'),
    );
    expect(healthy.target.querySelector('[data-testid="vault-live-error"]')).toBeNull();
  });

  it('restarts a dead live worker when the channel stays offline, throttled', async () => {
    const settings = fakeSettingsApi(true);
    const status = syncState({
      initialized: true,
      already_synced: true,
      last_synced_at: 1_700_000_000,
      cloud_exists: true,
      cloud_version: 4,
      local_is_pristine: false,
      recommendation: 'choose',
      live_phase: 'offline',
      live_connected: false,
    });
    const vault = fakeVaultApi({
      status: vi.fn().mockResolvedValue(status),
      liveStatus: vi.fn().mockResolvedValue(live({ phase: 'offline', connected: false, server_url: 'ws://127.0.0.1:8787' })),
      start: vi.fn().mockResolvedValue(live({ phase: 'connecting', connected: false, server_url: 'ws://127.0.0.1:8787' })),
    });
    mount(settings, vault);
    await vi.waitFor(() => expect(targetStart(vault)).toHaveBeenCalledWith('ws://127.0.0.1:8787'), { timeout: 4000 });
    // The next poll must not kick again inside the throttle window.
    await new Promise((resolve) => setTimeout(resolve, 1700));
    expect(targetStart(vault)).toHaveBeenCalledTimes(1);
  });

  it('does not restart the live worker before the first sync completed', async () => {
    const settings = fakeSettingsApi(true);
    const vault = fakeVaultApi({
      status: vi.fn().mockResolvedValue(syncState({ live_phase: 'offline', live_connected: false })),
      liveStatus: vi.fn().mockResolvedValue(live({ phase: 'offline', connected: false })),
    });
    mount(settings, vault);
    await vi.waitFor(() => expect(vault.status).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 1700));
    expect(vault.start).not.toHaveBeenCalled();
  });

  it('keeps the legacy 高级连接 panel for the signed-out account (browser login only, no password form)', async () => {
    const settings = fakeSettingsApi(false);
    const vault = fakeVaultApi();
    const { target } = mount(settings, vault);
    await vi.waitFor(() => expect(buttonByText(target, '在浏览器中登录')).toBeTruthy());
    const accountSection = target.querySelector('section[aria-labelledby="settings-account"]') as HTMLElement;
    expect(accountSection.textContent).toContain('高级连接');
    expect(accountSection.querySelector('.advanced-toggle')).not.toBeNull();
    expect(accountSection.textContent).toContain('登录 Z-Notes');
    expect(accountSection.textContent).toContain('连接其他自建服务器');
    expect(accountSection.querySelector('input[type="password"]')).toBeNull();
    expect(accountSection.querySelector('input[type="email"]')).toBeNull();
  });

  it('stops the live channel and clears the sync summary on logout', async () => {
    const settings = fakeSettingsApi(true);
    const vault = fakeVaultApi({ status: vi.fn().mockResolvedValue(syncState({ initialized: true, already_synced: true, last_synced_at: 1_700_000_000 })) });
    const { target } = mount(settings, vault);
    await vi.waitFor(() => expect(target.querySelector('[data-testid="vault-sync-summary"]')?.textContent).toContain('客户端与服务器已同步'));
    flushSync(() => buttonByText(target, '退出登录').click());
    await vi.waitFor(() => expect(vault.stop).toHaveBeenCalled());
    await vi.waitFor(() => expect(buttonByText(target, '在浏览器中登录')).toBeTruthy());
  });

  it('shows a failed silent upload as a retryable error and keeps the login', async () => {
    const settings = fakeSettingsApi(false);
    const vault = fakeVaultApi({ status: vi.fn().mockResolvedValue(syncState()), upload: vi.fn().mockRejectedValue(new Error('磁盘已满')) });
    const { target } = mount(settings, vault);
    await submitLogin(target);
    await vi.waitFor(() => expect(target.querySelector('[data-testid="vault-sync-error"]')?.textContent).toContain('上传没有完成：磁盘已满'));
    expect(target.querySelector('[data-testid="account-email"]')?.textContent).toContain('alice@example.com');
    expect(vault.start).not.toHaveBeenCalled();
  });

  it('moves the live indicator from connecting to connected when the event arrives (and ignores late connecting replies)', async () => {
    const listeners: Array<(event: { payload: VaultLiveStatusDto }) => void> = [];
    vi.mocked(listen).mockImplementation((async (name: string, handler: (event: { payload: VaultLiveStatusDto }) => void) => {
      if (name === 'vault:sync-status') listeners.push(handler);
      return () => {};
    }) as unknown as typeof listen);
    try {
      const settings = fakeSettingsApi(false);
      const status = syncState({
        initialized: true, already_synced: true, last_synced_at: 1_700_000_000,
        cloud_exists: true, cloud_version: 4, local_is_pristine: false, recommendation: 'choose',
        live_phase: 'connecting', live_connected: false,
      });
      // `start()` resolves with the phase captured at call time ("connecting")
      // even though the worker later emits "connected" — the late reply must
      // not roll the indicator back.
      let resolveStart: (value: VaultLiveStatusDto) => void = () => {};
      const starting = new Promise<VaultLiveStatusDto>((resolve) => { resolveStart = resolve; });
      const vault = fakeVaultApi({
        status: vi.fn().mockResolvedValue(status),
        start: vi.fn().mockReturnValue(starting),
        liveStatus: vi.fn().mockResolvedValue(live({ phase: 'connecting', connected: false })),
      });
      const { target } = mount(settings, vault);
      await submitLogin(target);
      await vi.waitFor(() => expect(target.querySelector('[data-testid="vault-live-status"]')?.textContent).toContain('正在连接'));
      // The worker connects and the event arrives before start() replies.
      await vi.waitFor(() => expect(listeners.length).toBeGreaterThan(0));
      flushSync(() => {
        for (const handler of listeners) handler({ payload: live({ phase: 'connected', connected: true, server_url: 'ws://127.0.0.1:8787' }) });
      });
      await vi.waitFor(() => expect(target.querySelector('[data-testid="vault-live-status"]')?.textContent).toContain('已连接'));
      expect(target.querySelector('[data-testid="vault-live-status"]')?.getAttribute('data-tone')).toBe('ok');
      // Now the stale start() reply resolves: still "connected".
      flushSync(() => resolveStart(live({ phase: 'connecting', connected: false, server_url: 'ws://127.0.0.1:8787' })));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(target.querySelector('[data-testid="vault-live-status"]')?.textContent).toContain('已连接');
      // A real disconnect still applies.
      flushSync(() => {
        for (const handler of listeners) handler({ payload: live({ phase: 'offline', connected: false }) });
      });
      await vi.waitFor(() => expect(target.querySelector('[data-testid="vault-live-status"]')?.textContent).toContain('未连接'));
    } finally {
      vi.mocked(listen).mockResolvedValue(() => {});
    }
  });
});
