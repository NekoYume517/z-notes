import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

function readShell(): string {
  const relativePath = 'src/lib/features/shell/AppShell.svelte';
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) throw new Error('Could not locate AppShell.svelte');
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const SHELL = readShell();

describe('settings entry in the shell', () => {
  it('adds a settings entry to the sidebar navigation', () => {
    expect(SHELL).toContain("import SettingsPage from '../settings/SettingsPage.svelte'");
    expect(SHELL).toContain("import { SettingsStore } from '../../stores/settings.svelte'");
    expect(SHELL).toContain('icon="settings"');
    expect(SHELL).toMatch(/label="设置"/);
    expect(SHELL).toContain("active={viewMode === 'settings'}");
    expect(SHELL).toContain('onclick={() => void enterSettings()}');
  });

  it('mounts the page with vault, database and sync server props', () => {
    const branch = SHELL.split("{:else if viewMode === 'settings'}")[1].split('{:else if')[0];
    expect(branch).toContain('<SettingsPage');
    expect(branch).toContain('{settings}');
    expect(branch).toContain('vaultPath={vaultPath}');
    expect(branch).toContain('dbPath={notes.dbPath}');
    expect(branch).toContain('syncServerUrl={shareAvailability.serverUrl || null}');
    expect(branch).toContain('onclose={backToNote}');
  });

  it('applies the persisted timings to autosave', () => {
    expect(SHELL).toContain('debounceMs: settings.autosaveDelayMs');
    expect(SHELL).toContain('snapshotMs: settings.snapshotIntervalMs');
    expect(SHELL).toContain('autosave?.setTiming(timing)');
  });

  it('flushes an open note before opening settings', () => {
    const fn = SHELL.split('async function enterSettings()')[1].split('\n  }')[0];
    expect(fn).toContain('exitSourceModeIfNeeded');
    expect(fn).toContain('autosave.flush()');
    expect(fn).toContain("viewMode = 'settings'");
  });
});
