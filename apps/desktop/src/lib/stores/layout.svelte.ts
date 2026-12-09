/**
 * Three-pane layout store.
 *
 * Owns the widths and collapse state for the sidebar / note-list / editor
 * shell, persists them to localStorage, and exposes the pure helpers used by
 * both the store and the drag/keyboard splitter.
 *
 * Runes live in a `.svelte.ts` module (compiled by vite-plugin-svelte) so the
 * class fields below are real reactive state outside of any component.
 */

export interface LayoutState {
  /** Remembered expanded width of the left sidebar in CSS pixels. */
  sidebarWidth: number;
  /** Width of the middle note-list column in CSS pixels. */
  listWidth: number;
  /** User preference for a compact icon rail; expanded width is kept. */
  sidebarCollapsed: boolean;
  /** Whether the note-list column is collapsed. */
  listCollapsed: boolean;
  /** Whether the editor column is collapsed (width collapses to 0, value is kept). */
  editorCollapsed: boolean;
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

export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 420;
export const SIDEBAR_DEFAULT_WIDTH = 240;
export const SIDEBAR_COMPACT_WIDTH = 64;
/** Below this viewport width, use a rail without persisting the adaptation. */
export const SIDEBAR_COMPACT_BREAKPOINT = 960;

export const LIST_MIN_WIDTH = 220;
export const LIST_MAX_WIDTH = 480;
export const LIST_DEFAULT_WIDTH = 300;

/** Arrow-key / single-step resize increment, on the 8pt grid. */
export const WIDTH_STEP = 16;

export const DEFAULT_LAYOUT: LayoutState = {
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  listWidth: LIST_DEFAULT_WIDTH,
  sidebarCollapsed: false,
  listCollapsed: false,
  editorCollapsed: false,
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

/** Coerce arbitrary parsed JSON into a valid, clamped layout state. */
export function normalizeLayout(raw: unknown): LayoutState {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_LAYOUT };
  }
  const source = raw as Record<string, unknown>;
  return {
    sidebarWidth: clampSidebarWidth(coerceNumber(source.sidebarWidth, SIDEBAR_DEFAULT_WIDTH)),
    listWidth: clampListWidth(coerceNumber(source.listWidth, LIST_DEFAULT_WIDTH)),
    sidebarCollapsed: coerceBoolean(source.sidebarCollapsed, DEFAULT_LAYOUT.sidebarCollapsed),
    listCollapsed: coerceBoolean(source.listCollapsed, DEFAULT_LAYOUT.listCollapsed),
    editorCollapsed: coerceBoolean(source.editorCollapsed, DEFAULT_LAYOUT.editorCollapsed),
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
    sidebarCollapsed: state.sidebarCollapsed,
    listCollapsed: state.listCollapsed,
    editorCollapsed: state.editorCollapsed,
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

export class LayoutStore {
  sidebarWidth = $state(DEFAULT_LAYOUT.sidebarWidth);
  listWidth = $state(DEFAULT_LAYOUT.listWidth);
  sidebarCollapsed = $state(DEFAULT_LAYOUT.sidebarCollapsed);
  listCollapsed = $state(DEFAULT_LAYOUT.listCollapsed);
  editorCollapsed = $state(DEFAULT_LAYOUT.editorCollapsed);

  /** Transient viewport constraint, deliberately absent from snapshot/storage. */
  viewportWidth = $state(Number.POSITIVE_INFINITY);
  autoCompact = $state(false);
  sidebarCompact = $derived(this.sidebarCollapsed || this.autoCompact);
  visibleSidebarWidth = $derived(
    this.sidebarCompact ? SIDEBAR_COMPACT_WIDTH : this.sidebarWidth,
  );

  #storage: LayoutStorage | null;

  constructor(storage: LayoutStorage | null = defaultLayoutStorage()) {
    this.#storage = storage;
    const restored = readLayout(storage);
    this.sidebarWidth = restored.sidebarWidth;
    this.listWidth = restored.listWidth;
    this.sidebarCollapsed = restored.sidebarCollapsed;
    this.listCollapsed = restored.listCollapsed;
    this.editorCollapsed = restored.editorCollapsed;
  }

  /** Plain, non-reactive snapshot of the current state. */
  snapshot(): LayoutState {
    return {
      sidebarWidth: this.sidebarWidth,
      listWidth: this.listWidth,
      sidebarCollapsed: this.sidebarCollapsed,
      listCollapsed: this.listCollapsed,
      editorCollapsed: this.editorCollapsed,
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

  setSidebarCollapsed(collapsed: boolean, options: PersistOptions = {}): void {
    this.sidebarCollapsed = collapsed;
    if (options.persist !== false) {
      this.persist();
    }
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

  toggleSidebar(options: PersistOptions = {}): void {
    const collapsed = !this.sidebarCompact;
    this.autoCompact = false;
    this.setSidebarCollapsed(collapsed, options);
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
    this.sidebarCollapsed = DEFAULT_LAYOUT.sidebarCollapsed;
    this.listCollapsed = DEFAULT_LAYOUT.listCollapsed;
    this.editorCollapsed = DEFAULT_LAYOUT.editorCollapsed;
    this.persist();
  }
}
