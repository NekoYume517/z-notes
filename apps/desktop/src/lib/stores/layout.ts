/**
 * Three-pane layout store.
 *
 * Owns the widths and collapse state for the sidebar / note-list / editor
 * shell, persists them to localStorage, and exposes the pure helpers used by
 * both the store and the drag/keyboard splitter.
 */
import { ExternalStore } from './externalStore';

export interface LayoutState {
  /** Remembered expanded width of the left sidebar in CSS pixels. */
  sidebarWidth: number;
  /** Width of the middle note-list column in CSS pixels. */
  listWidth: number;
  /** Remembered width of the docked right-hand AI assistant column in CSS pixels. */
  aiWidth: number;
  /**
   * User preference for the compact icon rail (≈64px) versus the expanded
   * sidebar (icon + text). Persisted under the `sidebarCompactPreference` key;
   * the legacy `sidebarCollapsed` value is migrated to it on read.
   */
  sidebarCompactPreference: boolean;
  /** Whether the note-list column is collapsed. */
  listCollapsed: boolean;
  /** Whether the editor column is collapsed (width collapses to 0, value is kept). */
  editorCollapsed: boolean;
  /** Currently selected note in the list, or null when nothing is chosen yet. */
  selectedNoteId: number | null;
}

export interface LayoutStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface PersistOptions {
  /** Set to false for transient drag frames; defaults to true. */
  persist?: boolean;
}

export const LAYOUT_STORAGE_KEY = 'znotes.layout';

/**
 * Separately persisted marker recording that the user has made an explicit
 * sidebar-mode choice (icon rail vs expanded). While absent, a narrow window
 * may auto-compact; once present, the user's saved choice always wins so a
 * refresh never silently re-collapses an explicit expansion.
 */
export const SIDEBAR_MODE_STORAGE_KEY = 'znotes.sidebarModeExplicit';

export const SIDEBAR_MIN_WIDTH = 120;
export const SIDEBAR_MAX_WIDTH = 420;
export const SIDEBAR_DEFAULT_WIDTH = 240;
/** Minimum width of the expanded functional rail (keeps its labels readable). */
export const RAIL_MIN_WIDTH = 160;
export const SIDEBAR_COMPACT_WIDTH = 64;
/** Below this viewport width, use a rail without persisting the adaptation. */
export const SIDEBAR_COMPACT_BREAKPOINT = 960;

export const LIST_MIN_WIDTH = 176;
export const LIST_MAX_WIDTH = 480;
export const LIST_DEFAULT_WIDTH = 300;

/** Docked AI assistant column width bounds and default. */
export const AI_MIN_WIDTH = 280;
export const AI_MAX_WIDTH = 560;
export const AI_DEFAULT_WIDTH = 360;

/** Arrow-key / single-step resize increment, on the 8pt grid. */
export const WIDTH_STEP = 16;

export const DEFAULT_LAYOUT: LayoutState = {
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  listWidth: LIST_DEFAULT_WIDTH,
  aiWidth: AI_DEFAULT_WIDTH,
  sidebarCompactPreference: false,
  listCollapsed: false,
  editorCollapsed: false,
  selectedNoteId: null,
};

/* --------------------------------------------------------------------------
 * Pure helpers (unit-testable without a component or reactive context)
 * ---------------------------------------------------------------------- */

/** Round toward the nearest pixel and keep the value inside [min, max]. */
export function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function clampSidebarWidth(width: number): number {
  return clamp(width, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
}

export function clampListWidth(width: number): number {
  return clamp(width, LIST_MIN_WIDTH, LIST_MAX_WIDTH);
}

export function clampAiWidth(width: number): number {
  return clamp(width, AI_MIN_WIDTH, AI_MAX_WIDTH);
}

/**
 * Step a width by one increment in `direction` (+1 grows, -1 shrinks),
 * clamped to the supplied bounds. This is the shared keyboard-resize logic.
 */
export function stepWidth(
  current: number,
  direction: 1 | -1,
  min: number,
  max: number,
  step: number = WIDTH_STEP,
): number {
  return clamp(current + direction * step, min, max);
}

function coerceNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function coerceBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Coerce a persisted note id to a number.
 *
 * Notes are addressed by numeric ids. Older payloads may carry a numeric
 * string (or a now-meaningless symbolic id); numeric strings are migrated and
 * anything else falls back to `null` so a corrupt value never blocks startup.
 */
function coerceNoteIdOrNull(value: unknown, fallback: number | null): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && Number.isInteger(parsed)) return parsed;
  }
  if (value === null) {
    return null;
  }
  return fallback;
}

