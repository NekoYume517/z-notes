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
    local_is_pristine: false,
    local_counts: { folders: 2, notes: 5 },
    cloud_exists: true,
    cloud_version: 4,
    cloud_counts: { folders: 2, notes: 5 },
    recommendation: 'choose',
    already_synced: true,
    initialized: true,
    email: 'alice@example.com',
    last_synced_at: 1_700_000_000,
    server_url: 'ws://127.0.0.1:8787',
    live_phase: 'connected',
    live_connected: true,
    local_tree: EMPTY_TREE,
    cloud_tree: EMPTY_TREE,
    ...partial,
  };
}

function result(action: string): VaultSyncResultDto {
  return {
    version: 4,
    counts: { folders: 2, notes: 5 },
    applied: { nodes: 7, folders: 2, notes: 5 },
    initialized: true,
    last_synced_at: 1_700_000_000,
    action,
  };
}

function live(partial: Partial<VaultLiveStatusDto> = {}): VaultLiveStatusDto {
  return {
    phase: 'connected',
    connected: true,
    server_url: 'ws://127.0.0.1:8787',
    last_error: null,
    last_synced_at: null,
    last_version: null,
    ...partial,
  };
}

function fakeSettingsApi(signedIn: boolean) {
  const api = {
    accountInfo: vi.fn().mockResolvedValue(signedIn ? ACCOUNT : SIGNED_OUT),
    login: vi.fn(),
    browserLoginStart: vi.fn().mockResolvedValue({
      flow_id: 'flow-1',
      user_code: 'ABCD-1234',
      authorize_url: 'http://127.0.0.1:8787/authorize?code=ABCD1234',
      expires_in: 600,
      interval: 2,
    }),
    browserLoginPoll: vi.fn().mockResolvedValue({ status: 'pending', account: null }),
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
  return api as typeof api & SettingsApi;
}

function fakeVaultApi(): VaultSyncApi & Record<string, ReturnType<typeof vi.fn>> {
  const api = {
    status: vi.fn().mockResolvedValue(syncState()),
    upload: vi.fn().mockResolvedValue(result('upload')),
    pull: vi.fn().mockResolvedValue(result('pull')),
    mergePreview: vi.fn().mockResolvedValue({
      local: EMPTY_TREE, cloud: EMPTY_TREE, merged: EMPTY_TREE,
      merged_snapshot: { version: 0, folders: [], notes: [] },
      changes: [], counts: { folders: 0, notes: 0 }, cloud_version: 0, local_count: 0, cloud_count: 0,
    }),
    mergeApply: vi.fn().mockResolvedValue(result('merge')),
    mergeKeep: vi.fn().mockResolvedValue(result('merge')),
    start: vi.fn().mockResolvedValue(live()),
    stop: vi.fn().mockResolvedValue(live({ phase: 'offline', connected: false })),
    pushLocal: vi.fn(),
    sendNote: vi.fn().mockResolvedValue(live()),
    liveStatus: vi.fn().mockResolvedValue(live()),
    record: vi.fn().mockResolvedValue(syncState()),
    exportSnapshot: vi.fn(),
    applySnapshot: vi.fn(),
    noteIds: vi.fn().mockResolvedValue({}),
    noteDocId: vi.fn().mockResolvedValue(null),
  };
  return api as unknown as VaultSyncApi & Record<string, ReturnType<typeof vi.fn>>;
}

const mounted: Array<{ destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mount(api: SettingsApi, vault: VaultSyncApi, extra: Record<string, unknown> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const onaccountchange = vi.fn().mockResolvedValue(undefined);
  const onvaultchanged = vi.fn();
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(AccountSettings, {
        section: 'account',
        api,
        vaultApi: vault,
        onaccountchange,
        onvaultchanged,
        browserPollIntervalMs: 5,
        ...extra,
      }),
    ),
  );
  mounted.push({
    destroy: () => {
      root.unmount();
      target.remove();
    },
  });
  return { target, onaccountchange, onvaultchanged };
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(root.querySelectorAll('button')).find(
    button => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

describe('AccountSettings 我的 page', () => {
  it('renders the profile card, connection rows, live error and export/import actions', async () => {
    const api = fakeSettingsApi(true);
    const vault = fakeVaultApi();
    const onexportlibrary = vi.fn();
    const onimportlibrary = vi.fn();
    const { target } = mount(api, vault, {
      onexportlibrary,
      onimportlibrary,
      liveStatus: live({ phase: 'error', connected: false, last_error: '登录状态已失效，请重新登录' }),
    });
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="account-email"]')?.textContent).toContain('alice@example.com'),
    );
    const section = target.querySelector('section[aria-labelledby="settings-account"]') as HTMLElement;
    expect(section.querySelector('h2')?.textContent).toBe('我的');
    expect(section.querySelector('.account-avatar')?.textContent).toBe('A');
    expect(section.textContent).toContain('已登录 · 台式机 · Windows');
    expect(section.textContent).toContain('同步服务器');
    expect(section.textContent).toContain('ws://127.0.0.1:8787');
    expect(section.querySelector('[data-testid="vault-sync-summary"]')?.textContent).toContain('客户端与服务器已同步');
    expect(section.querySelector('[data-testid="vault-live-status"]')?.getAttribute('data-tone')).toBe('danger');
    expect(section.querySelector('[data-testid="vault-live-error"]')?.textContent).toBe('登录状态已失效，请重新登录');
    expect(section.textContent).toContain('退出账号后笔记只保存在这台电脑，不再与服务器同步；本地笔记不会删除。');
    expect(section.textContent).toContain('导出整个笔记库为文件夹或 Markdown，或用备份恢复。');

    flushSync(() => buttonByText(section, '导出').click());
    flushSync(() => buttonByText(section, '导入').click());
    expect(onexportlibrary).toHaveBeenCalledTimes(1);
    expect(onimportlibrary).toHaveBeenCalledTimes(1);
  });

  it('opens the sync dialog from the profile card and signs out to the offline browser-login card', async () => {
    const api = fakeSettingsApi(true);
    const vault = fakeVaultApi();
    const { target, onaccountchange } = mount(api, vault);
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="account-email"]')?.textContent).toContain('alice@example.com'),
    );
    flushSync(() => buttonByText(target, '同步设置…').click());
    await vi.waitFor(() => expect(document.body.textContent).toContain('这台电脑和服务器上都有笔记'));
    flushSync(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('这台电脑和服务器上都有笔记'));

    flushSync(() => buttonByText(target, '退出登录').click());
    await vi.waitFor(() => expect(api.logout).toHaveBeenCalledOnce());
    expect(onaccountchange).toHaveBeenCalledWith(false);
    await vi.waitFor(() => expect(buttonByText(target, '在浏览器中登录')).toBeTruthy());
    const section = target.querySelector('section[aria-labelledby="settings-account"]') as HTMLElement;
    expect(section.textContent).toContain('登录 Z-Notes');
    expect(section.querySelector('input[type="password"]')).toBeNull();
  });

  it('lets a signed-out user start browser login on a self-hosted server', async () => {
    const api = fakeSettingsApi(false);
    const vault = fakeVaultApi();
    const { target } = mount(api, vault);
    await vi.waitFor(() => expect(buttonByText(target, '在浏览器中登录')).toBeTruthy());
    flushSync(() => buttonByText(target, '连接其他自建服务器').click());
    const input = target.querySelector('input[type="url"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    flushSync(() => {
      setter?.call(input, 'https://notes.example.com/');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    flushSync(() => buttonByText(target, '在浏览器中登录').click());
    await vi.waitFor(() => expect(api.browserLoginStart).toHaveBeenCalledWith('wss://notes.example.com'));
  });
});
