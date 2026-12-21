import { describe, expect, it } from 'vitest';

import {
  AUTOSAVE_DELAY_MAX_MS,
  AUTOSAVE_DELAY_MIN_MS,
  DEFAULT_AUTOSAVE_DELAY_MS,
  DEFAULT_SETTINGS,
  DEFAULT_SNAPSHOT_INTERVAL_MS,
  SETTINGS_STORAGE_KEY,
  SNAPSHOT_MAX_MS,
  SNAPSHOT_MIN_MS,
  SettingsStore,
  clampAutosaveDelay,
  clampSnapshotInterval,
  normalizeSettings,
  parseSettings,
  type SettingsStorage,
} from '../../stores/settings';

function storage(initial: Record<string, string> = {}): SettingsStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe('settings clamping', () => {
  it('defaults the autosave delay to 500ms and allows 200-5000ms', () => {
    expect(DEFAULT_AUTOSAVE_DELAY_MS).toBe(500);
    expect(clampAutosaveDelay(undefined)).toBe(500);
    expect(clampAutosaveDelay(AUTOSAVE_DELAY_MIN_MS - 1)).toBe(AUTOSAVE_DELAY_MIN_MS);
    expect(clampAutosaveDelay(AUTOSAVE_DELAY_MAX_MS + 1)).toBe(AUTOSAVE_DELAY_MAX_MS);
    expect(clampAutosaveDelay(1234.6)).toBe(1235);
  });

  it('defaults the crash-snapshot interval to 5s and clamps it', () => {
    expect(DEFAULT_SNAPSHOT_INTERVAL_MS).toBe(5000);
    expect(clampSnapshotInterval(Number.NaN)).toBe(DEFAULT_SNAPSHOT_INTERVAL_MS);
    expect(clampSnapshotInterval(SNAPSHOT_MIN_MS - 1)).toBe(SNAPSHOT_MIN_MS);
    expect(clampSnapshotInterval(SNAPSHOT_MAX_MS + 1)).toBe(SNAPSHOT_MAX_MS);
  });

  it('normalizes a partial or corrupt payload to a complete object', () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ autosaveDelayMs: 900 })).toEqual({
      autosaveDelayMs: 900,
      snapshotIntervalMs: DEFAULT_SNAPSHOT_INTERVAL_MS,
      firstLineIndent: false,
      autoUpdateCheck: true,
      updateIntervalHours: 12,
    });
    expect(normalizeSettings({ firstLineIndent: 'yes' })).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ firstLineIndent: true })).toEqual({
      ...DEFAULT_SETTINGS,
      firstLineIndent: true,
    });
    expect(parseSettings('{not json')).toEqual(DEFAULT_SETTINGS);
  });
});

describe('SettingsStore persistence', () => {
  it('starts from defaults when storage is empty', () => {
    const store = new SettingsStore(storage());
    expect(store.snapshot()).toEqual(DEFAULT_SETTINGS);
  });

  it('persists a changed delay and restores it on restart', () => {
    const disk = storage();
    const store = new SettingsStore(disk);
    store.setAutosaveDelay(1500);
    store.setSnapshotInterval(12000);
    store.setFirstLineIndent(true);

    expect(JSON.parse(disk.data.get(SETTINGS_STORAGE_KEY) ?? '{}')).toEqual({
      autosaveDelayMs: 1500,
      snapshotIntervalMs: 12000,
      firstLineIndent: true,
      autoUpdateCheck: true,
      updateIntervalHours: 12,
    });

    const restarted = new SettingsStore(disk);
    expect(restarted.snapshot()).toEqual({
      autosaveDelayMs: 1500,
      snapshotIntervalMs: 12000,
      firstLineIndent: true,
      autoUpdateCheck: true,
      updateIntervalHours: 12,
    });
  });

  it('clamps values from storage and after a change', () => {
    const disk = storage({
      [SETTINGS_STORAGE_KEY]: JSON.stringify({
        autosaveDelayMs: 10,
        snapshotIntervalMs: 999999,
      }),
    });
    const store = new SettingsStore(disk);
    expect(store.autosaveDelayMs).toBe(AUTOSAVE_DELAY_MIN_MS);
    expect(store.snapshotIntervalMs).toBe(SNAPSHOT_MAX_MS);
    store.setAutosaveDelay(99999);
    expect(store.autosaveDelayMs).toBe(AUTOSAVE_DELAY_MAX_MS);
  });
});