/**
 * Coerce arbitrary parsed JSON into a valid, clamped layout state.
 *
 * Legacy payloads stored the compact preference as a boolean `sidebarCollapsed`.
 * When the new `sidebarCompactPreference` key is absent we read the old key so a
 * `true` value keeps opening the rail after the field was renamed.
 */
export function normalizeLayout(raw: unknown): LayoutState {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_LAYOUT };
  }
  const source = raw as Record<string, unknown>;
  const sidebarCompactPreference = coerceBoolean(
    source.sidebarCompactPreference,
    coerceBoolean(source.sidebarCollapsed, DEFAULT_LAYOUT.sidebarCompactPreference),
  );
  return {
    sidebarWidth: clampSidebarWidth(coerceNumber(source.sidebarWidth, SIDEBAR_DEFAULT_WIDTH)),
    listWidth: clampListWidth(coerceNumber(source.listWidth, LIST_DEFAULT_WIDTH)),
    aiWidth: clampAiWidth(coerceNumber(source.aiWidth, AI_DEFAULT_WIDTH)),
    sidebarCompactPreference,
    listCollapsed: coerceBoolean(source.listCollapsed, DEFAULT_LAYOUT.listCollapsed),
    editorCollapsed: coerceBoolean(source.editorCollapsed, DEFAULT_LAYOUT.editorCollapsed),
    selectedNoteId: coerceNoteIdOrNull(source.selectedNoteId, DEFAULT_LAYOUT.selectedNoteId),
  };
}

/** Parse a serialized layout, falling back to defaults on any corruption. */
export function parseLayout(serialized: string | null): LayoutState {
  if (!serialized) {
    return { ...DEFAULT_LAYOUT };
  }
  try {
    return normalizeLayout(JSON.parse(serialized));
  } catch {
    return { ...DEFAULT_LAYOUT };
  }
}

/** Serialize only the persisted fields, in a stable order. */
export function serializeLayout(state: LayoutState): string {
  return JSON.stringify({
    sidebarWidth: state.sidebarWidth,
    listWidth: state.listWidth,
    aiWidth: state.aiWidth,
    sidebarCompactPreference: state.sidebarCompactPreference,
    listCollapsed: state.listCollapsed,
    editorCollapsed: state.editorCollapsed,
    selectedNoteId: state.selectedNoteId,
  });
}

export function readLayout(storage: LayoutStorage | null): LayoutState {
  if (!storage) {
    return { ...DEFAULT_LAYOUT };
  }
  try {
    return parseLayout(storage.getItem(LAYOUT_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_LAYOUT };
  }
}

export function writeLayout(storage: LayoutStorage | null, state: LayoutState): void {
  if (!storage) {
    return;
  }
  try {
    storage.setItem(LAYOUT_STORAGE_KEY, serializeLayout(state));
  } catch {
    // Storage may be unavailable (private mode, locked-down webview); the
    // in-memory state still applies for this session.
  }
}

/**
 * True when a stored payload still uses the legacy `sidebarCollapsed` key and
 * has not been rewritten under `sidebarCompactPreference` yet. Used by the
 * store constructor to persist the migrated shape exactly once.
 */
export function hasLegacySidebarField(serialized: string | null): boolean {
  if (!serialized) {
    return false;
  }
  try {
    const parsed = JSON.parse(serialized);
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      'sidebarCollapsed' in parsed &&
      !('sidebarCompactPreference' in parsed)
    );
  } catch {
    return false;
  }
}

