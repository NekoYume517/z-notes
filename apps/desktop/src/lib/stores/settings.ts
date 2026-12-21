/**
 * User-adjustable editor settings (N71).
 *
 * Two numbers live here: how long typing must rest before the note body is
 * saved, and how often a crash snapshot is written while the document is
 * dirty. Both were constants in the autosave controller; the settings page now
 * makes them adjustable within the bounds below.
 *
 * Persistence follows the layout store's pattern: one namespaced localStorage
 * key, a guarded read (a corrupt payload falls back to defaults rather than
 * blocking startup), clamping in the setters, and an explicit `persist` after
 * every user change so the choice survives a restart.
 */
import { ExternalStore } from './externalStore';

/** Quiet period after the last edit before the body is saved. */
export const DEFAULT_AUTOSAVE_DELAY_MS = 500;
/** Fastest accepted autosave delay. */
export const AUTOSAVE_DELAY_MIN_MS = 200;
/** Slowest accepted autosave delay. */
export const AUTOSAVE_DELAY_MAX_MS = 5000;
/** Autosave slider step. */
export const AUTOSAVE_DELAY_STEP_MS = 100;

/** Cadence of crash snapshots while the document is dirty. */
export const DEFAULT_SNAPSHOT_INTERVAL_MS = 5000;
/** Fastest accepted crash-snapshot interval. */
export const SNAPSHOT_MIN_MS = 1000;
/** Slowest accepted crash-snapshot interval. */
export const SNAPSHOT_MAX_MS = 60_000;
/** Crash-snapshot slider step. */
export const SNAPSHOT_STEP_MS = 1000;

/** localStorage key holding the two settings. */
export const SETTINGS_STORAGE_KEY = 'znotes.settings';

/** Selectable automatic update check cadences, in hours. */
export const UPDATE_INTERVAL_OPTIONS = [1, 6, 12, 24] as const;
/** Default update check cadence: every 12 hours. */
export const DEFAULT_UPDATE_INTERVAL_HOURS = 12;

/** Coerce a stored update interval to one of the offered cadences. */
export function normalizeUpdateIntervalHours(value: unknown): number {
  return typeof value === 'number' &&
    (UPDATE_INTERVAL_OPTIONS as readonly number[]).includes(value)
    ? value
    : DEFAULT_UPDATE_INTERVAL_HOURS;
}

export interface SettingsState {
  /** Debounce before an autosave, in milliseconds. */
  autosaveDelayMs: number;
  /** Interval between crash snapshots, in milliseconds. */
  snapshotIntervalMs: number;
  /** Display-only first-line indent for body paragraphs (never written to Markdown). */
  firstLineIndent: boolean;
  /** Whether the desktop app checks GitHub for new releases automatically. */
  autoUpdateCheck: boolean;
  /** Hours between automatic update checks (1, 6, 12 or 24). */
  updateIntervalHours: number;
}

export interface SettingsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const DEFAULT_SETTINGS: SettingsState = {
  autosaveDelayMs: DEFAULT_AUTOSAVE_DELAY_MS,
  snapshotIntervalMs: DEFAULT_SNAPSHOT_INTERVAL_MS,
  firstLineIndent: false,
  autoUpdateCheck: true,
  updateIntervalHours: DEFAULT_UPDATE_INTERVAL_HOURS,
};

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Clamp a delay to the accepted autosave range (non-finite → default). */
export function clampAutosaveDelay(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_AUTOSAVE_DELAY_MS;
  }
  return clampNumber(value, AUTOSAVE_DELAY_MIN_MS, AUTOSAVE_DELAY_MAX_MS);
}

/** Clamp a snapshot interval to the accepted range (non-finite → default). */
export function clampSnapshotInterval(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SNAPSHOT_INTERVAL_MS;
  }
  return clampNumber(value, SNAPSHOT_MIN_MS, SNAPSHOT_MAX_MS);
}

/** Coerce arbitrary stored JSON into a complete, in-range settings object. */
export function normalizeSettings(input: unknown): SettingsState {
  const source =
    input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  return {
    autosaveDelayMs: clampAutosaveDelay(source.autosaveDelayMs),
    snapshotIntervalMs: clampSnapshotInterval(source.snapshotIntervalMs),
    firstLineIndent: source.firstLineIndent === true,
    autoUpdateCheck: source.autoUpdateCheck !== false,
    updateIntervalHours: normalizeUpdateIntervalHours(source.updateIntervalHours),
  };
}

