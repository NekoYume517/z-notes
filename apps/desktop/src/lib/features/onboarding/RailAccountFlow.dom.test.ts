/**
 * Rail account footer + login gate flow (desktop):
 * signed in → logout icon → login gate covers the workspace → choosing
 * "不连接服务器，离线使用" closes the gate and the rail row reads 离线使用 →
 * clicking the offline row re-opens the gate → signing back in restores the
 * account name and logout icon.
 *
 * AppShell cannot be mounted directly in jsdom, so this harness mirrors the
 * shell's state transitions around the real WorkspaceNav and LoginGate.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement, Fragment, useState } from 'react';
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
import WorkspaceNav from '../shell/WorkspaceNav';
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

function syncState(): VaultSyncStateDto {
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

function live(): VaultLiveStatusDto {
  return {
    phase: 'connected',
    connected: true,
    server_url: 'ws://127.0.0.1:8787',
    last_error: null,
    last_synced_at: null,
    last_version: null,
  };
}

function fakeSettingsApi(): SettingsApi {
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
    logout: vi.fn().mockResolvedValue({ ...ACCOUNT, signed_in: false, email: null }),
    listDevices: vi.fn().mockResolvedValue([]),
    revokeDevice: vi.fn(),
    revokeAllDevices: vi.fn(),
    attachmentUsage: vi.fn(),
    appInfo: vi.fn(),
    openVaultFolder: vi.fn(),
  };
  return api as unknown as SettingsApi;
}

function fakeVaultApi(): VaultSyncApi {
  const api = {
    status: vi.fn().mockResolvedValue(syncState()),
    upload: vi.fn().mockResolvedValue(result('upload')),
    pull: vi.fn().mockResolvedValue(result('pull')),
    mergePreview: vi.fn(),
    mergeApply: vi.fn(),
    mergeKeep: vi.fn(),
    start: vi.fn().mockResolvedValue(live()),
    stop: vi.fn().mockResolvedValue({ ...live(), phase: 'offline', connected: false }),
    pushLocal: vi.fn().mockResolvedValue(live()),
    sendNote: vi.fn().mockResolvedValue(live()),
    liveStatus: vi.fn().mockResolvedValue(live()),
    record: vi.fn().mockResolvedValue(syncState()),
    exportSnapshot: vi.fn(),
    applySnapshot: vi.fn(),
    noteIds: vi.fn().mockResolvedValue({}),
    noteDocId: vi.fn().mockResolvedValue(null),
  };
  return api as unknown as VaultSyncApi & typeof api;
}

const mounted: Array<() => void> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.();
  localStorage.clear();
  document.body.innerHTML = '';
});

function buttonByText(text: string): HTMLButtonElement {
  const found = Array.from(document.body.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

function rail(): HTMLElement {
  return document.querySelector<HTMLElement>('.workspace-rail')!;
}

function mountFlow(api: SettingsApi, vault: VaultSyncApi) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);

  function Host() {
    const [expanded, setExpanded] = useState(true);
    const [signedIn, setSignedIn] = useState(true);
    const [email, setEmail] = useState('alice@example.com');
    const [gateOpen, setGateOpen] = useState(false);
    function logout(): void {
      // Same effect as AppShell.handleRailLogout after the logout succeeds.
      setSignedIn(false);
      setEmail('');
      setGateOpen(true);
    }
    function openAccount(): void {
      setGateOpen(true);
    }
    async function accountChange(next: boolean): Promise<void> {
      setSignedIn(next);
      setEmail(next ? 'alice@example.com' : '');
    }
    return createElement(
      Fragment,
      null,
      createElement(WorkspaceNav, {
        tab: 'home',
        onselect: () => {},
        onquicknew: () => {},
        expanded,
        ontoggle: () => setExpanded((value) => !value),
        railwidth: 240,
        accountsignedin: signedIn,
        accountname: email,
        onlogout: logout,
        onopenaccount: openAccount,
      }),
      gateOpen &&
        createElement(LoginGate, {
          api,
          vaultApi: vault,
          onaccountchange: accountChange,
          onclose: () => setGateOpen(false),
          pollIntervalMs: 5,
        }),
    );
  }

  flushSync(() => root.render(createElement(Host)));
  mounted.push(() => {
    flushSync(() => root.unmount());
    target.remove();
  });
}

describe('rail account footer + login gate flow', () => {
  it('logs out to the gate, keeps 离线使用 after choosing offline, and restores the name on sign-in', async () => {
    const api = fakeSettingsApi();
    const vault = fakeVaultApi();
    mountFlow(api, vault);

    // Signed in, expanded: name on the left and the logout icon on the right.
    expect(rail().querySelector('.rail-account-name')?.textContent).toBe('alice@example.com');
    const logoutButton = rail().querySelector<HTMLButtonElement>('[data-action="logout"]')!;
    expect(logoutButton).not.toBeNull();
    expect(logoutButton.getAttribute('aria-label')).toBe('退出登录');
    expect(document.querySelector('.login-gate')).toBeNull();

    // Clicking logout re-opens the full-screen login gate even though the
    // account remembers its server address.
    flushSync(() => logoutButton.click());
    expect(document.querySelector('.login-gate')).not.toBeNull();
    expect(document.body.textContent).toContain('不连接服务器，离线使用');
    expect(rail().querySelector('[data-action="logout"]')).toBeNull();

    // Choosing offline closes the gate and the account row reads 离线使用.
    flushSync(() => buttonByText('不连接服务器，离线使用').click());
    expect(document.querySelector('.login-gate')).toBeNull();
    expect(localStorage.getItem('znotes.loginGate.offline')).toBe('1');
    expect(rail().querySelector('.rail-account')?.getAttribute('data-account')).toBe('offline');
    expect(rail().querySelector('.rail-account-label')?.textContent).toBe('离线使用');
    expect(rail().querySelector('[data-action="logout"]')).toBeNull();

    // Offline does not keep popping the gate; clicking the account row re-opens it explicitly.
    expect(document.querySelector('.login-gate')).toBeNull();
    flushSync(() => rail().querySelector<HTMLButtonElement>('[data-action="account"]')!.click());
    expect(document.querySelector('.login-gate')).not.toBeNull();

    // Signing back in restores the email + logout icon and clears the offline flag.
    flushSync(() => buttonByText('在浏览器中登录').click());
    await vi.waitFor(() => expect(vault.upload).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    await vi.waitFor(() => expect(document.querySelector('.login-gate')).toBeNull());
    expect(localStorage.getItem('znotes.loginGate.offline')).toBeNull();
    expect(rail().querySelector('.rail-account')?.getAttribute('data-account')).toBe('signed-in');
    expect(rail().querySelector('.rail-account-name')?.textContent).toBe('alice@example.com');
    expect(rail().querySelector('[data-action="logout"]')?.getAttribute('aria-label')).toBe('退出登录');
  });

  it('compact form shows only the logout icon when signed in and a user icon when offline', () => {
    const api = fakeSettingsApi();
    const vault = fakeVaultApi();
    mountFlow(api, vault);
    // Collapse the rail through the toggle.
    flushSync(() => rail().querySelector<HTMLButtonElement>('.rail-toggle')!.click());
    expect(rail().classList.contains('expanded')).toBe(false);
    expect(rail().querySelector('.rail-account-name')?.textContent).toBe('alice@example.com');
    const logout = rail().querySelector<HTMLButtonElement>('[data-action="logout"]')!;
    expect(logout).not.toBeNull();
    expect(logout.textContent).toBe('');

    flushSync(() => logout.click());
    flushSync(() => buttonByText('不连接服务器，离线使用').click());
    const offline = rail().querySelector<HTMLButtonElement>('[data-action="account"]')!;
    expect(offline).not.toBeNull();
    expect(offline.getAttribute('aria-label')).toBe('离线使用');
    expect(offline.querySelector('.rail-account-label')?.textContent).toBe('离线使用');
    expect(rail().querySelector('[data-action="logout"]')).toBeNull();
  });
});
