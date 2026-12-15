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
  it('adds a settings entry to the sidebar navigation', () => {
    expect(SHELL).toContain("import SettingsPage from '../settings/SettingsPage'");
    expect(SHELL).toContain("import { SettingsStore } from '../../stores/settings'");
    expect(SHELL).toContain('icon="settings"');
    expect(SHELL).toMatch(/label="设置"/);
    expect(SHELL).toContain("active={viewMode === 'settings'}");
    expect(SHELL).toContain('onClick={enterSettings}');
  });

  it('mounts the page with vault, database and sync server props', () => {
    const branch = SHELL.split("if (viewMode === 'settings')")[1].split("if (viewMode === 'trash')")[0];
    expect(branch).toContain('<SettingsPage');
    const mount = branch.replace(/\s+/g, ' ');
    expect(mount).toContain('<SettingsPage');
    expect(mount).toContain('settings={settings} vaultPath={vaultPath} dbPath={dbPath}');
    expect(mount).toContain('syncServerUrl={shareAvailability.serverUrl || null}');
    expect(mount).toContain('viewMode = previousPage');
    expect(mount).toContain('accountRevision={accountRevision} accountSyncError={accountSyncError}');
    expect(SHELL).not.toMatch(/sidebar-sync|account-button|高级连接/);
    expect(SHELL).toContain("void enterSettings('account')");
  });

  it('applies the persisted timings to autosave', () => {
    expect(SHELL).toContain('debounceMs: settings.autosaveDelayMs');
    expect(SHELL).toContain('snapshotMs: settings.snapshotIntervalMs');
    expect(SHELL).toContain('autosave?.setTiming(timing)');
  });

  it('flushes an open note before opening settings', () => {
    const fn = SHELL.split('async function enterSettings(')[1].split('\n  }')[0];
    const guard = SHELL.split('async function settleEditor(')[1].split('\n  }')[0];
    expect(guard).toContain('exitSourceModeIfNeeded');
    expect(guard).toContain('controller.flush()');
    expect(guard).toContain('!result.saved');
    expect(fn).toContain('if (!(await settleEditor())) return;');
    expect(fn).toContain("viewMode = 'settings'");
  });

  it('publishes immediately when entering settings so the tab never looks dead', () => {
    const fn = SHELL.split('async function enterSettings(')[1].split('\n  }')[0];
    expect(fn).toMatch(/viewMode = 'settings';[\s\S]*publish\(\);/);
  });
});