function defaultLayoutStorage(): LayoutStorage | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/* --------------------------------------------------------------------------
 * Reactive store
 * ---------------------------------------------------------------------- */

export class LayoutStore extends ExternalStore {
  sidebarWidth = DEFAULT_LAYOUT.sidebarWidth;
  listWidth = DEFAULT_LAYOUT.listWidth;
  aiWidth = DEFAULT_LAYOUT.aiWidth;
  sidebarCompactPreference = DEFAULT_LAYOUT.sidebarCompactPreference;
  listCollapsed = DEFAULT_LAYOUT.listCollapsed;
  editorCollapsed = DEFAULT_LAYOUT.editorCollapsed;
  selectedNoteId: number | null = DEFAULT_LAYOUT.selectedNoteId;

  /** Transient viewport constraint, deliberately absent from snapshot/storage. */
  viewportWidth = Number.POSITIVE_INFINITY;
  autoCompact = false;
  /**
   * True once the user has explicitly picked a sidebar mode. Persisted under
   * {@link SIDEBAR_MODE_STORAGE_KEY} and deliberately kept out of
   * {@link LayoutState} / `snapshot()` so the serialized layout shape is
   * unchanged. The narrow-window auto rail is ignored while this is true.
   */
  sidebarModeExplicit = false;

  get sidebarCompact() {
    return this.sidebarCompactPreference || (this.autoCompact && !this.sidebarModeExplicit);
  }

  get visibleSidebarWidth() {
    return this.sidebarCompact ? SIDEBAR_COMPACT_WIDTH : this.sidebarWidth;
  }

  #storage: LayoutStorage | null;

  constructor(storage: LayoutStorage | null = defaultLayoutStorage()) {
    super();
    this.observe([
      'sidebarWidth', 'listWidth', 'aiWidth', 'sidebarCompactPreference', 'listCollapsed',
      'editorCollapsed', 'selectedNoteId', 'viewportWidth', 'autoCompact', 'sidebarModeExplicit',
    ]);
    this.#storage = storage;
    const raw = this.#readRaw();
    const restored = parseLayout(raw);
    this.sidebarWidth = restored.sidebarWidth;
    this.listWidth = restored.listWidth;
    this.aiWidth = restored.aiWidth;
    this.sidebarCompactPreference = restored.sidebarCompactPreference;
    this.listCollapsed = restored.listCollapsed;
    this.editorCollapsed = restored.editorCollapsed;
    this.selectedNoteId = restored.selectedNoteId;
    // Restore the explicit-mode marker so a refresh honours the saved choice
    // instead of letting a narrow window auto-collapse it again.
    this.sidebarModeExplicit = this.#readSidebarModeExplicit();
    // Migrate legacy `sidebarCollapsed` payloads to the new field once.
    if (hasLegacySidebarField(raw)) {
      this.persist();
    }
  }