/** Parse a localStorage payload; corrupt or missing data yields defaults. */
export function parseSettings(raw: string | null): SettingsState {
  if (!raw) return { ...DEFAULT_SETTINGS };
  try {
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function serializeSettings(state: SettingsState): string {
  return JSON.stringify(normalizeSettings(state));
}

export function readSettings(storage: SettingsStorage | null): SettingsState {
  if (!storage) return { ...DEFAULT_SETTINGS };
  try {
    return parseSettings(storage.getItem(SETTINGS_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function writeSettings(
  storage: SettingsStorage | null,
  state: SettingsState,
): void {
  if (!storage) return;
  try {
    storage.setItem(SETTINGS_STORAGE_KEY, serializeSettings(state));
  } catch {
    // Storage may be unavailable (private mode, quota); in-memory values apply.
  }
}

function defaultSettingsStorage(): SettingsStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Reactive settings store used by the shell and the settings page. */
export class SettingsStore extends ExternalStore {
  autosaveDelayMs = DEFAULT_SETTINGS.autosaveDelayMs;
  snapshotIntervalMs = DEFAULT_SETTINGS.snapshotIntervalMs;
  firstLineIndent = DEFAULT_SETTINGS.firstLineIndent;
  autoUpdateCheck = DEFAULT_SETTINGS.autoUpdateCheck;
  updateIntervalHours = DEFAULT_SETTINGS.updateIntervalHours;

  #storage: SettingsStorage | null;

  constructor(storage: SettingsStorage | null = defaultSettingsStorage()) {
    super();
    this.observe([
      'autosaveDelayMs',
      'snapshotIntervalMs',
      'firstLineIndent',
      'autoUpdateCheck',
      'updateIntervalHours',
    ]);
    this.#storage = storage;
    const restored = readSettings(storage);
    this.autosaveDelayMs = restored.autosaveDelayMs;
    this.snapshotIntervalMs = restored.snapshotIntervalMs;
    this.firstLineIndent = restored.firstLineIndent;
    this.autoUpdateCheck = restored.autoUpdateCheck;
    this.updateIntervalHours = restored.updateIntervalHours;
  }

  /** Plain, non-reactive snapshot of the current values. */
  snapshot(): SettingsState {
    return {
      autosaveDelayMs: this.autosaveDelayMs,
      snapshotIntervalMs: this.snapshotIntervalMs,
      firstLineIndent: this.firstLineIndent,
      autoUpdateCheck: this.autoUpdateCheck,
      updateIntervalHours: this.updateIntervalHours,
    };
  }

  persist(): void {
    writeSettings(this.#storage, this.snapshot());
  }

  setAutosaveDelay(value: number): void {
    this.autosaveDelayMs = clampAutosaveDelay(value);
    this.persist();
  }

  setSnapshotInterval(value: number): void {
    this.snapshotIntervalMs = clampSnapshotInterval(value);
    this.persist();
  }

  setFirstLineIndent(value: boolean): void {
    this.firstLineIndent = value === true;
    this.persist();
  }

  setAutoUpdateCheck(value: boolean): void {
    this.autoUpdateCheck = value === true;
    this.persist();
  }

  setUpdateIntervalHours(value: number): void {
    this.updateIntervalHours = normalizeUpdateIntervalHours(value);
    this.persist();
  }

  /**
   * Apply synced preferences (from the vault preferences file / account
   * snapshot) without changing the shape of the local store. Values are
   * clamped like a manual edit and persisted to localStorage.
   */
  applySynced(values: Partial<SettingsState>): void {
    if (typeof values.autosaveDelayMs === 'number') {
      this.autosaveDelayMs = clampAutosaveDelay(values.autosaveDelayMs);
    }
    if (typeof values.snapshotIntervalMs === 'number') {
      this.snapshotIntervalMs = clampSnapshotInterval(values.snapshotIntervalMs);
    }
    if (typeof values.firstLineIndent === 'boolean') {
      this.firstLineIndent = values.firstLineIndent;
    }
    this.persist();
  }

  reset(): void {
    this.autosaveDelayMs = DEFAULT_SETTINGS.autosaveDelayMs;
    this.snapshotIntervalMs = DEFAULT_SETTINGS.snapshotIntervalMs;
    this.firstLineIndent = DEFAULT_SETTINGS.firstLineIndent;
    this.autoUpdateCheck = DEFAULT_SETTINGS.autoUpdateCheck;
    this.updateIntervalHours = DEFAULT_SETTINGS.updateIntervalHours;
    this.persist();
  }
}
