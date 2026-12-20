import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

function readShell(): string {
  const relativePath = 'src/lib/features/shell/AppShell.tsx';
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) throw new Error('Could not locate AppShell.tsx');
  return readFileSync(resolve(base, relativePath), 'utf8') + readFileSync(resolve(base, 'src/lib/features/shell/WorkspaceNav.tsx'), 'utf8');
}

const SHELL = readShell();

describe('settings entry in the shell', () => {
  it('adds a persistent settings tab to the functional rail', () => {
    expect(SHELL).toContain("import SettingsPage from '../settings/SettingsPage'");
    expect(SHELL).toContain("import { SettingsStore } from '../../stores/settings'");
    expect(SHELL).toContain("id: 'settings', label: '设置', icon: 'settings'");
    expect(SHELL).toContain('const active = item.id === tab;');
    expect(SHELL).toContain('onClick={() => onselect(item.id)}');
  });

  it('mounts the page with vault, database and sync server props', () => {
    const branch = SHELL.split("visitedTabs.settings && (")[1].split('</div>')[0];
    expect(branch).toContain('<SettingsPage');
    const mount = branch.replace(/\s+/g, ' ');
    expect(mount).toContain('<SettingsPage');
    expect(mount).toContain('settings={settings} vaultPath={vaultPath} dbPath={dbPath}');
    expect(mount).toContain('syncServerUrl={shareAvailability.serverUrl || null}');
    expect(mount).toContain('accountRevision={accountRevision} accountSyncError={accountSyncError}');
    expect(SHELL).not.toMatch(/sidebar-sync|account-button|高级连接/);
    expect(SHELL).toContain("void enterSettings('account')");
  });

  it('applies the persisted timings to autosave', () => {
    expect(SHELL).toContain('debounceMs: settings.autosaveDelayMs');
    expect(SHELL).toContain('snapshotMs: settings.snapshotIntervalMs');
    expect(SHELL).toContain('autosave?.setTiming(timing)');
  });

  it('switches to settings without flushing or unmounting the editor session', () => {
    const fn = SHELL.split('async function enterSettings(')[1].split('\n  }')[0];
    expect(fn).toContain('settingsSection = section');
    expect(fn).toContain("switchTab('settings')");
    expect(fn).not.toContain('settleEditor');
    expect(fn).not.toContain('controller.flush');
  });

  it('keeps the persistent settings panel mounted and hidden when inactive', () => {
    expect(SHELL).toContain("visitedTabs.settings && (");
    expect(SHELL).toContain("hidden={activeTab !== 'settings'}");
    expect(SHELL).toContain("const visitedTabs = { search: false, trash: false, settings: false };");
  });
});

describe('first-launch login gate in the shell', () => {
  it('decides the gate through the shared rules and renders it over the workspace', () => {
    expect(SHELL).toContain("import LoginGate from '../onboarding/LoginGate'");
    expect(SHELL).toContain("import { clearLoginGateOffline, readLoginGateOffline, shouldShowLoginGate } from '../onboarding/loginGateState'");
    expect(SHELL).toContain('void checkLoginGate(generation);');
    expect(SHELL).toContain('if (readLoginGateOffline()) {');
    expect(SHELL).toContain('loginGateOpen = shouldShowLoginGate(info, readLoginGateOffline());');
    expect(SHELL).toContain('{loginGateOpen && (');
    expect(SHELL).toContain('<LoginGate');
    expect(SHELL).toContain('onaccountchange={handleAccountChange}');
    expect(SHELL).toContain('onvaultchanged={(reason: string) => void handleVaultSyncChanged(reason)}');
    expect(SHELL).toContain('onclose={closeLoginGate}');
  });

  it('wires the 我的 export/import rows to the existing transfer flows', () => {
    expect(SHELL).toContain("onexportlibrary={() => void handleExportScope({ kind: 'library' })}");
    expect(SHELL).toContain("onimportlibrary={() => void handleImportInto(defaultImportParent())}");
  });

  it('shows the signed-in account in the rail footer and re-opens the gate after logout', () => {
    expect(SHELL).toContain("import { settingsApi } from '../settings/devicesApi'");
    const nav = SHELL.split('<WorkspaceNav')[1].split('/>')[0];
    expect(nav).toContain('accountsignedin={railAccount.signedIn}');
    expect(nav).toContain('accountname={railAccount.email}');
    expect(nav).toContain('onlogout={() => void handleRailLogout()}');
    expect(nav).toContain('onopenaccount={handleRailOpenAccount}');

    // The rail reads the local account snapshot (email when signed in).
    const refresh = SHELL.split('async function refreshRailAccount()')[1].split('\n  }')[0];
    expect(refresh).toContain('await commands.accountInfo()');
    expect(refresh).toContain('signedIn = !!info?.signed_in');
    expect(refresh).toContain('railAccount = { signedIn, email }');
    expect(refresh).toContain('publish();');
    expect(SHELL).toContain('await refreshRailAccount();');
    expect(SHELL).toContain('void refreshRailAccount();');

    // Logout runs the same sign-out as 我的 → 退出登录 and forces the gate
    // open even when a server address is remembered (no shouldShowLoginGate).
    const logout = SHELL.split('async function handleRailLogout()')[1].split('\n  }')[0];
    expect(logout).toContain('await handleAccountChange(false)');
    expect(logout).toContain('await settingsApi.logout()');
    expect(logout).toContain("railAccount = { signedIn: false, email: '' }");
    expect(logout).toContain('if (isTauriDesktop()) {');
    expect(logout).toContain('clearLoginGateOffline();');
    expect(logout).toContain('loginGateOpen = true;');
    expect(logout).not.toContain('shouldShowLoginGate');
    expect(logout).toContain('showToast(`退出登录失败：${errorMessage(error)}`, \'error\')');

    // The offline rail entry re-opens the gate on desktop (account settings on web).
    const open = SHELL.split('function handleRailOpenAccount()')[1].split('\n  }')[0];
    expect(open).toContain('if (isTauriDesktop()) {');
    expect(open).toContain('loginGateOpen = true;');
    expect(open).toContain("void enterSettings('account')");

    // Signing back in (gate or settings) refreshes the account row.
    const change = SHELL.split('async function handleAccountChange(')[1].split('\n  }')[0];
    expect(change).toContain('await refreshRailAccount()');
    expect(change).toContain("railAccount = { signedIn: false, email: '' }");
    expect(SHELL).toContain('function isTauriDesktop(): boolean');
    expect(SHELL).toContain('__TAURI_INTERNALS__');
  });
});
