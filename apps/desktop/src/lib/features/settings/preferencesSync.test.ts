import { describe, expect, it, vi } from 'vitest';
import type { PreferencesDto_Serialize } from '../../ipc/bindings';
import { SettingsStore } from '../../stores/settings';
import {
  applyRemotePreferences,
  localPreferencesPayload,
  preferencesNeedInitialPush,
  samePreferencesPayload,
} from './preferencesSync';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

const PREFS: PreferencesDto_Serialize = {
  theme: 'dark',
  editor: { autosave_delay_ms: 900, snapshot_interval_ms: 9000, first_line_indent: true },
  ai: {
    provider: 'deepseek',
    base_url: 'https://api.deepseek.com',
    model: 'deepseek-reasoner',
    context_length: 65536,
    supports_images: false,
    temperature: null,
    api_key_set: true,
    api_key_hint: '••••1234',
    updated_at: '2026-12-20T00:00:00.000Z',
  },
  updated_at: '2026-12-20T00:00:00.000Z',
};

describe('preferences sync helpers', () => {
  it('builds a theme + editor payload without any AI secret', () => {
    const payload = localPreferencesPayload('system', {
      autosaveDelayMs: 700,
      snapshotIntervalMs: 8000,
      firstLineIndent: true,
    });
    expect(payload).toEqual({
      theme: 'system',
      editor: { autosave_delay_ms: 700, snapshot_interval_ms: 8000, first_line_indent: true },
    });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('api_key');
    expect(serialized).not.toContain('sk-');
    expect(Object.keys(payload).sort()).toEqual(['editor', 'theme']);
  });

  it('compares payloads and detects a missing backend preferences document', () => {
    const a = localPreferencesPayload('light', { autosaveDelayMs: 500, snapshotIntervalMs: 5000, firstLineIndent: false });
    const b = localPreferencesPayload('light', { autosaveDelayMs: 500, snapshotIntervalMs: 5000, firstLineIndent: false });
    const c = localPreferencesPayload('dark', { autosaveDelayMs: 500, snapshotIntervalMs: 5000, firstLineIndent: false });
    expect(samePreferencesPayload(a, b)).toBe(true);
    expect(samePreferencesPayload(a, c)).toBe(false);
    expect(samePreferencesPayload(a, null)).toBe(false);
    expect(preferencesNeedInitialPush({ updated_at: '' })).toBe(true);
    expect(preferencesNeedInitialPush({ updated_at: '2026-12-20T00:00:00.000Z' })).toBe(false);
  });

  it('applies synced theme and editor settings and reports whether anything changed', () => {
    const storage = memoryStorage();
    const settings = new SettingsStore(storage);
    const applyTheme = vi.fn((theme: string) => {
      storage.setItem('znotes.theme', theme);
    });

    expect(applyRemotePreferences(PREFS, { settings, storage, applyTheme })).toBe(true);
    expect(applyTheme).toHaveBeenCalledWith('dark');
    expect(settings.autosaveDelayMs).toBe(900);
    expect(settings.snapshotIntervalMs).toBe(9000);
    expect(settings.firstLineIndent).toBe(true);
    expect(JSON.parse(storage.data.get('znotes.settings') ?? '{}')).toMatchObject({
      autosaveDelayMs: 900,
      snapshotIntervalMs: 9000,
      firstLineIndent: true,
    });

    // Applying the same values again is a no-op (no theme churn, no re-save).
    const again = applyRemotePreferences(PREFS, { settings, storage, applyTheme });
    expect(again).toBe(false);
    expect(applyTheme).toHaveBeenCalledTimes(1);
  });

  it('ignores an unknown theme and keeps local values for missing fields', () => {
    const storage = memoryStorage({ 'znotes.theme': 'light' });
    const settings = new SettingsStore(storage);
    const applyTheme = vi.fn();
    const changed = applyRemotePreferences(
      { theme: 'neon', editor: { autosave_delay_ms: 500, snapshot_interval_ms: 5000, first_line_indent: false } },
      { settings, storage, applyTheme },
    );
    expect(changed).toBe(false);
    expect(applyTheme).not.toHaveBeenCalled();
  });

  it('SettingsStore.applySynced clamps values and notifies subscribers', () => {
    const storage = memoryStorage();
    const store = new SettingsStore(storage);
    const listener = vi.fn();
    store.subscribe(listener);
    store.applySynced({ autosaveDelayMs: 10, snapshotIntervalMs: 999_999, firstLineIndent: true });
    expect(store.autosaveDelayMs).toBe(200);
    expect(store.snapshotIntervalMs).toBe(60_000);
    expect(store.firstLineIndent).toBe(true);
    expect(listener).toHaveBeenCalled();
  });
});