  #readRaw(): string | null {
    if (!this.#storage) {
      return null;
    }
    try {
      return this.#storage.getItem(LAYOUT_STORAGE_KEY);
    } catch {
      return null;
    }
  }

  #readSidebarModeExplicit(): boolean {
    if (!this.#storage) {
      return false;
    }
    try {
      return this.#storage.getItem(SIDEBAR_MODE_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  }

  #writeSidebarModeExplicit(explicit: boolean): void {
    if (!this.#storage) {
      return;
    }
    try {
      this.#storage.setItem(SIDEBAR_MODE_STORAGE_KEY, explicit ? 'true' : 'false');
    } catch {
      // Storage may be unavailable; the in-memory flag still applies.
    }
  }

  /** Plain, non-reactive snapshot of the current state. */
  snapshot(): LayoutState {
    return {
      sidebarWidth: this.sidebarWidth,
      listWidth: this.listWidth,
      aiWidth: this.aiWidth,
      sidebarCompactPreference: this.sidebarCompactPreference,
      listCollapsed: this.listCollapsed,
      editorCollapsed: this.editorCollapsed,
      selectedNoteId: this.selectedNoteId,
    };
  }

  persist(): void {
    writeLayout(this.#storage, this.snapshot());
  }

  setViewportWidth(width: number): void {
    const narrow = width < SIDEBAR_COMPACT_BREAKPOINT;
    if (narrow !== (this.viewportWidth < SIDEBAR_COMPACT_BREAKPOINT)) {
      this.autoCompact = narrow;
    }
    this.viewportWidth = width;
  }

  setSidebarWidth(width: number, options: PersistOptions = {}): void {
    this.sidebarWidth = clampSidebarWidth(width);
    if (options.persist !== false) {
      this.persist();
    }
  }

  setListWidth(width: number, options: PersistOptions = {}): void {
    this.listWidth = clampListWidth(width);
    if (options.persist !== false) {
      this.persist();
    }
  }

  setAiWidth(width: number, options: PersistOptions = {}): void {
    this.aiWidth = clampAiWidth(width);
    if (options.persist !== false) {
      this.persist();
    }
  }

  nudgeSidebar(direction: 1 | -1, options: PersistOptions = {}): void {
    this.setSidebarWidth(
      stepWidth(this.sidebarWidth, direction, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH),
      options,
    );
  }

  nudgeList(direction: 1 | -1, options: PersistOptions = {}): void {
    this.setListWidth(
      stepWidth(this.listWidth, direction, LIST_MIN_WIDTH, LIST_MAX_WIDTH),
      options,
    );
  }

  /** Set the explicit compact-rail preference (clears any transient auto rail). */
  setSidebarCompactPreference(compact: boolean, options: PersistOptions = {}): void {
    this.sidebarCompactPreference = compact;
    if (options.persist === false) {
      return;
    }
    // The user has now chosen a mode; persist that fact so auto-compaction on
    // a narrow window (including after a refresh) can never override it.
    this.sidebarModeExplicit = true;
    this.persist();
    this.#writeSidebarModeExplicit(true);
  }

  setListCollapsed(collapsed: boolean, options: PersistOptions = {}): void {
    this.listCollapsed = collapsed;
    if (options.persist !== false) {
      this.persist();
    }
  }

  setEditorCollapsed(collapsed: boolean, options: PersistOptions = {}): void {
    this.editorCollapsed = collapsed;
    if (options.persist !== false) {
      this.persist();
    }
  }

  selectNote(id: number | null, options: PersistOptions = {}): void {
    this.selectedNoteId = id;
    if (options.persist !== false) {
      this.persist();
    }
  }

  /** The single sidebar-mode entry: flip compact (icon rail) / expanded. */
  toggleSidebar(options: PersistOptions = {}): void {
    const next = !this.sidebarCompact;
    this.autoCompact = false;
    this.setSidebarCompactPreference(next, options);
  }

  toggleList(options: PersistOptions = {}): void {
    this.setListCollapsed(!this.listCollapsed, options);
  }

  toggleEditor(options: PersistOptions = {}): void {
    this.setEditorCollapsed(!this.editorCollapsed, options);
  }

  /** Restore default widths and expanded state, then persist. */
  reset(): void {
    this.sidebarWidth = DEFAULT_LAYOUT.sidebarWidth;
    this.listWidth = DEFAULT_LAYOUT.listWidth;
    this.aiWidth = DEFAULT_LAYOUT.aiWidth;
    this.sidebarCompactPreference = DEFAULT_LAYOUT.sidebarCompactPreference;
    this.listCollapsed = DEFAULT_LAYOUT.listCollapsed;
    this.editorCollapsed = DEFAULT_LAYOUT.editorCollapsed;
    this.selectedNoteId = DEFAULT_LAYOUT.selectedNoteId;
    // Reset forgets the explicit choice so a narrow window may auto-compact
    // again; clear the persisted marker to match.
    this.sidebarModeExplicit = false;
    this.persist();
    this.#writeSidebarModeExplicit(false);
  }
}
