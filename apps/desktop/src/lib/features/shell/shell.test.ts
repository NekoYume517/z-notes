import { existsSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  AutosaveConflictError,
  createAutosave,
  isSavePending,
  type AutosaveBackend,
} from '../editor/autosave';
import {
  ABANDON_SAVE_ACTIONS,
  ABANDON_SAVE_CONFIRM_PROMPT,
  CLOSE_PAUSED_ACTIONS,
  CLOSE_PAUSED_PROMPT,
  PERMANENT_CLOSE_PROMPT,
  PERMANENT_SAVE_PROMPT,
  confirmAbandonSave,
  resolveCloseChoice,
  saveFailureKind,
  saveFailureMessage,
} from './AppShell';
import { homeToBrowseHandoff, remoteDocFastPayload, tabSwitchDirection } from './workspaceModel';

import {
  DEFAULT_LAYOUT,
  LAYOUT_STORAGE_KEY,
  LIST_DEFAULT_WIDTH,
  LIST_MAX_WIDTH,
  LIST_MIN_WIDTH,
  LayoutStore,
  RAIL_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_COMPACT_WIDTH,
  SIDEBAR_COMPACT_BREAKPOINT,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  WIDTH_STEP,
  clamp,
  clampListWidth,
  clampSidebarWidth,
  hasLegacySidebarField,
  normalizeLayout,
  parseLayout,
  readLayout,
  serializeLayout,
  stepWidth,
  writeLayout,
  type LayoutStorage,
  type LayoutState,
} from '../../stores/layout';

/* --------------------------------------------------------------------------
 * A minimal, well-behaved storage that records writes.
 * ---------------------------------------------------------------------- */

function createStorage(initial: Record<string, string> = {}): LayoutStorage & {
  readonly data: Map<string, string>;
  readonly getItem: ReturnType<typeof vi.fn>;
  readonly setItem: ReturnType<typeof vi.fn>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      data.set(key, value);
    }),
  };
}

function layout(partial: Partial<LayoutState> = {}): LayoutState {
  return { ...DEFAULT_LAYOUT, ...partial };
}

/* --------------------------------------------------------------------------
 * Pure helpers: clamping and boundaries
 * ---------------------------------------------------------------------- */

describe('clamp', () => {
  it('keeps in-range values and rounds to whole pixels', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(5.4, 0, 10)).toBe(5);
    expect(clamp(5.6, 0, 10)).toBe(6);
  });

  it('clamps below the minimum and above the maximum', () => {
    expect(clamp(-5, 0, 10)).toBe(0);
    expect(clamp(50, 0, 10)).toBe(10);
  });

  it('falls back to the minimum for non-finite input', () => {
    expect(clamp(Number.NaN, 3, 10)).toBe(3);
    expect(clamp(Number.POSITIVE_INFINITY, 3, 10)).toBe(10);
  });
});

describe('column width boundaries', () => {
  it('clamps sidebar width to its min/max', () => {
    expect(clampSidebarWidth(SIDEBAR_MIN_WIDTH - 100)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(SIDEBAR_MAX_WIDTH + 100)).toBe(SIDEBAR_MAX_WIDTH);
    expect(clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH)).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  it('clamps list width to its min/max', () => {
    expect(clampListWidth(LIST_MIN_WIDTH - 100)).toBe(LIST_MIN_WIDTH);
    expect(clampListWidth(LIST_MAX_WIDTH + 100)).toBe(LIST_MAX_WIDTH);
    expect(clampListWidth(LIST_DEFAULT_WIDTH)).toBe(LIST_DEFAULT_WIDTH);
  });

  it('pins the note-list minimum width at 176px', () => {
    expect(LIST_MIN_WIDTH).toBe(176);
    expect(LIST_MIN_WIDTH).toBeLessThan(LIST_DEFAULT_WIDTH);
  });

  it('lowers the expanded sidebar minimum width to 120px', () => {
    expect(SIDEBAR_MIN_WIDTH).toBe(120);
    expect(SIDEBAR_MIN_WIDTH).toBeLessThan(SIDEBAR_DEFAULT_WIDTH);
  });
});

/* --------------------------------------------------------------------------
 * Pure helpers: keyboard stepping
 * ---------------------------------------------------------------------- */

describe('stepWidth (keyboard resize logic)', () => {
  it('grows and shrinks by one step', () => {
    expect(stepWidth(232, 1, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)).toBe(232 + WIDTH_STEP);
    expect(stepWidth(232, -1, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)).toBe(232 - WIDTH_STEP);
  });

  it('never steps past the bounds', () => {
    expect(stepWidth(SIDEBAR_MAX_WIDTH, 1, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)).toBe(
      SIDEBAR_MAX_WIDTH,
    );
    expect(stepWidth(SIDEBAR_MIN_WIDTH, -1, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)).toBe(
      SIDEBAR_MIN_WIDTH,
    );
  });

  it('honors a custom step size', () => {
    expect(stepWidth(200, 1, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH, 5)).toBe(205);
  });
});

/* --------------------------------------------------------------------------
 * Pure helpers: normalization and (de)serialization
 * ---------------------------------------------------------------------- */

describe('normalizeLayout', () => {
  it('fills missing fields from defaults', () => {
    expect(normalizeLayout({ sidebarWidth: 300 })).toEqual(layout({ sidebarWidth: 300 }));
  });

  it('clamps out-of-range widths and coerces booleans', () => {
    const result = normalizeLayout({
      sidebarWidth: 10_000,
      listWidth: 1,
      sidebarCompactPreference: true,
      listCollapsed: 'yes',
    });
    expect(result.sidebarWidth).toBe(SIDEBAR_MAX_WIDTH);
    expect(result.listWidth).toBe(LIST_MIN_WIDTH);
    expect(result.sidebarCompactPreference).toBe(true);
    expect(result.listCollapsed).toBe(false);
  });

  it('migrates the legacy sidebarCollapsed field to sidebarCompactPreference', () => {
    expect(normalizeLayout({ sidebarCollapsed: true }).sidebarCompactPreference).toBe(true);
    expect(normalizeLayout({ sidebarCollapsed: false }).sidebarCompactPreference).toBe(false);
  });

  it('prefers the new field when both old and new are present', () => {
    expect(
      normalizeLayout({ sidebarCollapsed: true, sidebarCompactPreference: false })
        .sidebarCompactPreference,
    ).toBe(false);
  });

  it('returns defaults for non-object input', () => {
    expect(normalizeLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout('nope')).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout(42)).toEqual(DEFAULT_LAYOUT);
  });
});

describe('parse / serialize', () => {
  it('round-trips a layout through serialization', () => {
    const state = layout({
      sidebarWidth: 300,
      listWidth: 360,
      sidebarCompactPreference: true,
      selectedNoteId: 42,
    });
    expect(parseLayout(serializeLayout(state))).toEqual(state);
  });

  it('falls back to defaults for null or corrupt payloads', () => {
    expect(parseLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('{ not json')).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('')).toEqual(DEFAULT_LAYOUT);
  });

  it('serializes the renamed compact field and never the legacy one', () => {
    const parsed = JSON.parse(serializeLayout(layout()));
    expect(Object.keys(parsed).sort()).toEqual(
      [
        'aiWidth',
        'editorCollapsed',
        'listCollapsed',
        'listWidth',
        'selectedNoteId',
        'sidebarCompactPreference',
        'sidebarWidth',
      ].sort(),
    );
    expect(Object.prototype.hasOwnProperty.call(parsed, 'sidebarCollapsed')).toBe(false);
  });
});

describe('readLayout / writeLayout', () => {
  it('writes under the documented key and reads it back', () => {
    const storage = createStorage();
    const state = layout({ sidebarWidth: 300, sidebarCompactPreference: true });

    writeLayout(storage, state);

    expect(storage.data.has(LAYOUT_STORAGE_KEY)).toBe(true);
    expect(readLayout(storage)).toEqual(state);
  });

  it('survives a null storage and a throwing storage', () => {
    expect(readLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(() => writeLayout(null, DEFAULT_LAYOUT)).not.toThrow();

    const broken: LayoutStorage = {
      getItem() {
        throw new Error('blocked');
      },
      setItem() {
        throw new Error('blocked');
      },
    };
    expect(readLayout(broken)).toEqual(DEFAULT_LAYOUT);
    expect(() => writeLayout(broken, DEFAULT_LAYOUT)).not.toThrow();
  });
});

describe('hasLegacySidebarField', () => {
  it('detects an un-migrated sidebarCollapsed payload only', () => {
    expect(hasLegacySidebarField(JSON.stringify({ sidebarCollapsed: true }))).toBe(true);
    expect(
      hasLegacySidebarField(JSON.stringify({ sidebarCompactPreference: true })),
    ).toBe(false);
    expect(
      hasLegacySidebarField(
        JSON.stringify({ sidebarCollapsed: true, sidebarCompactPreference: true }),
      ),
    ).toBe(false);
    expect(hasLegacySidebarField(null)).toBe(false);
    expect(hasLegacySidebarField('{ not json')).toBe(false);
  });
});

/* --------------------------------------------------------------------------
 * Reactive store
 * ---------------------------------------------------------------------- */

describe('LayoutStore', () => {
  it('starts from defaults when storage is empty', () => {
    const store = new LayoutStore(createStorage());
    expect(store.snapshot()).toEqual(DEFAULT_LAYOUT);
  });

  it('restores persisted widths and collapse state on construction', () => {
    const storage = createStorage({
      [LAYOUT_STORAGE_KEY]: JSON.stringify({
        sidebarWidth: 300,
        listWidth: 380,
        sidebarCompactPreference: true,
        listCollapsed: false,
      }),
    });

    const store = new LayoutStore(storage);
    expect(store.sidebarWidth).toBe(300);
    expect(store.listWidth).toBe(380);
    expect(store.sidebarCompactPreference).toBe(true);
    expect(store.listCollapsed).toBe(false);
  });

  it('persists a full round-trip across instances', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);

    store.setSidebarWidth(300);
    store.setListWidth(400);
    store.setSidebarCompactPreference(true);
    store.selectNote(42);

    const restored = new LayoutStore(storage);
    expect(restored.snapshot()).toEqual({
      sidebarWidth: 300,
      listWidth: 400,
      aiWidth: 360,
      sidebarCompactPreference: true,
      listCollapsed: false,
      editorCollapsed: false,
      selectedNoteId: 42,
    });
  });

  it('clamps widths at the boundaries and persists the clamped value', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);

    store.setSidebarWidth(SIDEBAR_MIN_WIDTH - 500);
    expect(store.sidebarWidth).toBe(SIDEBAR_MIN_WIDTH);
    store.setSidebarWidth(SIDEBAR_MAX_WIDTH + 500);
    expect(store.sidebarWidth).toBe(SIDEBAR_MAX_WIDTH);

    store.setListWidth(LIST_MIN_WIDTH - 500);
    expect(store.listWidth).toBe(LIST_MIN_WIDTH);
    store.setListWidth(LIST_MAX_WIDTH + 500);
    expect(store.listWidth).toBe(LIST_MAX_WIDTH);

    const persisted = readLayout(storage);
    expect(persisted.sidebarWidth).toBe(SIDEBAR_MAX_WIDTH);
    expect(persisted.listWidth).toBe(LIST_MAX_WIDTH);
  });

  it('toggles collapse while keeping the width value', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    store.setSidebarWidth(260);
    store.setListWidth(320);

    store.toggleSidebar();
    store.toggleList();
    expect(store.sidebarCompactPreference).toBe(true);
    expect(store.listCollapsed).toBe(true);
    expect(store.sidebarWidth).toBe(260);
    expect(store.listWidth).toBe(320);

    const restored = new LayoutStore(storage);
    expect(restored.sidebarCompactPreference).toBe(true);
    expect(restored.listCollapsed).toBe(true);
    expect(restored.sidebarWidth).toBe(260);
    expect(restored.listWidth).toBe(320);
  });

  it('steps widths with nudge and persists each step', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);

    const start = store.sidebarWidth;
    store.nudgeSidebar(1);
    expect(store.sidebarWidth).toBe(start + WIDTH_STEP);
    expect(readLayout(storage).sidebarWidth).toBe(start + WIDTH_STEP);

    store.nudgeSidebar(-1);
    expect(store.sidebarWidth).toBe(start);

    const listStart = store.listWidth;
    store.nudgeList(1);
    expect(store.listWidth).toBe(listStart + WIDTH_STEP);
  });

  it('does not write to storage for transient (persist:false) updates', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    storage.setItem.mockClear();

    store.setSidebarWidth(250, { persist: false });
    expect(store.sidebarWidth).toBe(250);
    expect(storage.setItem).not.toHaveBeenCalled();

    store.setSidebarWidth(250, { persist: true });
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });

  it('reset restores defaults and persists them', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    store.setSidebarWidth(400);
    store.setListWidth(470);
    store.toggleSidebar();
    store.toggleList();
    store.selectNote(42);

    store.reset();
    expect(store.snapshot()).toEqual(DEFAULT_LAYOUT);
    expect(readLayout(storage)).toEqual(DEFAULT_LAYOUT);
  });

  it('never throws with a null storage', () => {
    const store = new LayoutStore(null);
    expect(store.snapshot()).toEqual(DEFAULT_LAYOUT);
    expect(() => {
      store.setSidebarWidth(300);
      store.toggleSidebar();
      store.selectNote(7);
    }).not.toThrow();
  });
});

/* --------------------------------------------------------------------------
 * Legacy field migration + compact-mode persistence across refreshes
 * ---------------------------------------------------------------------- */

describe('compact preference persistence', () => {
  it('migrates a legacy sidebarCollapsed payload and rewrites the new field', () => {
    const storage = createStorage({
      [LAYOUT_STORAGE_KEY]: JSON.stringify({ sidebarWidth: 272, sidebarCollapsed: true }),
    });

    const store = new LayoutStore(storage);

    expect(store.sidebarCompactPreference).toBe(true);
    expect(store.sidebarCompact).toBe(true);
    expect(store.visibleSidebarWidth).toBe(SIDEBAR_COMPACT_WIDTH);
    expect(store.sidebarWidth).toBe(272);

    const rewritten = JSON.parse(storage.data.get(LAYOUT_STORAGE_KEY) ?? '{}');
    expect(rewritten.sidebarCompactPreference).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(rewritten, 'sidebarCollapsed')).toBe(false);
    expect(rewritten.sidebarWidth).toBe(272);
  });

  it('does not rewrite storage when the new field is already present', () => {
    const storage = createStorage({
      [LAYOUT_STORAGE_KEY]: JSON.stringify({ sidebarCompactPreference: false }),
    });
    const store = new LayoutStore(storage);
    expect(store.sidebarCompactPreference).toBe(false);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('restores the compact rail across a fresh LayoutStore (refresh)', () => {
    const storage = createStorage();
    const first = new LayoutStore(storage);
    expect(first.sidebarCompact).toBe(false);

    first.toggleSidebar();
    expect(first.sidebarCompact).toBe(true);

    const afterRefresh = new LayoutStore(storage);
    expect(afterRefresh.sidebarCompactPreference).toBe(true);
    expect(afterRefresh.sidebarCompact).toBe(true);
    expect(afterRefresh.visibleSidebarWidth).toBe(SIDEBAR_COMPACT_WIDTH);
  });

  it('restores the expanded mode across a fresh LayoutStore after toggling back', () => {
    const storage = createStorage();
    const first = new LayoutStore(storage);
    first.toggleSidebar(); // compact
    first.toggleSidebar(); // expanded

    const afterRefresh = new LayoutStore(storage);
    expect(afterRefresh.sidebarCompact).toBe(false);
    expect(afterRefresh.visibleSidebarWidth).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  it('keeps snapshot, serialize and readLayout consistent for the new field', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    store.setSidebarCompactPreference(true);
    store.selectNote(9);

    const snapshot = store.snapshot();
    expect(parseLayout(serializeLayout(snapshot))).toEqual(snapshot);
    expect(readLayout(storage)).toEqual(snapshot);
    expect(JSON.parse(serializeLayout(snapshot))).toHaveProperty('sidebarCompactPreference', true);
  });
});

describe('responsive compact adaptation', () => {
  it('automatically compacts narrow windows without persisting over the preference', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    store.setSidebarWidth(264);
    storage.setItem.mockClear();
    store.setViewportWidth(SIDEBAR_COMPACT_BREAKPOINT - 1);
    expect(store.sidebarCompact).toBe(true);
    expect(store.sidebarCompactPreference).toBe(false);
    expect(store.visibleSidebarWidth).toBe(SIDEBAR_COMPACT_WIDTH);
    store.setListWidth(320);
    expect(readLayout(storage).sidebarCompactPreference).toBe(false);
    store.setViewportWidth(SIDEBAR_COMPACT_BREAKPOINT);
    expect(store.visibleSidebarWidth).toBe(264);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });

  it('keeps an explicit compact preference after growing the window', () => {
    const store = new LayoutStore(createStorage());
    store.setSidebarCompactPreference(true);
    store.setViewportWidth(640);
    store.setViewportWidth(1280);
    expect(store.sidebarCompact).toBe(true);
  });

  it('respects an explicit expansion across a refresh even in a narrow window', () => {
    const storage = createStorage();
    const before = new LayoutStore(storage);
    before.setSidebarWidth(300);
    before.setSidebarCompactPreference(true); // explicit icon mode
    before.toggleSidebar(); // explicit expand
    expect(before.sidebarCompact).toBe(false);

    // Simulate a page refresh: rebuild the store from the same storage.
    const afterRefresh = new LayoutStore(storage);
    afterRefresh.setViewportWidth(SIDEBAR_COMPACT_BREAKPOINT - 1); // narrow
    expect(afterRefresh.sidebarCompactPreference).toBe(false);
    expect(afterRefresh.sidebarCompact).toBe(false); // never auto-collapsed
    expect(afterRefresh.visibleSidebarWidth).toBe(300); // saved width restored
  });

  it('keeps the user’s explicit expansion when a narrow window returns', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    store.setViewportWidth(640); // narrow → auto compact (no explicit choice yet)
    expect(store.sidebarCompact).toBe(true);
    store.toggleSidebar(); // explicit expand
    expect(store.sidebarCompact).toBe(false);
    expect(readLayout(storage).sidebarCompactPreference).toBe(false);
    store.setViewportWidth(650); // still narrow
    expect(store.sidebarCompact).toBe(false);
    store.setViewportWidth(1280); // wide
    store.setViewportWidth(640); // narrow again
    // The explicit expansion is honoured even though the window narrowed again.
    expect(store.sidebarCompact).toBe(false);
  });
});

/* --------------------------------------------------------------------------
 * Note selection persistence
 * ---------------------------------------------------------------------- */

describe('note selection', () => {
  it('defaults to no selection and persists a chosen note', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    expect(store.selectedNoteId).toBeNull();

    store.selectNote(42);
    expect(store.selectedNoteId).toBe(42);

    const restored = new LayoutStore(storage);
    expect(restored.selectedNoteId).toBe(42);
  });

  it('does not persist transient selection updates', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    storage.setItem.mockClear();

    store.selectNote(7, { persist: false });
    expect(store.selectedNoteId).toBe(7);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('migrates a numeric-string id from older payloads', () => {
    const storage = createStorage({
      [LAYOUT_STORAGE_KEY]: JSON.stringify({ selectedNoteId: '42' }),
    });
    expect(new LayoutStore(storage).selectedNoteId).toBe(42);
  });

  it('drops a non-numeric id so startup never restores garbage', () => {
    const storage = createStorage({
      [LAYOUT_STORAGE_KEY]: JSON.stringify({ selectedNoteId: 'm0' }),
    });
    expect(new LayoutStore(storage).selectedNoteId).toBeNull();
  });
});

/* --------------------------------------------------------------------------
 * Editor pane (third column) collapse
 * ---------------------------------------------------------------------- */

describe('editor pane collapse', () => {
  it('defaults to expanded and toggles its collapse state', () => {
    const store = new LayoutStore(createStorage());
    expect(store.editorCollapsed).toBe(false);
    expect(DEFAULT_LAYOUT.editorCollapsed).toBe(false);

    store.toggleEditor();
    expect(store.editorCollapsed).toBe(true);

    store.setEditorCollapsed(false);
    expect(store.editorCollapsed).toBe(false);
  });

  it('restores a persisted editor collapse on construction', () => {
    const storage = createStorage({
      [LAYOUT_STORAGE_KEY]: JSON.stringify({ editorCollapsed: true }),
    });
    expect(new LayoutStore(storage).editorCollapsed).toBe(true);
  });

  it('round-trips editorCollapsed through serialization', () => {
    const state = layout({ editorCollapsed: true });
    const parsed = JSON.parse(serializeLayout(state));
    expect(parsed.editorCollapsed).toBe(true);
    expect(parseLayout(serializeLayout(state)).editorCollapsed).toBe(true);
  });

  it('round-trips editorCollapsed through persistence across instances', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);

    store.setEditorCollapsed(true);
    expect(readLayout(storage).editorCollapsed).toBe(true);

    const restored = new LayoutStore(storage);
    expect(restored.editorCollapsed).toBe(true);
  });

  it('coexists with the sidebar and list being collapsed', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    store.setSidebarWidth(260);
    store.setListWidth(320);

    store.toggleSidebar();
    store.toggleList();
    store.toggleEditor();

    expect(store.sidebarCompactPreference).toBe(true);
    expect(store.listCollapsed).toBe(true);
    expect(store.editorCollapsed).toBe(true);
    // Collapsing keeps each column's remembered width.
    expect(store.sidebarWidth).toBe(260);
    expect(store.listWidth).toBe(320);

    const restored = new LayoutStore(storage);
    expect(restored.snapshot()).toEqual({
      sidebarWidth: 260,
      listWidth: 320,
      aiWidth: 360,
      sidebarCompactPreference: true,
      listCollapsed: true,
      editorCollapsed: true,
      selectedNoteId: null,
    });

    // Expanding only the editor leaves the other two columns collapsed.
    restored.toggleEditor();
    expect(restored.editorCollapsed).toBe(false);
    expect(restored.sidebarCompactPreference).toBe(true);
    expect(restored.listCollapsed).toBe(true);
  });

  it('does not persist transient editor updates', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    storage.setItem.mockClear();

    store.setEditorCollapsed(true, { persist: false });
    expect(store.editorCollapsed).toBe(true);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('reset also expands the editor', () => {
    const store = new LayoutStore(createStorage());
    store.setEditorCollapsed(true);
    store.reset();
    expect(store.editorCollapsed).toBe(false);
  });
});

/* --------------------------------------------------------------------------
 * AppShell markup contract.
 *
 * This Vitest setup compiles Svelte components for the client while `svelte`
 * resolves to the server runtime, so neither `mount` nor `render` can run the
 * shell here. Instead we assert the structural contract of AppShell.tsx
 * directly from source, the same file-reading approach theme.test.ts uses.
 * ---------------------------------------------------------------------- */

function readShellSource(file = 'AppShell.tsx'): string {
  const relativePath = `src/lib/features/shell/${file}`;
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate AppShell.tsx for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

function readShellCss(file = 'AppShell.css'): string {
  const source = readShellSource(file);
  return source.replace(/@import\s+['"]([^'"]+)['"]\s*;?/g, (_match, target: string) =>
    readShellCss(posix.join(posix.dirname(file), target)),
  );
}

const SHELL_SOURCE_FILES = [
  'AppShell.tsx',
  'workspaceModel.ts',
  'WorkspaceEditorPane.tsx',
  'ShellTopBar.tsx',
  'ShellOverlays.tsx',
] as const;

const APP_SHELL_SOURCE =
  SHELL_SOURCE_FILES.map((file) => readShellSource(file)).join('\n') + readShellCss();
const NAV_SOURCE = readShellSource('WorkspaceNav.tsx');

/** Return the declaration block body of the first rule whose selector matches. */
function cssRuleBody(source: string, selector: RegExp): string {
  const match = source.match(new RegExp(`${selector.source}[^{]*\\{([^}]*)\\}`));
  if (!match) {
    throw new Error(`Could not find CSS rule matching ${selector}`);
  }
  return match[1];
}

describe('AppShell functional rail and three-pane workspace', () => {
  it('replaces the old sidebar/list toggles with a five-tab functional rail', () => {
    expect(NAV_SOURCE).toContain("id: 'home', label: '首页'");
    expect(NAV_SOURCE).toContain("id: 'browse', label: '浏览'");
    expect(NAV_SOURCE).toContain("id: 'search', label: '搜索'");
    expect(NAV_SOURCE).toContain("id: 'trash', label: '回收站'");
    expect(NAV_SOURCE).toContain("id: 'settings', label: '设置'");
    expect(NAV_SOURCE).not.toContain('全部笔记');
    const nav = APP_SHELL_SOURCE.split('<WorkspaceNav')[1].split('/>')[0];
    expect(nav).toContain('tab={activeTab}');
    expect(nav).toContain('onselect={switchTab}');
    expect(nav).toContain('onquicknew={() => void quickNew()}');
    expect(nav).toContain('expanded={railExpanded}');
    expect(nav).toContain('ontoggle={handleRailToggle}');
    expect(nav).toContain('railwidth={railWidth}');
    expect(nav).toContain('dragging={railDragging}');
    expect(nav).toContain('accountsignedin={railAccount.signedIn}');
    expect(nav).toContain('accountname={railAccount.email}');
    expect(nav).toContain('onlogout={() => void handleRailLogout()}');
    expect(nav).toContain('onopenaccount={handleRailOpenAccount}');
    expect(APP_SHELL_SOURCE).toContain('data-tab={activeTab}');
    // Old sidebar toggle/menu button and narrow drawer controls are gone.
    expect(APP_SHELL_SOURCE).not.toContain('<MenuButton');
    expect(APP_SHELL_SOURCE).not.toContain('<div className="mobile-nav">');
    expect(APP_SHELL_SOURCE).not.toContain('toggleMobilePane');
    expect(APP_SHELL_SOURCE).not.toContain('railCompact');
    const rail = cssRuleBody(APP_SHELL_SOURCE, /\.workspace-rail\s/);
    expect(rail).toMatch(/width:\s*88px/);
  });

  it('keeps every full-page tab mounted and hides inactive panels instead of unmounting', () => {
    expect(APP_SHELL_SOURCE).toContain('<div className="workspace-stage">');
    expect(APP_SHELL_SOURCE).toContain('className="workspace-tab-panel" hidden={activeTab !== \'home\'}');
    expect(APP_SHELL_SOURCE).toContain('className="workspace-tab-panel" hidden={activeTab !== \'browse\'}');
    expect(APP_SHELL_SOURCE).toContain('className="workspace-tab-panel" hidden={activeTab !== \'search\'}');
    expect(APP_SHELL_SOURCE).toContain('className="workspace-tab-panel" hidden={activeTab !== \'trash\'}');
    expect(APP_SHELL_SOURCE).toContain('className="workspace-tab-panel" hidden={activeTab !== \'settings\'}');
    expect(APP_SHELL_SOURCE).not.toContain('className="split-main"');
    expect(APP_SHELL_SOURCE).not.toContain('className="workspace-middle"');
    expect(APP_SHELL_SOURCE).toContain('.workspace-main [hidden] { display: none !important; }');
  });

  it('switches tabs without flushing, disposing or reopening the editor session', () => {
    const fn = APP_SHELL_SOURCE.split('function switchTab(next: WorkspaceTab)')[1].split(
      'let settingsSection',
    )[0];
    expect(fn).toContain('if (next === activeTab) return;');
    expect(fn).toContain('setActiveTab(next);');
    expect(fn).toContain('publish();');
    expect(fn).not.toContain('settleEditor');
    expect(fn).not.toContain('prepareToLeaveNote');
    expect(fn).not.toContain('controller.flush');
    expect(fn).not.toContain('editorKey');
  });

  it('remembers which optional tabs have been visited so they stay mounted afterwards', () => {
    expect(APP_SHELL_SOURCE).toContain(
      'const visitedTabs = { search: false, trash: false, settings: false };',
    );
    expect(APP_SHELL_SOURCE).toContain('visitedTabs[next] = true;');
    expect(APP_SHELL_SOURCE).toContain("visitedTabs.trash && (");
    expect(APP_SHELL_SOURCE).toContain("hidden={activeTab !== 'trash'}");
    expect(APP_SHELL_SOURCE).toContain("hidden={activeTab !== 'settings'}");
  });

  it('routes the browse shortcut through the persistent Browse tab', () => {
    expect(APP_SHELL_SOURCE).toContain("event.code === 'KeyL'");
    expect(APP_SHELL_SOURCE).toContain('toggleNoteBrowser()');
    expect(APP_SHELL_SOURCE).toContain("if (activeTab !== 'browse') switchTab('browse');");
  });
});

describe('AppShell full-page home and slide-in editor sheet', () => {
  it('opens on the full-page welcome Home tab with the editor sheet closed', () => {
    expect(APP_SHELL_SOURCE).toContain("let activeTab: WorkspaceTab = 'home';");
    expect(APP_SHELL_SOURCE).toContain('home: false,');
    expect(APP_SHELL_SOURCE).toContain('<WorkspaceHome');
    expect(APP_SHELL_SOURCE).toContain('store={notes}');
    // Home's 新建笔记 reuses the rail's 快速新建 path (reopens a blank 未命名笔记
    // in 默认 instead of piling up empty notes).
    expect(APP_SHELL_SOURCE).toContain('create={() => void quickNew()}');
    expect(APP_SHELL_SOURCE).not.toContain('create={() => newNote(null)}');
    expect(APP_SHELL_SOURCE).toContain('open={(id) => void openNoteById(id)}');
    expect(APP_SHELL_SOURCE).toContain("switchNote={() => void palette?.open('notes')}");
    expect(APP_SHELL_SOURCE).toContain("commands={() => void palette?.open('commands')}");
    // Startup no longer auto-opens the last note: Home is a full-page welcome.
    expect(APP_SHELL_SOURCE).not.toContain('restoreLastNote');
    expect(APP_SHELL_SOURCE).toContain('Startup always lands on the full-page welcome Home tab');
    expect(APP_SHELL_SOURCE).toContain("className={'editor-sheet' + (editorVisible ? ' open' : '')}");
    expect(APP_SHELL_SOURCE).toContain('aria-hidden={!editorVisible}');
  });

  it('opens and closes the shared editor sheet from the right', () => {
    expect(APP_SHELL_SOURCE).toContain('const editorOpenTabs');
    expect(APP_SHELL_SOURCE).toContain('function markEditorOpen(): void');
    expect(APP_SHELL_SOURCE).toContain('function markEditorClosed(): void');
    const openFn = APP_SHELL_SOURCE.split('async function openNoteById')[1].split('async function openNoteFromPalette')[0];
    expect(openFn).toContain('markEditorOpen();');
    const closeFn = APP_SHELL_SOURCE.split('async function closeEditor')[1].split('async function openNoteById')[0];
    expect(closeFn).toContain('if (!(await settleEditor())) return;');
    expect(closeFn).toContain('markEditorClosed();');
    expect(closeFn).toContain('publish();');
    expect(APP_SHELL_SOURCE).toContain('className="editor-action editor-close"');
    expect(APP_SHELL_SOURCE).toContain('aria-label="关闭编辑器"');
    expect(APP_SHELL_SOURCE).toContain("'workspace-split' +");
    expect(APP_SHELL_SOURCE).toContain("(editorVisible ? ' editor-open' : '')");
    expect(APP_SHELL_SOURCE).not.toContain('editor-scrim');
  });

  it('gives Browse and Search full-page shells while the editor splits in from the right', () => {
    expect(APP_SHELL_SOURCE).toContain('className="browse-page" aria-label="资源浏览器"');
    expect(APP_SHELL_SOURCE).toContain('className="search-page" aria-label="全文搜索"');
    expect(APP_SHELL_SOURCE).toContain('.browse-page .explorer');
    expect(APP_SHELL_SOURCE).toContain('.workspace-content {');
    expect(APP_SHELL_SOURCE).toContain('width var(--duration-slow) var(--ease-standard),');
    expect(APP_SHELL_SOURCE).toContain('opacity var(--duration-slow) var(--ease-standard);');
    expect(APP_SHELL_SOURCE).toContain('style={editorVisible ? { width: middleHidden ? 0 : contentWidth } : undefined}');
    expect(APP_SHELL_SOURCE).toContain('.editor-sheet {');
    expect(APP_SHELL_SOURCE).not.toContain('editor-scrim');
    expect(APP_SHELL_SOURCE).not.toContain('translateX(calc(100% + 24px))');
  });

  it('adds the same draggable width splitter between content and editor when open', () => {
    expect(APP_SHELL_SOURCE).toContain('className="workspace-content"');
    expect(APP_SHELL_SOURCE).toContain('{editorVisible && !middleHidden && (');
    expect(APP_SHELL_SOURCE).toContain('<Splitter');
    expect(APP_SHELL_SOURCE).toContain('label="调整内容栏宽度"');
    expect(APP_SHELL_SOURCE).toContain('min={LIST_MIN_WIDTH}');
    expect(APP_SHELL_SOURCE).toContain('max={contentMaxWidth}');
    expect(APP_SHELL_SOURCE).toContain('resize={handleContentResize}');
    expect(APP_SHELL_SOURCE).toContain('layout.setListWidth(width, { persist: commit })');
    expect(APP_SHELL_SOURCE).toContain("(dragging ? ' dragging' : '')");
    expect(APP_SHELL_SOURCE).toContain('.workspace-split.dragging .workspace-content { transition: none; }');
    expect(APP_SHELL_SOURCE).toContain('.workspace-split .splitter,');
    expect(APP_SHELL_SOURCE).toContain('.workspace-main > .splitter {');
    expect(APP_SHELL_SOURCE).toContain('cursor: col-resize;');
    // The 6px divider keeps an invisible ~24px grab zone (9px each side) for
    // both the rail | stage and content | editor boundaries.
    const splitterRule = cssRuleBody(APP_SHELL_SOURCE, /\.workspace-split \.splitter/);
    expect(splitterRule).toContain('position: relative');
    expect(splitterRule).toContain('flex: 0 0 6px');
    const hitZone = APP_SHELL_SOURCE.match(/\.workspace-split \.splitter::after[^{]*\{([^}]*)\}/)?.[1] ?? '';
    expect(hitZone).toContain('position: absolute');
    expect(hitZone).toContain('inset: 0 -9px');
    expect(hitZone).toContain('cursor: col-resize');
    // The content pane keeps at least ~360px for the editor.
    expect(APP_SHELL_SOURCE).toContain('workspaceStageWidth - 6 - 360');
  });

  it('resizes the expanded functional rail from its right edge with the shared splitter', () => {
    expect(RAIL_MIN_WIDTH).toBe(160);
    expect(APP_SHELL_SOURCE).toContain(
      "import { readRailExpanded, writeRailExpanded } from './railMode';",
    );
    expect(APP_SHELL_SOURCE).toContain(
      'const [railExpanded, setRailExpanded] = useState<boolean>(() => readRailExpanded());',
    );
    expect(APP_SHELL_SOURCE).toContain('function handleRailToggle(): void {');
    expect(APP_SHELL_SOURCE).toContain('writeRailExpanded(next);');
    // Rail resize handlers live at the stable createWorkspace scope, like the
    // content handlers, so Splitter's cleanup effect does not cancel dragging
    // on every layout-driven re-render.
    expect(APP_SHELL_SOURCE).toContain('let railDragging = false;');
    expect(APP_SHELL_SOURCE).toContain(
      'function handleRailResize(width: number, commit: boolean): void {',
    );
    expect(APP_SHELL_SOURCE).toContain('layout.setSidebarWidth(width, { persist: commit });');
    expect(APP_SHELL_SOURCE).toContain('function handleRailDragChange(next: boolean): void {');
    expect(APP_SHELL_SOURCE).toContain('railDragging = next;');
    expect(APP_SHELL_SOURCE).toContain('Math.min(SIDEBAR_MAX_WIDTH, viewportWidth - 6 - 360)');
    expect(APP_SHELL_SOURCE).toContain('viewportWidth - railWidth - (railExpanded ? 6 : 0)');
    expect(APP_SHELL_SOURCE).toContain('{railExpanded && (');
    expect(APP_SHELL_SOURCE).toContain('label="调整功能栏宽度"');
    expect(APP_SHELL_SOURCE).toContain('min={RAIL_MIN_WIDTH}');
    expect(APP_SHELL_SOURCE).toContain('max={railMaxWidth}');
    expect(APP_SHELL_SOURCE).toContain('resize={handleRailResize}');
    expect(APP_SHELL_SOURCE).toContain('onDragChange={handleRailDragChange}');
    expect(APP_SHELL_SOURCE).toContain('.workspace-rail.dragging { transition: none; }');
    expect(APP_SHELL_SOURCE).toContain('.workspace-main > .splitter');
    expect(NAV_SOURCE).toContain("(dragging ? ' dragging' : '')");
  });

  it('hides the middle column smoothly with the top-bar toggle while keeping the editor toolbar', () => {
    expect(APP_SHELL_SOURCE).toContain(
      'const middleHidden = navigation.focused && editorVisible && !!currentDoc;',
    );
    expect(APP_SHELL_SOURCE).toContain("title={navigation.focused ? '显示中间栏 (Esc)' : '隐藏中间栏'}");
    expect(APP_SHELL_SOURCE).toContain('aria-label="隐藏中间栏"');
    expect(APP_SHELL_SOURCE).toContain("(middleHidden ? ' middle-hidden' : '')");
    expect(APP_SHELL_SOURCE).toContain('inert={middleHidden}');
    expect(APP_SHELL_SOURCE).toContain('aria-hidden={middleHidden}');
    expect(APP_SHELL_SOURCE).toContain(
      '.workspace-split.middle-hidden .workspace-content { opacity: 0; pointer-events: none; }',
    );
    // The old focus-writing mode and its toolbar-hiding rules are gone.
    expect(APP_SHELL_SOURCE).not.toContain('.app-shell.writing');
    expect(APP_SHELL_SOURCE).not.toContain('.panes.writing');
    expect(APP_SHELL_SOURCE).not.toContain('专注写作');
    // Esc brings the middle column back; closing the editor leaves the mode.
    expect(APP_SHELL_SOURCE.split("event.key === 'Escape' &&")[1].split('return;')[0]).toContain(
      'navigation.focused = false;',
    );
    const closeFn = APP_SHELL_SOURCE.split('async function closeEditor')[1].split('async function openNoteById')[0];
    expect(closeFn).toContain('navigation.focused = false;');
  });

  it('keeps per-tab editor-open state when switching tabs and back', () => {
    expect(APP_SHELL_SOURCE).toContain(
      'const editorOpenTabs: Record<\'home\' | \'browse\' | \'search\', boolean> = {',
    );
    expect(APP_SHELL_SOURCE).toContain('function editorOpenFor(tab: WorkspaceTab): boolean');
    expect(APP_SHELL_SOURCE).toContain('const editorVisible = editorTab && editorOpenFor(activeTab);');
    const switchFn = APP_SHELL_SOURCE.split('function switchTab(next: WorkspaceTab)')[1].split('let settingsSection')[0];
    expect(switchFn).not.toContain('markEditorClosed');
    expect(switchFn).not.toContain('editorOpenTabs[next] = false');
  });

  it('hands a Home-opened note into Browse: keep the editor open and reveal it in the explorer', () => {
    expect(homeToBrowseHandoff('home', 'browse', true, 7, 7)).toBe(7);
    // Active note wins; the last shown id is the fallback during loading.
    expect(homeToBrowseHandoff('home', 'browse', true, 9, 7)).toBe(9);
    expect(homeToBrowseHandoff('home', 'browse', true, null, 7)).toBe(7);
    // Closed Home editor, no note, or any other transition: no handoff.
    expect(homeToBrowseHandoff('home', 'browse', false, 7, 7)).toBeNull();
    expect(homeToBrowseHandoff('home', 'browse', true, null, null)).toBeNull();
    expect(homeToBrowseHandoff('browse', 'home', true, 7, 7)).toBeNull();
    expect(homeToBrowseHandoff('home', 'search', true, 7, 7)).toBeNull();
    expect(homeToBrowseHandoff('browse', 'browse', true, 7, 7)).toBeNull();
    expect(homeToBrowseHandoff('search', 'browse', true, 7, 7)).toBeNull();

    const switchFn = APP_SHELL_SOURCE.split('function switchTab(next: WorkspaceTab)')[1].split('let settingsSection')[0];
    expect(switchFn).toContain('homeToBrowseHandoff(');
    expect(switchFn).toContain('activeTab,');
    expect(switchFn).toContain('editorOpenTabs.home,');
    expect(switchFn).toContain('notes.activeNote?.node.id ?? null,');
    expect(switchFn).toContain('showedNoteId,');
    expect(switchFn).toContain('editorOpenTabs.browse = true;');
    expect(switchFn).toContain('notes.reveal(browseHandoffNoteId);');
    // Handing off never flushes or closes the shared editor session.
    expect(switchFn).not.toContain('markEditorClosed');
    expect(switchFn).not.toContain('settleEditor');
    expect(switchFn).not.toContain('controller.flush');
    expect(switchFn).not.toContain('editorOpenTabs[next] = false');
    // The handoff runs before publish() so the first render already has both
    // the open Browse editor and the explorer reveal request.
    expect(switchFn.indexOf('notes.reveal(browseHandoffNoteId);')).toBeLessThan(
      switchFn.indexOf('publish();'),
    );
  });

  it('animates the right-hand content in the direction of the left rail tabs', () => {
    expect(tabSwitchDirection('home', 'browse')).toBe('forward');
    expect(tabSwitchDirection('browse', 'search')).toBe('forward');
    expect(tabSwitchDirection('browse', 'home')).toBe('backward');
    expect(tabSwitchDirection('settings', 'home')).toBe('backward');
    expect(tabSwitchDirection('home', 'home')).toBeNull();

    expect(APP_SHELL_SOURCE).toContain('let tabMotion:');
    expect(APP_SHELL_SOURCE).toContain('function setActiveTab(next: WorkspaceTab): void');
    expect(APP_SHELL_SOURCE).toContain('data-tab-motion={tabMotion ?? undefined}');
    expect(APP_SHELL_SOURCE).toContain('setActiveTab(next);');
    expect(APP_SHELL_SOURCE).toContain(
      '.workspace-content[data-tab-motion=\'forward\'] > .workspace-tab-panel:not([hidden])',
    );
    expect(APP_SHELL_SOURCE).toContain(
      '.workspace-content[data-tab-motion=\'backward\'] > .workspace-tab-panel:not([hidden])',
    );
    expect(APP_SHELL_SOURCE).toContain('@keyframes workspace-tab-in-forward');
    expect(APP_SHELL_SOURCE).toContain('@keyframes workspace-tab-in-backward');
    expect(APP_SHELL_SOURCE).toContain('translate: 12px 0;');
    expect(APP_SHELL_SOURCE).toContain('translate: -12px 0;');
    expect(APP_SHELL_SOURCE).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('collapses the editor on every tab once the open note disappears (deleted or in trash)', () => {
    const syncFn = APP_SHELL_SOURCE.split('function syncNote()')[1].split('let seenRevision')[0];
    expect(syncFn).toContain('if (activeNote === null && showedNoteId !== null)');
    expect(syncFn).toContain('navigation.focused = false;');
    expect(syncFn).toContain('editorOpenTabs.home = false;');
    expect(syncFn).toContain('editorOpenTabs.browse = false;');
    expect(syncFn).toContain('editorOpenTabs.search = false;');
    expect(syncFn).toContain('currentDoc = null;');
    expect(syncFn).toContain('showedNoteId = null;');
    expect(syncFn).toContain('layout.selectNote(null);');
    expect(syncFn).toContain('publish();');
  });
});

describe('Quick new tab, default folder and editor folder picker', () => {
  it('adds a quick-new rail tab that creates a blank note in 默认 and focuses the editor', () => {
    expect(NAV_SOURCE).toContain('data-action="quick-new"');
    expect(NAV_SOURCE).toContain('<span>快速新建</span>');
    expect(NAV_SOURCE).toContain('onClick={onquicknew}');
    expect(APP_SHELL_SOURCE).toContain('onquicknew={() => void quickNew()}');
    // Home's 新建笔记 uses the same reuse-first path as the rail action.
    expect(APP_SHELL_SOURCE).toContain('<WorkspaceHome');
    expect(APP_SHELL_SOURCE).toContain('create={() => void quickNew()}');
    const quick = APP_SHELL_SOURCE.split('async function quickNew()')[1].split(
      'async function moveActiveNoteToFolder',
    )[0];
    // Repeated clicks reopen the newest blank quick note instead of piling up empties…
    expect(quick).toContain('findReusableQuickNote(notes.tree, (id) => notes.readNote(id))');
    expect(quick).toContain('notes.reveal(reusable.node.id);');
    expect(quick).toContain('await openNoteById(reusable.node.id, { skipScrollRestore: true });');
    expect(quick).toContain('focusEditorBodyWhenReady(reusable.node.id);');
    // …and only create when every quick note already has content.
    expect(quick).toContain('findDefaultFolder(notes.tree)?.id ?? null');
    expect(quick).toContain('notes.createNote(folderId, QUICK_NOTE_TITLE');
    expect(quick).toContain('openNoteById(note.node.id, { skipScrollRestore: true })');
    expect(quick).toContain('focusEditorBodyWhenReady(note.node.id)');
    expect(quick).toContain('if (!(await settleEditor())) return;');
    expect(quick).toContain('if (!notes.dbPath || creating) return;');
    // Ordinary new-note entry points keep creating fresh notes (no reuse).
    const creator = APP_SHELL_SOURCE.split('async function createNoteQuickly(')[1].split(
      'function newNote(',
    )[0];
    expect(creator).toContain('findDefaultFolder(notes.tree)?.id ?? null');
    expect(creator).toContain("notes.createNote(folderId, '未命名笔记'");
    expect(creator).not.toContain('findReusableQuickNote');
    expect(creator).toContain('openNoteById(note.node.id, { skipScrollRestore: true })');
    expect(creator).toContain('focusEditorBodyWhenReady(note.node.id)');
    expect(creator).toContain('if (!(await settleEditor())) return;');
    expect(creator).toContain('if (!notes.dbPath || creating) return;');
    expect(APP_SHELL_SOURCE).toContain(
      "const target = document.querySelector<HTMLElement>('.editor-sheet .editor-body .ProseMirror');",
    );
    expect(APP_SHELL_SOURCE).toContain('target.focus();');
  });

  it('routes root-level new-note requests to the default folder without any dialog', () => {
    expect(APP_SHELL_SOURCE).toContain(
      "import { findDefaultFolder } from '../explorer/folders'",
    );
    // Every "new note" entry point creates immediately (未命名笔记) and opens
    // the editor — no title dialog, no pendingCreate state.
    const newNoteFn = APP_SHELL_SOURCE.split('function newNote(')[1].split(
      'async function quickNew()',
    )[0];
    expect(newNoteFn).toContain("createNoteQuickly(parent, '新建笔记失败')");
    expect(APP_SHELL_SOURCE).not.toContain('pendingCreate');
    expect(APP_SHELL_SOURCE).not.toContain('createSelectedNote');
    expect(APP_SHELL_SOURCE).not.toContain('CreateNote');
    expect(APP_SHELL_SOURCE).not.toContain('create-note');
    expect(APP_SHELL_SOURCE).not.toContain("folder?.title || '根目录'");
    const defaultParent = APP_SHELL_SOURCE.split('function defaultNewNoteParent()')[1].split(
      'function createNoteQuickly(',
    )[0];
    expect(defaultParent).toContain('findDefaultFolder(notes.tree)?.id ?? null');
    // A null target (e.g. tree-mode blank space) falls back to 默认, never to
    // the previously selected row.
    const creator = APP_SHELL_SOURCE.split('async function createNoteQuickly(')[1].split(
      'function newNote(',
    )[0];
    expect(creator).toContain('target ?? findDefaultFolder(notes.tree)?.id ?? null');
  });

  it('renders a folder picker under the editor title that moves the note directly', () => {
    expect(APP_SHELL_SOURCE).toContain('<EditorFolderPicker');
    expect(APP_SHELL_SOURCE).toContain('tree={notes.tree}');
    expect(APP_SHELL_SOURCE).toContain('currentFolderId={activeNote.node.parent_id ?? null}');
    expect(APP_SHELL_SOURCE).toContain('onMove={onMoveToFolder}');
    expect(APP_SHELL_SOURCE).toContain('onMoveToFolder={moveActiveNoteToFolder}');
    expect(APP_SHELL_SOURCE).toContain('const ok = await notes.moveNode(note.node.id, folderId)');
    // Folder pill and date/time triggers share the single `.editor-meta-row` line.
    expect(APP_SHELL_SOURCE).toContain('className="editor-meta-row"');
  });
});

describe('AppShell left navigation', () => {
  it('keeps only functional tabs in the rail and the explorer inside Browse', () => {
    expect(APP_SHELL_SOURCE).toContain('<ExplorerTree');
    expect(APP_SHELL_SOURCE).toContain('onselectnote={explorerOnSelectNote}');
    expect(APP_SHELL_SOURCE).toContain('void openNoteById(id);');
    expect(NAV_SOURCE).toContain("label: '首页'");
    expect(NAV_SOURCE).toContain("label: '浏览'");
    expect(NAV_SOURCE).toContain("label: '搜索'");
    expect(NAV_SOURCE).toContain("label: '回收站'");
    expect(NAV_SOURCE).toContain("label: '设置'");
    // The graph view is temporarily not shipped in the app shell.
    expect(NAV_SOURCE).not.toContain('关系图');
    // No secondary hard-coded nav set creeps back in.
    expect(APP_SHELL_SOURCE).not.toContain("label: '收件箱'");
    expect(APP_SHELL_SOURCE).not.toContain("label: '项目'");
    expect(APP_SHELL_SOURCE).not.toContain("label: '归档'");
  });

  it('does not duplicate the navigation tabs inside the stage content panes', () => {
    expect(NAV_SOURCE.match(/className=\{?'rail-tab'/g)?.length ?? 0).toBeGreaterThan(0);
    const stage = APP_SHELL_SOURCE.split('className="workspace-stage"')[1].split('editor-sheet')[0];
    expect(stage).not.toContain('<WorkspaceNav');
    expect(stage).not.toContain('rail-tab');
  });
});

describe('AppShell note interactions (N43 wiring)', () => {
  it('renders the shared NotesStore through the persistent middle panes', () => {
    expect(APP_SHELL_SOURCE).toContain('<ExplorerTree');
    expect(APP_SHELL_SOURCE).toContain('store={notes}');
    expect(APP_SHELL_SOURCE).toContain('<WorkspaceHome');
    expect(APP_SHELL_SOURCE).toContain('const notes = new NotesStore()');
    expect(APP_SHELL_SOURCE).not.toContain('const notes: NoteSummary[]');
    // The old standalone note-list pane is no longer mounted by the shell.
    expect(APP_SHELL_SOURCE).not.toContain('<NoteList');
  });

  it('opens a row through the store and keeps selection in the store', () => {
    expect(APP_SHELL_SOURCE).toContain('async function openNoteById(');
    expect(APP_SHELL_SOURCE).toContain('options: { skipScrollRestore?: boolean } = {}');
    expect(APP_SHELL_SOURCE).toContain('notes.selectNote(noteId)');
    expect(APP_SHELL_SOURCE).toContain('notes.selectNode(noteId)');
    expect(APP_SHELL_SOURCE).toContain('const note = await notes.openNote(noteId)');
  });

  it('mounts the editor with autosave, save status and conflict actions', () => {
    expect(APP_SHELL_SOURCE).toContain('createAutosave({');
    expect(APP_SHELL_SOURCE).toContain('createTauriAutosaveBackend(path, noteId)');
    // The header chip was removed; conflicts still surface through the banner.
    expect(APP_SHELL_SOURCE).toContain("saveState.status === 'conflict'");
    expect(APP_SHELL_SOURCE).toContain('autosave?.keepLocal()');
    expect(APP_SHELL_SOURCE).toContain('autosave?.discardLocal()');
    expect(APP_SHELL_SOURCE).toContain('CONFLICT_ACTIONS.keepLocal');
    expect(APP_SHELL_SOURCE).toContain('CONFLICT_ACTIONS.discardLocal');
    expect(APP_SHELL_SOURCE).toContain('noteDir={noteDir ?? undefined}');
    expect(APP_SHELL_SOURCE).toContain('openUrl={handleOpenUrl}');
  });

  it('reaches source mode and the side panels only through dynamic entry points', () => {
    expect(APP_SHELL_SOURCE).toContain("await import('../editor/host')");
    expect(APP_SHELL_SOURCE).toContain("await import('../editor/source/lazy')");
    expect(APP_SHELL_SOURCE).toContain("await import('../editor/outline/lazy')");
    expect(APP_SHELL_SOURCE).not.toContain("'../graph/");
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/editor\/source\//);
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/editor\/outline\//);
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/graph\//);
    expect(APP_SHELL_SOURCE).not.toContain("from '../editor/Editor.svelte'");
  });

  it('creates every note with the default editor only', () => {
    expect(APP_SHELL_SOURCE).not.toContain('NoteTypeMenu');
    expect(APP_SHELL_SOURCE).not.toContain('getNoteType');
    expect(APP_SHELL_SOURCE).not.toContain('setNoteType');
    expect(APP_SHELL_SOURCE).not.toContain('handleNoteTypeChange');
    expect(APP_SHELL_SOURCE).toContain("notes.createNote(folderId, '未命名笔记', { activate: false })");
    expect(APP_SHELL_SOURCE).toContain("import { findReusableQuickNote, QUICK_NOTE_TITLE } from '../explorer/quickNew'");
    // Legacy note types never open a different editor; the whiteboard stays an
    // opt-in canvas view from the actions menu.
    expect(APP_SHELL_SOURCE).not.toContain("if (noteType === 'whiteboard')");
    expect(APP_SHELL_SOURCE).not.toContain('MindMapComponent');
    expect(APP_SHELL_SOURCE).not.toContain('WhiteboardComponent');
  });

  it('opens the trash as a persistent tab panel and keeps the graph out of the bundle', () => {
    expect(APP_SHELL_SOURCE).toContain('<TrashPanel');
    expect(APP_SHELL_SOURCE).toContain("visitedTabs.trash && (");
    expect(APP_SHELL_SOURCE).toContain('active={activeTab === \'trash\'}');
    expect(APP_SHELL_SOURCE).not.toContain('GraphViewComponent');
    expect(APP_SHELL_SOURCE).not.toContain("viewMode === 'graph'");
    expect(APP_SHELL_SOURCE).not.toContain('clearGraphCache');
    expect(APP_SHELL_SOURCE).not.toContain("graph.open");
  });
});

describe('AppShell panel alignment tokens', () => {
  it('aligns shell chrome on shared token spacing and navigation row heights', () => {
    expect(APP_SHELL_SOURCE).toContain('--shell-inset: var(--space-4)');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.navigation\s/)).toContain('gap: var(--space-1)');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.navigation \.icon-label\b/)).toContain(
      'min-height: var(--control-height-lg)',
    );
    // No trailing icon margin: nav labels land on the same 54px text rail as
    // the explorer tree titles below (the lower section shares the 10px gutter).
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.navigation \.icon-label__icon\s/)).toMatch(
      /margin-inline:\s*calc\(\(var\(--control-height-md\) - 20px\) \/ 2\) 0;/,
    );
    expect(APP_SHELL_SOURCE).toContain('padding-inline: var(--shell-inset)');
    // Unified hairline borders come from tokens, not literal colors.
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.shell-toolbar\s/)).toContain(
      'border-bottom: var(--border-width) solid var(--color-border)',
    );
    expect(APP_SHELL_SOURCE).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
  });
});

describe('AppShell N43 rework contracts', () => {
  it('opens attachment cards through the Tauri opener plugin, not window.open', () => {
    expect(APP_SHELL_SOURCE).toContain("from './openExternal'");
    const handler = APP_SHELL_SOURCE.split('async function handleOpenUrl')[1].split(
      'function jumpToHeading',
    )[0];
    expect(handler).toContain('await openExternal(url)');
    // Tauri 2 denies new windows by default, so `window.open` must not be the
    // opener anymore (it silently does nothing in the packaged app).
    expect(handler).not.toMatch(/window\.open\s*\(/);
  });

  it('wires attachment reveal-in-folder and export actions through the shell', () => {
    expect(APP_SHELL_SOURCE).toContain('revealExternal');
    expect(APP_SHELL_SOURCE).toContain("from './attachmentExport'");
    expect(APP_SHELL_SOURCE).toContain('await exportAttachmentFile(url, filename)');
    expect(APP_SHELL_SOURCE).toContain('无法在文件夹中显示文件：');
    expect(APP_SHELL_SOURCE).toContain('已导出附件：');
    expect(APP_SHELL_SOURCE).toContain('无法导出附件：');
    expect(APP_SHELL_SOURCE).toContain('revealUrl={handleRevealUrl}');
    expect(APP_SHELL_SOURCE).toContain('exportAttachment={handleExportAttachment}');
    expect(APP_SHELL_SOURCE).toContain('handleRevealUrl={handleRevealUrl}');
    expect(APP_SHELL_SOURCE).toContain('handleExportAttachment={handleExportAttachment}');
  });

  it('recovers attachment sizes from the database before mounting the editor', () => {
    expect(APP_SHELL_SOURCE).toContain("from './attachmentSizes'");
    expect(APP_SHELL_SOURCE).toContain('loadNoteAttachmentSizes(path, noteId)');
    expect(APP_SHELL_SOURCE).toContain('attachmentSizes = sizes');
    expect(APP_SHELL_SOURCE).toContain('attachmentSizes={attachmentSizes}');
  });

  it('refreshes the open editor when synced attachment files arrive', () => {
    const handler = APP_SHELL_SOURCE.split('async function handleVaultChanged')[1].split(
      'void syncPreferencesFromBackend();',
    )[0];
    expect(handler).toContain("if (payload.reason === 'attachments')");
    expect(handler).toContain('loadNoteAttachmentSizes(path, shown)');
    expect(handler).toContain('editorRef?.refreshAttachments?.()');
    const attachmentsBranch = handler.split("if (payload.reason === 'attachments')")[1];
    expect(attachmentsBranch).not.toContain('refreshTree');
    expect(attachmentsBranch).not.toContain('reloadNotes');
    expect(attachmentsBranch).not.toContain('requestRemoteDocUpdate');
    expect(APP_SHELL_SOURCE).toContain(
      "event.payload.reason === 'note-text' || event.payload.reason === 'attachments'",
    );
  });

  it('retries failed browser media after a session token refresh', () => {
    const refresh = APP_SHELL_SOURCE.split('async function refreshWebAttachmentAccess')[1].split(
      'function resolveWebAssetUrl',
    )[0];
    const changedBranch = refresh.split('if (changed) {')[1]?.split('}\n    })()')[0] ?? '';
    expect(changedBranch).toContain('webAttachmentAccess = next;');
    expect(changedBranch).toContain('publish();');
    expect(changedBranch).toContain('editorRef?.refreshAttachments?.()');
    expect(changedBranch.indexOf('publish();')).toBeLessThan(
      changedBranch.indexOf('editorRef?.refreshAttachments?.()'),
    );
    // The resolver reads the latest access info on every call.
    expect(APP_SHELL_SOURCE).toContain('const access = webAttachmentAccess;');
    expect(APP_SHELL_SOURCE).toContain('createAccountAssetResolver(access.baseUrl, access.token)');
  });

  it('remembers the last open note without auto-opening the editor on launch', () => {
    expect(APP_SHELL_SOURCE).toContain('layout.selectNote(noteId)');
    expect(APP_SHELL_SOURCE).toContain('layout.selectNote(null)');
    expect(APP_SHELL_SOURCE).not.toContain('restoreLastNote');
  });

  it('bridges source-mode drafts to autosave before flushing on teardown', () => {
    expect(APP_SHELL_SOURCE).toContain('onDraftChange={handleSourceDraftChange}');
    expect(APP_SHELL_SOURCE).toContain('function handleSourceDraftChange');
    expect(APP_SHELL_SOURCE).toContain('sourceModeRef?.currentMarkdown?.()');
    // A draft that only changes formatting leaves the document equal, so the
    // trigger is text ≠ last saved text, never document equality alone.
    expect(APP_SHELL_SOURCE).toContain('controller.lastSavedContent');
    expect(APP_SHELL_SOURCE).toContain('controller.change()');
    expect(APP_SHELL_SOURCE).toContain('initialContent: noteMarkdown');
    expect(APP_SHELL_SOURCE).toContain('controller.flush().finally(() => controller.dispose())');
    // The unmount/close path saves a dirty source draft while its raw text is
    // still authoritative, then leaves source mode.
    expect(APP_SHELL_SOURCE).toContain('function flushSourceDraftBeforeExit');
    expect(APP_SHELL_SOURCE).toContain('void controller.flush()');
    expect(APP_SHELL_SOURCE).toContain('flushSourceDraftBeforeExit();');
  });

  it('routes every source exit through the awaited flush gate', () => {
    // The component's own toolbar button reaches the host through this prop;
    // the host refuses the exit when the save failed, so the draft stays open.
    expect(APP_SHELL_SOURCE).toContain('onBeforeExit={saveSourceDraftBeforeExit}');
    expect(APP_SHELL_SOURCE).toContain('async function saveSourceDraftBeforeExit()');
    expect(APP_SHELL_SOURCE).toContain('await controller.flush()');
    expect(APP_SHELL_SOURCE).toContain('return false');
    // Host-owned exits save first, then close the session unconditionally —
    // they must never re-enter the component's gated toggle.
    const exitBody = APP_SHELL_SOURCE.split('async function exitSourceModeIfNeeded')[1].split(
      'function flushSourceDraftBeforeExit',
    )[0];
    expect(exitBody).toContain('saveSourceDraftBeforeExit()');
    expect(exitBody).toContain('sourceModeRef?.exitSourceNow?.()');
    expect(exitBody).not.toContain('toggleSource');
    // The synchronous paths (beforeunload/unmount) also use `exitSourceNow`.
    const syncBody = APP_SHELL_SOURCE.split('function flushSourceDraftBeforeExit')[1].split(
      'async function prepareToLeaveNote',
    )[0];
    expect(syncBody).toContain('sourceModeRef?.exitSourceNow?.()');
    expect(syncBody).not.toContain('toggleSource');
    // A refused save must abort note switching / panel navigation.
    expect(APP_SHELL_SOURCE).toContain('if (!(await exitSourceModeIfNeeded())) return false;');
    expect(APP_SHELL_SOURCE).toContain('if (!(await settleEditor())) return;');
  });

  it('surfaces a failed editor/markdown load instead of the empty placeholder', () => {
    expect(APP_SHELL_SOURCE).toContain('className="editor-empty" role="alert"');
    expect(APP_SHELL_SOURCE).toContain('retryOpenNote');
  });

  it('never serializes the placeholder while source mode has no draft (N59)', () => {
    // A huge note opens straight in source mode; until the lazy chunk mounts
    // its editor, `currentMarkdown()` is null. Falling back to `currentDoc`
    // would save the empty placeholder over the whole body.
    expect(APP_SHELL_SOURCE).toContain('return controller?.lastSavedContent ?? noteMarkdown');
    expect(APP_SHELL_SOURCE).toContain('if (hugePlaceholderDoc)');
    expect(APP_SHELL_SOURCE).toContain('function warnSourceDraftMissing()');
    expect(APP_SHELL_SOURCE).toContain('warnSourceDraftMissing();');
    // The fallback is read-only, so there is nothing to save from it either.
    expect(APP_SHELL_SOURCE).toContain('sourceView && <p className="editor-empty">');
    expect(APP_SHELL_SOURCE).toContain('正在打开源码…');
  });

  it('routes the shell toggle through the component session (N59 huge confirm)', () => {
    const body = APP_SHELL_SOURCE.split('async function toggleSourceView')[1].split(
      '/* Reset the editing surface',
    )[0];
    expect(body).toContain('sourceModeRef?.toggleSource?.()');
    expect(body).not.toContain('exitSourceModeIfNeeded');
  });
});

/* --------------------------------------------------------------------------
 * N75 — right detail sidebar (outline / backlinks / tags)
 * ---------------------------------------------------------------------- */

describe('AppShell detail sidebar (N75)', () => {
  it('renders a collapsible token-sized aside with five tabs', () => {
    expect(APP_SHELL_SOURCE).toContain('className="editor-aside"');
    expect(APP_SHELL_SOURCE).toContain('aria-label="详情栏"');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.editor-aside\s/)).toContain('flex: 0 0 var(--detail-width)');
    expect(APP_SHELL_SOURCE).toContain('role="tablist"');
    expect(APP_SHELL_SOURCE).toContain('role="tabpanel"');
    expect(APP_SHELL_SOURCE).toContain('role="tab"');
    expect(APP_SHELL_SOURCE).toContain("const DETAIL_TABS");
    for (const tab of [
      "{ id: 'outline', label: '大纲' }",
      "{ id: 'backlinks', label: '反链' }",
      "{ id: 'tags', label: '标签' }",
      "{ id: 'metadata', label: '属性' }",
      "{ id: 'history', label: '历史' }",
    ]) {
      expect(APP_SHELL_SOURCE).toContain(tab);
    }
    expect(APP_SHELL_SOURCE).toContain('aria-selected={detailTab === tab.id}');
    expect(APP_SHELL_SOURCE).toContain('aria-labelledby={`${detailId}-tab-${detailTab}`}');
  });

  it('wires each tab to its existing feature component', () => {
    expect(APP_SHELL_SOURCE).toContain('<OutlinePanelComponent items={outlineItems}');
    expect(APP_SHELL_SOURCE).toContain('<BacklinksPanelComponent');
    expect(APP_SHELL_SOURCE).toContain('noteId={activeNote.node.id}');
    expect(APP_SHELL_SOURCE).toContain('openWikiLink ? openWikiLink(id, target) : void openNoteById(id)');
    expect(APP_SHELL_SOURCE).toContain('<TagsPanelComponent');
    expect(APP_SHELL_SOURCE).toContain('onfilter={handleTagFilter}');
    expect(APP_SHELL_SOURCE).toContain('<MetadataPanelComponent');
    expect(APP_SHELL_SOURCE).toContain('title={activeNote.node.title}');
    expect(APP_SHELL_SOURCE).toContain('onRenameTitle={onRenameTitle}');
    expect(APP_SHELL_SOURCE).toContain('notes.setCreatedAt(activeNote.node.id, iso)');
    expect(APP_SHELL_SOURCE).toContain('<HistoryPanelComponent');
    expect(APP_SHELL_SOURCE).toContain('noteUid={activeNote.node.uid}');
    expect(APP_SHELL_SOURCE).toContain('onRolledBack={onHistoryRolledBack}');
    // The cross-filter result is surfaced even while another tab is active.
    expect(APP_SHELL_SOURCE).toContain('function handleTagFilter(ids: number[], active = false)');
    expect(APP_SHELL_SOURCE).toContain("aria-label={tagFilterIds.length + ' 条匹配'}");
  });

  it('keeps the outline in sync with the shared document', () => {
    expect(APP_SHELL_SOURCE).toContain(
      'editorHost.outlineOf(currentDoc)',
    );
    expect(APP_SHELL_SOURCE).toContain('onselect={jumpToHeading}');
    expect(APP_SHELL_SOURCE).toContain('editorRef?.scrollToPosition?.(item.pos)');
  });

  it('persists the collapse state with the layout store’s storage pattern', () => {
    expect(APP_SHELL_SOURCE).toContain("const DETAIL_STORAGE_KEY = 'znotes.layout.detail'");
    expect(APP_SHELL_SOURCE).toContain('function readDetailPreference()');
    expect(APP_SHELL_SOURCE).toContain('function writeDetailPreference(collapsed: boolean)');
    expect(APP_SHELL_SOURCE).toContain('JSON.stringify({ collapsed })');
    // The toggle moved into the editor "…" menu; the shell wires its state.
    expect(APP_SHELL_SOURCE).toContain('detailOpen={!detailCollapsed}');
    expect(APP_SHELL_SOURCE).toContain('onToggleDetail={toggleDetail}');
    expect(APP_SHELL_SOURCE).toContain('function setDetailCollapsed(collapsed: boolean)');
  });

  it('starts collapsed unless explicitly opened, with overlay details on narrower windows', () => {
    expect(APP_SHELL_SOURCE).toContain('readDetailPreference()?.collapsed ?? true');
    expect(APP_SHELL_SOURCE).toMatch(/@media \(width < 1500px\)[\s\S]*?\.editor-aside\s*\{\s*position: absolute/);
    expect(APP_SHELL_SOURCE).toContain('aria-label="关闭详情" onClick={toggleDetail}');
  });

  it('supports roving-tabindex keyboard navigation between tabs', () => {
    expect(APP_SHELL_SOURCE).toContain('function handleDetailTabKeydown');
    expect(APP_SHELL_SOURCE).toContain("event.key === 'ArrowRight'");
    expect(APP_SHELL_SOURCE).toContain("event.key === 'ArrowLeft'");
    expect(APP_SHELL_SOURCE).toContain("event.key === 'Home'");
    expect(APP_SHELL_SOURCE).toContain("event.key === 'End'");
    expect(APP_SHELL_SOURCE).toContain('tabIndex={detailTab === tab.id ? 0 : -1}');
  });

  it('loads every new panel on demand, never from the first-paint chunk', () => {
    expect(APP_SHELL_SOURCE).toContain("await import('../links/BacklinksPanel')");
    expect(APP_SHELL_SOURCE).toContain("await import('../tags/TagsPanel')");
    expect(APP_SHELL_SOURCE).toContain("await import('../metadata/MetadataPanel')");
    expect(APP_SHELL_SOURCE).toContain("await import('../history/HistoryPanel')");
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/links\//);
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/tags\//);
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/metadata\//);
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/history\//);
    // The retired mind-map and whiteboard views are not imported at all.
    expect(APP_SHELL_SOURCE).not.toContain("'../mindmap/");
    expect(APP_SHELL_SOURCE).not.toContain("'../whiteboard/");
  });

  it('wires the history tab to a lazy-loaded panel and refreshes after rollback', () => {
    expect(APP_SHELL_SOURCE).toContain('async function ensureHistoryPanel()');
    expect(APP_SHELL_SOURCE).toContain("detailTab === 'history'");
    expect(APP_SHELL_SOURCE).toContain('void ensureHistoryPanel();');
    expect(APP_SHELL_SOURCE).toContain('HistoryPanelComponent={HistoryPanelComponent}');
    expect(APP_SHELL_SOURCE).toContain('onHistoryRolledBack={handleHistoryRolledBack}');
    expect(APP_SHELL_SOURCE).toContain('function handleHistoryRolledBack()');
    expect(APP_SHELL_SOURCE).toContain("handleVaultSyncChanged('rollback')");
    const historySnippet = APP_SHELL_SOURCE.split('<HistoryPanelComponent')[1].split('/>')[0];
    expect(historySnippet).toContain('key={activeNote.node.id}');
    expect(historySnippet).toContain('noteUid={activeNote.node.uid}');
    expect(historySnippet).toContain('onRolledBack={onHistoryRolledBack}');
  });
});

/* --------------------------------------------------------------------------
 * N76 hand-off — the editor's hover preview opens the linked note
 * ---------------------------------------------------------------------- */

describe('AppShell link preview hand-off (N76)', () => {
  it('opens wiki links (with optional heading jump) and backlinks through the shared open-note path', () => {
    expect(APP_SHELL_SOURCE).toContain(
      'openWikiLink={(noteId, target) => void openWikiLinkTarget(noteId, target)}',
    );
    expect(APP_SHELL_SOURCE).toContain('onopenlink={openWikiLink ?? openNoteById}');
    expect(APP_SHELL_SOURCE).toContain('openWikiLink ? openWikiLink(id, target) : void openNoteById(id)');
  });
});

/* --------------------------------------------------------------------------
 * N75 rework — real tag filtering + read-only mind-map guard
 * ---------------------------------------------------------------------- */

describe('AppShell real tag filtering (N75 rework)', () => {
  it('drives the shared store filter instead of only badge counts', () => {
    const body = APP_SHELL_SOURCE.split('function handleTagFilter')[1].split(
      'function handleSaveState',
    )[0];
    expect(body).toContain('notes.setFilterNoteIds(next)');
    // An empty selection (or one covering the whole vault) clears to null.
    expect(body).toContain('coversEverything');
    expect(body).toContain('ids.length === 0 || coversEverything ? null : ids');
    // The tag detail tab still shows the active filter count.
    expect(APP_SHELL_SOURCE).toContain("aria-label={tagFilterIds.length + ' 条匹配'}");
  });

  it('keeps tag state in the shared store rather than a local array copy', () => {
    expect(APP_SHELL_SOURCE).toContain('notes.setFilterNoteIds(next)');
    expect(APP_SHELL_SOURCE).not.toContain('<NoteList store={notes}');
  });
});

describe('AppShell retired views (mind map / whiteboard)', () => {
  it('keeps both display modes out of the shell and the "…" menu', () => {
    expect(APP_SHELL_SOURCE).not.toContain('mindmapOpen');
    expect(APP_SHELL_SOURCE).not.toContain('enterMindMap');
    expect(APP_SHELL_SOURCE).not.toContain('enterWhiteboard');
    expect(APP_SHELL_SOURCE).not.toContain("viewMode === 'whiteboard'");
    expect(APP_SHELL_SOURCE).not.toContain('MindMapComponent');
    expect(APP_SHELL_SOURCE).not.toContain('WhiteboardComponent');
    expect(APP_SHELL_SOURCE).not.toContain('onToggleMindmap');
    expect(APP_SHELL_SOURCE).not.toContain('onOpenWhiteboard');
  });
});

/* --------------------------------------------------------------------------
 * N23 — full-text search entry + panel hand-off
 * ---------------------------------------------------------------------- */

describe('AppShell full-text search entry (N23)', () => {
  it('uses the persistent Search tab and a Ctrl+Shift+F shortcut', () => {
    expect(NAV_SOURCE).toContain("id: 'search', label: '搜索', icon: 'search'");
    expect(APP_SHELL_SOURCE).toContain("event.code === 'KeyF'");
    expect(APP_SHELL_SOURCE).toContain('event.shiftKey');
    expect(APP_SHELL_SOURCE).toContain('async function openSearch()');
    expect(APP_SHELL_SOURCE).toContain("switchTab('search')");
    expect(APP_SHELL_SOURCE).toContain('await ensureSearchPanel()');
  });

  it('loads the panel on demand, never from the first-paint chunk', () => {
    expect(APP_SHELL_SOURCE).toContain("await import('../search/SearchPanel')");
    expect(APP_SHELL_SOURCE).toContain('function ensureSearchPanel');
    expect(APP_SHELL_SOURCE).toContain('<SearchPanelComponent');
    expect(APP_SHELL_SOURCE).toContain('embedded');
    expect(APP_SHELL_SOURCE).toContain("active={activeTab === 'search'}");
    // No static import of any search module in the shell.
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/search\//);
  });

  it('opens a hit in the editor and tries to locate the matched target', () => {
    expect(APP_SHELL_SOURCE).toContain('function handleSearchOpen');
    expect(APP_SHELL_SOURCE).toContain('await openNoteById(hit.node_id, { skipScrollRestore: true })');
    expect(APP_SHELL_SOURCE).toContain("hit.matched === 'body'");
    expect(APP_SHELL_SOURCE).toContain('function locateSearchHit');
    // A clicked target (one of several matched blocks) picks its own snippet
    // and index; single-target hits fall back to `hit.snippet`.
    expect(APP_SHELL_SOURCE).toContain(
      'async function handleSearchOpen(',
    );
    expect(APP_SHELL_SOURCE).toContain('hit: SearchHitDto,');
    expect(APP_SHELL_SOURCE).toContain('target?: SearchTargetDto,');
    expect(APP_SHELL_SOURCE).toContain('targetIndex?: number,');
    expect(APP_SHELL_SOURCE).toContain('target?.snippet ?? hit.snippet');
    // The target's `anchor` (which highlighted span inside the snippet it
    // stands for) is forwarded so a multi-highlight window lands on the right
    // paragraph.
    expect(APP_SHELL_SOURCE).toContain('target?.anchor ?? 0');
    expect(APP_SHELL_SOURCE).toContain(
      'await locateSearchHit(target?.snippet ?? hit.snippet, index, target?.anchor ?? 0)',
    );
    expect(APP_SHELL_SOURCE).toContain(
      'onopen={(hit, target, targetIndex) => void handleSearchOpen(hit, target, targetIndex)}',
    );
    expect(APP_SHELL_SOURCE).toContain('onclose={closeSearch}');
  });

  it('locates the real highlighted term, not the first bracket pair', () => {
    // Regression: `/\[([^\]]+)\]/` grabbed `link` from `see [link](url)` or `0`
    // from `array[0]`. The needle now comes from the escaping-aware helper, so
    // only genuine highlights are considered; the target's `anchor` picks the
    // highlighted span it actually points at (falling back to the last span).
    const fn = APP_SHELL_SOURCE.split('function locateSearchHit')[1].split('function defaultNewNoteParent')[0];
    expect(fn).toContain("import('../search/searchLogic')");
    expect(fn).toContain('snippetNeedle');
    expect(fn).toContain('snippetNeedleAt');
    expect(fn).toContain('snippetNeedleAt(markedSnippet, anchorIndex) ?? snippetNeedle(markedSnippet)');
    expect(fn).toContain('locateSnippetMatch(full, markedSnippet, targetIndex, anchorIndex)');
    expect(fn).toContain('anchorIndex = 0');
    expect(fn).not.toContain('/\\[([^\\]]+)\\]/');
  });

  it('finds the needle across split text nodes and smooth-scrolls the editor to the target', () => {
    const fn = APP_SHELL_SOURCE.split('function locateSearchHit')[1].split('function defaultNewNoteParent')[0];
    expect(fn).toContain('createTreeWalker');
    expect(fn).toContain('locateSnippetMatch');
    expect(fn).toContain('createRange');
    // Far-off hits align iteratively because content-visibility blocks start
    // with approximate intrinsic heights.
    expect(fn).toContain('revealContainingEditorBlock');
    expect(fn).toContain('alignEditorElementInView');
    expect(fn).toContain('smooth');
    expect(fn).toContain('prefers-reduced-motion: reduce');
    expect(fn).toContain('scrollIntoView');
  });
});

describe('AppShell search tab focus and state', () => {
  it('keeps the search panel mounted so query and results survive tab switches', () => {
    expect(APP_SHELL_SOURCE).toContain('className="workspace-tab-panel" hidden={activeTab !== \'search\'}');
    const open = APP_SHELL_SOURCE.split('async function openSearch')[1].split(
      'function closeSearch',
    )[0];
    expect(open).toContain("switchTab('search')");
    expect(open).toContain('await ensureSearchPanel()');
    expect(APP_SHELL_SOURCE).toContain('onclose={closeSearch}');
    expect(APP_SHELL_SOURCE).toContain('function closeSearch');
    const close = APP_SHELL_SOURCE.split('function closeSearch')[1].split('async function')[0];
    expect(close).toContain("switchTab('browse')");
  });

  it('focuses the search input when its tab becomes active', () => {
    expect(APP_SHELL_SOURCE).toContain('active={activeTab === \'search\'}');
  });
});

/* --------------------------------------------------------------------------
 * N77 — never lose edits when closing / switching in a paused state
 *
 * The component cannot be mounted in this setup, so the behavioural contract
 * is driven through the exact module-context primitives the component runs
 * (`resolveCloseChoice`, `CLOSE_PAUSED_ACTIONS`) against a real autosave
 * controller; the markup/wiring is asserted from source below.
 * ---------------------------------------------------------------------- */

interface CloseHarness {
  controller: ReturnType<typeof createAutosave>;
  saves: Array<{ content: string; expectedVersion: string | null }>;
  setContent(value: string): void;
}

/** Autosave over a fake backend that records every write attempt. */
function closeHarness(
  save: (content: string, expectedVersion: string | null) => Promise<{ version: string }>,
): CloseHarness {
  let content = 'initial';
  const saves: Array<{ content: string; expectedVersion: string | null }> = [];
  const backend: AutosaveBackend = {
    async save(next, expectedVersion) {
      saves.push({ content: next, expectedVersion });
      return save(next, expectedVersion);
    },
    async writeDraft() {},
    async deleteDraft() {},
  };
  const controller = createAutosave({
    backend,
    getContent: () => content,
    version: 'v0',
    initialContent: 'initial',
  });
  return {
    controller,
    saves,
    setContent(value: string) {
      content = value;
    },
  };
}

function conflictSave(): Promise<{ version: string }> {
  return Promise.reject(new AutosaveConflictError('note changed elsewhere', 'remote-9'));
}

/** The structural handlers `resolveCloseChoice` needs, over a real controller. */
function liveHandlers(h: CloseHarness) {
  return {
    keepAndSave: () => h.controller.keepLocal(),
    discard: () => h.controller.discardLocal(),
    flush: () => h.controller.flush(),
  };
}

describe('N77 close guard behaviour', () => {
  it('blocks a paused close and offers exactly three actions', async () => {
    const h = closeHarness(conflictSave);
    h.setContent('local');
    h.controller.change();

    const result = await h.controller.flush();
    expect(result).toEqual({ saved: false, paused: 'conflict' });

    expect(CLOSE_PAUSED_ACTIONS.map((action) => action.choice)).toEqual([
      'keep-local',
      'discard-local',
      'cancel',
    ]);
    expect(CLOSE_PAUSED_ACTIONS.map((action) => action.label)).toEqual([
      '保留本地并保存',
      '放弃本地更改',
      '取消关闭',
    ]);
    expect(CLOSE_PAUSED_PROMPT).toContain('冲突');
    h.controller.dispose();
  });

  it('keep-local writes the local content and lets the close continue', async () => {
    let conflict = true;
    const h = closeHarness(async () => {
      if (conflict) throw new AutosaveConflictError('conflict', 'remote-9');
      return { version: 'remote-10' };
    });

    h.setContent('local');
    h.controller.change();
    expect(await h.controller.flush()).toEqual({ saved: false, paused: 'conflict' });

    conflict = false;
    h.setContent('local v2');
    h.controller.change();
    const proceed = await resolveCloseChoice('keep-local', liveHandlers(h));

    expect(proceed).toBe(true);
    // The retry overwrote with the local text against the reported remote version.
    expect(h.saves.at(-1)).toEqual({ content: 'local v2', expectedVersion: 'remote-9' });
    expect(h.controller.state.status).toBe('saved');
    expect(isSavePending(h.controller.state)).toBe(false);
    h.controller.dispose();
  });

  it('discard-local writes nothing and lets the close continue', async () => {
    const h = closeHarness(conflictSave);
    h.setContent('local');
    h.controller.change();
    await h.controller.flush();

    const writes = h.saves.length;
    const proceed = await resolveCloseChoice('discard-local', liveHandlers(h));

    expect(proceed).toBe(true);
    expect(h.saves.length).toBe(writes); // no new write
    expect(h.controller.state.status).toBe('idle');
    expect(h.controller.state.conflict).toBeNull();
    expect(isSavePending(h.controller.state)).toBe(false);
    h.controller.dispose();
  });

  it('cancel aborts the close and keeps the conflict state', async () => {
    const h = closeHarness(conflictSave);
    h.setContent('local');
    h.controller.change();
    await h.controller.flush();

    const proceed = await resolveCloseChoice('cancel', liveHandlers(h));

    expect(proceed).toBe(false);
    expect(h.controller.state.status).toBe('conflict');
    expect(isSavePending(h.controller.state)).toBe(true);
    expect(h.saves).toHaveLength(1); // only the refused attempt
    h.controller.dispose();
  });

  it('keeps the window open when the keep-local retry is still paused', async () => {
    const h = closeHarness(conflictSave);
    h.setContent('local');
    h.controller.change();
    await h.controller.flush();

    const proceed = await resolveCloseChoice('keep-local', liveHandlers(h));

    expect(proceed).toBe(false);
    expect(h.controller.state.status).toBe('conflict');
    h.controller.dispose();
  });
});

describe('AppShell N77 close guard wiring', () => {
  it('intercepts the Tauri window close instead of relying on beforeunload', () => {
    expect(APP_SHELL_SOURCE).toContain(
      "import { getCurrentWindow, type CloseRequestedEvent } from '@tauri-apps/api/window'",
    );
    expect(APP_SHELL_SOURCE).toContain('onCloseRequested(handleWindowCloseRequested)');
    expect(APP_SHELL_SOURCE).toContain('async function handleWindowCloseRequested');
    expect(APP_SHELL_SOURCE).toContain('event.preventDefault()');
    expect(APP_SHELL_SOURCE).toContain('registerCloseGuard');
    expect(APP_SHELL_SOURCE).toContain('unlistenCloseRequested?.()');
  });

  it('renders an in-app dialog with the three actions, never window.confirm', () => {
    expect(APP_SHELL_SOURCE).toContain('{(closeDialog || abandonDialog) &&');
    expect(APP_SHELL_SOURCE).toContain('role="alertdialog"');
    expect(APP_SHELL_SOURCE).toContain('CLOSE_PAUSED_ACTIONS.map((action)');
    expect(APP_SHELL_SOURCE).toContain('settleCloseChoice(action.choice)');
    expect(APP_SHELL_SOURCE).not.toMatch(/window\.confirm\s*\(/);
  });

  it('routes a note switch through the same three-way gate', () => {
    const body = APP_SHELL_SOURCE.split('async function prepareToLeaveNote')[1].split(
      'function handleEditorChange',
    )[0];
    expect(body).toContain('const result = await controller.flush()');
    expect(body).toContain('const reason = result.paused');
    expect(body).toContain('askCloseChoice(reason)');
    expect(body).toContain('resolveCloseChoice');
    expect(body).toContain('if (!proceed) return false;');
  });

  it('keeps beforeunload as a dev/browser fallback that warns when paused', () => {
    const body = APP_SHELL_SOURCE.split('function handleBeforeUnload')[1].split(
      'async function toggleSourceView',
    )[0];
    expect(body).toContain("saveState.status === 'conflict' || saveState.status === 'error'");
    expect(body).toContain('event.returnValue');
    expect(body).toContain('void autosave?.flush()');
  });
});

/* --------------------------------------------------------------------------
 * N64 — a permanent save failure must offer a way out, not retry forever
 *
 * Disk-full / read-only-vault failures cannot be fixed by retrying; the shell
 * classifies them, explains the state and offers "放弃更改并离开" behind a
 * second confirmation. Temporary failures keep the existing retry path and
 * never show the discard exit.
 * ---------------------------------------------------------------------- */

const errorBannerSource = (): string =>
  APP_SHELL_SOURCE.split("{saveState.status === 'error' &&")[1].split(
    '<div className="editor-body">',
  )[0];

describe('N64 save failure classification', () => {
  it('treats disk-full and read-only/permission failures as permanent', () => {
    for (const message of [
      'database error：database or disk is full',
      'database I/O error：No space left on device (os error 28)',
      'database I/O error：Access is denied. (os error 5)',
      'database error：attempt to write a readonly database',
      'database error：unable to open database file',
      '磁盘空间已满',
    ]) {
      expect(saveFailureKind(message), message).toBe('permanent');
    }
  });

  it('keeps locks, timeouts and unknown failures temporary', () => {
    for (const message of [
      'database is locked',
      'database I/O error：disk I/O error',
      'database error：timeout',
      '',
      null,
    ]) {
      expect(saveFailureKind(message), String(message)).toBe('temporary');
    }
  });

  it('keeps the backend detail so the cause can be classified', () => {
    const text = saveFailureMessage('database I/O error', 'No space left on device (os error 28)');
    expect(text).toContain('os error 28');
    expect(saveFailureKind(text)).toBe('permanent');
    expect(saveFailureMessage('database error', null)).toBe('database error');
  });
});

describe('N64 permanent failure exit', () => {
  it('shows the exit prompt and a second confirmation that names the loss', () => {
    expect(PERMANENT_SAVE_PROMPT).toContain('磁盘');
    expect(PERMANENT_SAVE_PROMPT).toContain('权限');
    expect(ABANDON_SAVE_CONFIRM_PROMPT).toContain('丢弃');
    expect(ABANDON_SAVE_CONFIRM_PROMPT).toContain('无法恢复');
    expect(ABANDON_SAVE_ACTIONS.abandon).toBe('放弃更改并离开');
    expect(PERMANENT_CLOSE_PROMPT).toContain('丢弃');

    // The error banner carries both the explanation and the exit, gated on
    // the permanent classification; the retry button stays available.
    const banner = errorBannerSource();
    expect(banner).toContain('{permanentSaveFailure &&');
    expect(banner).toContain('{PERMANENT_SAVE_PROMPT}');
    expect(banner).toContain('data-action="abandon-save"');
    expect(banner).toContain('{ABANDON_SAVE_ACTIONS.abandon}');
    expect(banner).toContain('autosave?.retry()');
    // One click only opens the confirmation; it cannot discard directly.
    expect(banner).toContain('abandonDialog = true');
    expect(banner).not.toContain('handleAbandonSave');
  });

  it('abandons once confirmed, stops the controller and writes nothing', async () => {
    const h = closeHarness(async () => {
      throw new Error('database error：database or disk is full');
    });
    h.setContent('local');
    h.controller.change();
    expect(await h.controller.flush()).toEqual({ saved: false, paused: 'error' });
    const writes = h.saves.length;
    let left = false;

    const proceed = await confirmAbandonSave(true, {
      abandon: async () => {
        h.controller.dispose();
        left = true;
      },
    });

    expect(proceed).toBe(true);
    expect(left).toBe(true);
    // The disposed controller neither debounces another attempt nor flushes:
    // the note is left without the pending editor state being written.
    h.controller.change();
    expect(await h.controller.flush()).toEqual({ saved: false, cancelled: true });
    expect(h.saves.length).toBe(writes);
  });

  it('does nothing when the second confirmation is cancelled', async () => {
    let abandoned = false;
    const proceed = await confirmAbandonSave(false, {
      abandon: async () => {
        abandoned = true;
      },
    });
    expect(proceed).toBe(false);
    expect(abandoned).toBe(false);
  });

  it('clears the exit after abandoning so closing cannot re-prompt', () => {
    const body = APP_SHELL_SOURCE.split('async function abandonUnsavedNote')[1].split('\n  }\n')[0];
    expect(body).toContain('controller?.dispose()');
    expect(body).toContain('autosave = null');
    expect(body).toContain('saveState = initialSaveState()');
    expect(body).toContain('showedNoteId = null');
    expect(body).toContain('lastSaveFailureKind = null');
    // It must not save through the controller or reload the note.
    expect(body).not.toContain('controller.flush');
    expect(body).not.toContain('autosave?.retry');
  });
});

describe('N64 temporary failure keeps retrying without the exit', () => {
  it('gates the discard exit and its hint on the permanent classification', () => {
    const banner = errorBannerSource();
    const gate = banner.indexOf('{permanentSaveFailure &&');
    const exit = banner.indexOf('data-action="abandon-save"');
    const hint = banner.indexOf('{PERMANENT_SAVE_PROMPT}');
    expect(gate).toBeGreaterThan(-1);
    expect(hint).toBeGreaterThan(gate);
    expect(exit).toBeGreaterThan(gate);
    // The exit's own block closes after it, so it cannot leak to a temporary
    // failure (where the banner only renders retry).
    expect(banner.slice(gate)).toMatch(/\{permanentSaveFailure && \(\s*<button[^>]*data-action="abandon-save"[\s\S]*?<\/button>\s*\)\}/);
  });

  it('retries a temporary error through the existing path until it saves', async () => {
    let fail = true;
    const h = closeHarness(async () => {
      if (fail) throw new Error('database is locked');
      return { version: 'v1' };
    });
    h.setContent('local');
    h.controller.change();
    expect(await h.controller.flush()).toEqual({ saved: false, paused: 'error' });
    expect(saveFailureKind(h.controller.state.error)).toBe('temporary');

    fail = false;
    await h.controller.retry();
    expect(h.controller.state.status).toBe('saved');
    expect(h.saves.length).toBe(2);
    h.controller.dispose();
  });
});

/* --------------------------------------------------------------------------
 * Crash-draft recovery, persistent save status, blur save and outline tracking
 * ---------------------------------------------------------------------- */

describe('AppShell draft recovery, save status and outline tracking', () => {
  it('checks crash drafts once at startup and offers restore/discard actions', () => {
    const body = APP_SHELL_SOURCE.split('async function checkRecoveryDrafts')[1].split(
      '\n  async function restoreRecoveryDraft',
    )[0];
    expect(body).toContain('commands.listDrafts(dbPath)');
    expect(body).toContain('pendingRecoveryDrafts(envelope.data ?? [])');
    expect(body).toContain('generation !== initGeneration');
    expect(body).toContain('catch');
    expect(body).toContain('recoveryPromptOpen = true');
    expect(APP_SHELL_SOURCE).toContain('void checkRecoveryDrafts(info.db_path, generation)');
    expect(APP_SHELL_SOURCE).toContain('commands.readDraft(path, draft.note_id)');
    expect(APP_SHELL_SOURCE).toContain('commands.discardDraft(path, draft.note_id)');
    expect(APP_SHELL_SOURCE).toContain('overrideMarkdown: content');
    expect(APP_SHELL_SOURCE).toContain('发现未保存的草稿');
    expect(APP_SHELL_SOURCE).toContain('恢复草稿');
    expect(APP_SHELL_SOURCE).toContain('丢弃草稿');
    expect(APP_SHELL_SOURCE).toContain('稍后处理');
    expect(APP_SHELL_SOURCE).toContain('role="alertdialog"');
  });

  it('restores a draft through a normal versioned save and deletes it on success', () => {
    const body = APP_SHELL_SOURCE.split('async function restoreRecoveryDraft')[1].split(
      'async function discardRecoveryDraft',
    )[0];
    expect(body).toContain('draftNoteAvailable(draft)');
    expect(body).toContain('await openNoteById(draft.note_id)');
    expect(body).toContain('await loadNoteDocument(active, { overrideMarkdown: content })');
    expect(body).toContain('controller.change();');
    expect(body).toContain('const result = await controller.flush();');
    expect(body).toContain('removeRecoveryDraft(draft.note_id)');
    const load = APP_SHELL_SOURCE.split('async function loadNoteDocument')[1].split(
      'async function checkRecoveryDrafts',
    )[0];
    expect(load).toContain('overrideMarkdown');
    expect(load).toContain('markdownFromBlocks(note.blocks)');
  });

  it('renders a persistent save status chip in the meta row', () => {
    expect(APP_SHELL_SOURCE).toContain('saveIndicatorFor(saveState)');
    expect(APP_SHELL_SOURCE).toContain('className="save-status"');
    expect(APP_SHELL_SOURCE).toContain('data-state={saveIndicator.state}');
    const metaBlock = APP_SHELL_SOURCE.split('<div className="editor-meta-row">')[1].split('</div>')[0];
    expect(metaBlock.indexOf('<CreatedAtField')).toBeGreaterThan(-1);
    expect(metaBlock.indexOf('className="save-status"')).toBeGreaterThan(
      metaBlock.indexOf('<CreatedAtField'),
    );
    expect(metaBlock.indexOf('className="online-chip"')).toBeGreaterThan(
      metaBlock.indexOf('className="save-status"'),
    );
    expect(APP_SHELL_SOURCE).toContain('.editor-meta-row .save-status');
  });

  it('flushes pending edits on pane blur, window blur and hidden page', () => {
    expect(APP_SHELL_SOURCE).toContain('attachSaveFlushListeners');
    expect(APP_SHELL_SOURCE).toContain('onBlur={handlePaneBlur}');
    expect(APP_SHELL_SOURCE).toContain('focusLeftContainer(event.currentTarget, event.relatedTarget)');
    expect(APP_SHELL_SOURCE).toContain('flushPendingSave(autosaveRef.current)');
  });

  it('tracks the active heading and passes it to the outline panel', () => {
    expect(APP_SHELL_SOURCE).toContain("import('../editor/outline/active')");
    expect(APP_SHELL_SOURCE).toContain('createOutlineTracker');
    expect(APP_SHELL_SOURCE).toContain("querySelectorAll<HTMLElement>");
    expect(APP_SHELL_SOURCE).toContain('activeId={activeOutlineId}');
    expect(APP_SHELL_SOURCE).toContain('ref={scrollRef}');
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/editor\/outline\//);
  });
});

/* --------------------------------------------------------------------------
 * Import / export flows (native pickers, folder scopes)
 * ---------------------------------------------------------------------- */

describe('AppShell import / export flows (native pickers)', () => {
  it('renders the in-app folder/files chooser and a busy notice through ShellOverlays', () => {
    expect(APP_SHELL_SOURCE).toContain('importPicker={importPicker}');
    expect(APP_SHELL_SOURCE).toContain('onImportPick={(kind) => importPicker?.resolve(kind)}');
    expect(APP_SHELL_SOURCE).toContain('transferBusy={transferBusy}');
    expect(APP_SHELL_SOURCE).toContain("let transferBusy = '';");
  });

  it('wires the explorer context menu to the native-picker import and export handlers', () => {
    expect(APP_SHELL_SOURCE).toContain('onimport={explorerOnImport}');
    expect(APP_SHELL_SOURCE).toContain('onexport={explorerOnExport}');
    expect(APP_SHELL_SOURCE).toContain('void handleImportInto(parentId);');
    expect(APP_SHELL_SOURCE).toContain('void handleExportScope(scope);');
    expect(APP_SHELL_SOURCE).toContain("from '../export/transferFlow'");
    expect(APP_SHELL_SOURCE).toContain('function handleImportInto(parentId: number | null)');
    expect(APP_SHELL_SOURCE).toContain('function handleExportScope(scope: ExportScope)');
    expect(APP_SHELL_SOURCE).toContain('await runImport({');
    expect(APP_SHELL_SOURCE).toContain('await runExport({ dbPath: notes.dbPath, scope })');
  });

  it('reveals the first imported row in Browse after a successful import', () => {
    expect(APP_SHELL_SOURCE).toContain('async function finishImport(');
    expect(APP_SHELL_SOURCE).toContain('if (activeTab !== \'browse\') switchTab(\'browse\');');
    expect(APP_SHELL_SOURCE).toContain('if (revealId !== null) notes.reveal(revealId);');
    expect(APP_SHELL_SOURCE).toContain("setNotice(notice, 'success');");
    expect(APP_SHELL_SOURCE).toContain("setNotice(`导入失败：${errorMessage(error)}`, 'error')");
    expect(APP_SHELL_SOURCE).toContain("setNotice(`导出失败：${errorMessage(error)}`, 'error')");
  });

  it('routes the palette import / export commands through the native-picker flows', () => {
    expect(APP_SHELL_SOURCE).toContain("exportLibrary: () => void handleExportScope({ kind: 'library' })");
    expect(APP_SHELL_SOURCE).toContain('importLibrary: () => importLibraryFromPalette()');
    expect(APP_SHELL_SOURCE).toContain('function importLibraryFromPalette');
    expect(APP_SHELL_SOURCE).toContain('void handleImportInto(defaultImportParent())');
    // The old manual-path transfer dialog opener is gone from the palette path.
    expect(APP_SHELL_SOURCE).not.toContain("openTransferDialog('import')");
    expect(APP_SHELL_SOURCE).not.toContain("openTransferDialog('export')");
  });

  it('uses vault-checked native dialogs without a hard-coded export sibling path', () => {
    expect(APP_SHELL_SOURCE).not.toContain('suggestedExportPath');
    expect(APP_SHELL_SOURCE).not.toContain('openTransferDialog');
  });
});

/* --------------------------------------------------------------------------
 * Realtime note-text channel (whole-vault live sync)
 * ---------------------------------------------------------------------- */


/* --------------------------------------------------------------------------
 * Collaborator merges: silent merge on remote updates and merge-on-save
 * ---------------------------------------------------------------------- */

describe('AppShell collaborator merge (no conflict banner)', () => {
  it('merges a remote update with pending local edits and adopts it without a toast', () => {
    expect(APP_SHELL_SOURCE).toContain("import { mergeNoteText } from '../sync/noteMerge';");
    expect(APP_SHELL_SOURCE).toContain('isSavePending,');
    expect(APP_SHELL_SOURCE).toContain('adoptRemoteWhilePending');
    const remote = APP_SHELL_SOURCE.split('async function handleRemoteDocUpdate')[1].split(
      '/* ---------------------------------------------------------------------- */\n  /* Whole-vault sync',
    )[0];
    expect(remote).toContain("isSavePending(controller.state) || controller.state.status === 'saving'");
    expect(remote).toContain('mergeNoteText(');
    expect(remote).toContain('controller.lastSavedContent ?? null');
    expect(remote).toContain('adoptRemoteWhilePending(remoteMarkdown, remoteVersion)');
    expect(remote).toContain('queueRealtimeNote(uid, merged)');
    expect(remote).toContain('autosave?.adoptRemote(remoteMarkdown, remoteVersion)');
    expect(remote).toContain('await loadNoteDocument(reloaded)');
    expect(remote).not.toContain('已应用协作者的更改');
    expect(remote).not.toContain('已应用来自同步服务器的更新');
    expect(remote).not.toContain("saveState.status !== 'saved' && saveState.status !== 'idle'");
    // Source mode / huge doc with pending edits: keep the local editor as-is.
    expect(remote).toContain('if (!canFold || !controller || !editorHost) return;');
    // The no-pending path still adopts the remote body and folds it in place.
    expect(remote).toContain('foldMarkdownIntoEditor(remoteMarkdown)');
  });

  it('wires the autosave autoMerge to readNote, mergeNoteText, the editor and the live channel', () => {
    const options = APP_SHELL_SOURCE.split('autoMerge: async ({ content }) => {')[1].split(
      'reload: async () => {',
    )[0];
    expect(options).toContain('await notes.readNote(noteId)');
    expect(options).toContain('const remoteMarkdown = markdownFromBlocks(fresh.blocks);');
    expect(options).toContain('const remoteVersion = fresh.node.updated_at;');
    expect(options).toContain('const base = live.lastSavedContent ?? null;');
    expect(options).toContain('mergeNoteText(base, localText, remoteMarkdown, new Date().toISOString(), remoteVersion)');
    expect(options).toContain('liveEditor.applyRemoteDocument(doc)');
    expect(options).toContain('queueRealtimeNote(note.node.uid, merged)');
    expect(options).toContain('return { content: merged, version: remoteVersion };');
    // Unsupported surfaces fall back to the conflict banner.
    expect(options).toContain('if (!live || live !== controller) return null;');
    expect(options).toContain('return null;');
    // The live text is what the user sees now, never a stale refused copy.
    expect(options).toContain('editorHost.editorDocToMarkdown(currentDoc).markdown');
  });
});

describe('AppShell remote document fast path', () => {
  it('extracts the body and revision only when both are present', () => {
    expect(
      remoteDocFastPayload({ markdown: '正文', updated_at: '2026-01-02T00:00:00.000Z' }),
    ).toEqual({ markdown: '正文', updatedAt: '2026-01-02T00:00:00.000Z' });
    expect(remoteDocFastPayload({ markdown: '正文' })).toBeNull();
    expect(remoteDocFastPayload({ markdown: '正文', updated_at: '' })).toBeNull();
    expect(remoteDocFastPayload({ updated_at: '2026-01-02T00:00:00.000Z' })).toBeNull();
    expect(remoteDocFastPayload({ markdown: undefined, updated_at: undefined })).toBeNull();
  });

  it('folds realtime note-text payloads without calling openNote/get_note', () => {
    const remote = APP_SHELL_SOURCE.split('async function handleRemoteDocUpdate')[1].split(
      '/* ---------------------------------------------------------------------- */\n  /* Whole-vault sync',
    )[0];
    expect(remote).toContain('const fast = remoteDocFastPayload(payload);');
    expect(remote).toContain('notes.applyRemoteMeta?.(payload.note_id, remoteVersion);');
    // The fast branch must not reload the note; openNote only lives in the
    // fallback branches (missing body / cannot fold).
    const fastBranch = remote.split('if (fast) {')[1].split('} else {')[0];
    expect(fastBranch).not.toContain('openNote');
    expect(fastBranch).not.toContain('markdownFromBlocks');
    expect(remote).toContain('reloaded = await notes.openNote(payload.note_id);');
    // Pending local edits still merge line-by-line and resend.
    expect(remote).toContain('mergeNoteText(');
    expect(remote).toContain('queueRealtimeNote(uid, merged)');
    expect(remote).toContain('if (!canFold || !controller || !editorHost) return;');
  });

  it('passes the realtime body from vault:changed into the remote doc update', () => {
    const handler = APP_SHELL_SOURCE.split('async function handleVaultChanged')[1].split(
      "if (payload.reason === 'attachments')",
    )[0];
    expect(handler).toContain(
      "...(typeof payload.markdown === 'string' ? { markdown: payload.markdown } : {})",
    );
    expect(handler).toContain(
      "...(typeof payload.updated_at === 'string' ? { updated_at: payload.updated_at } : {})",
    );
  });
});

describe('AppShell realtime note-text send', () => {
  it('debounces sendNote from rich and source edits when whole-vault sync is ready', () => {
    expect(APP_SHELL_SOURCE).toContain('const NOTE_TEXT_SEND_DEBOUNCE_MS = 300');
    expect(APP_SHELL_SOURCE).toContain('let noteTextTimer: ReturnType<typeof setTimeout> | undefined;');
    expect(APP_SHELL_SOURCE).toContain(
      'function queueRealtimeNote(noteUid: string, markdown: string | (() => string)): void',
    );
    expect(APP_SHELL_SOURCE).toContain('function clearNoteTextSend(): void');
    expect(APP_SHELL_SOURCE).toContain('function flushRealtimeNote(): void');
    expect(APP_SHELL_SOURCE).toContain("typeof queued.markdown === 'function' ? queued.markdown() : queued.markdown");
    expect(APP_SHELL_SOURCE).toContain('vaultSyncApi.sendNote?.(queued.uid, body)');
    expect(APP_SHELL_SOURCE).toContain('}, NOTE_TEXT_SEND_DEBOUNCE_MS);');
    const queue = APP_SHELL_SOURCE.split('function queueRealtimeNote')[1].split('function handleEditorChange')[0];
    expect(queue).toContain('if (!wholeVaultSyncReady) return;');
    expect(queue).toContain("if (collabIdentity?.role === 'read') return;");
    expect(queue).toContain('clearTimeout(noteTextTimer)');
    expect(queue).not.toContain('await ');

    const rich = APP_SHELL_SOURCE.split('function handleEditorChange')[1].split(
      'function handleSourceDocChange',
    )[0];
    expect(rich).toContain("wholeVaultSyncReady && notes.activeNote && largeDocLevel !== 'huge'");
    expect(rich).toContain('editorHost.editorDocToMarkdown(currentDoc ?? doc).markdown');
    expect(rich).toContain('queueRealtimeNote(notes.activeNote.node.uid');
    expect(rich).not.toContain('editorDocToMarkdown(doc).markdown);');
    // The accuracy fallback path stays unchanged.
    expect(rich).toContain('if (!same) autosave?.change();');
    expect(APP_SHELL_SOURCE).toContain('void vaultSyncApi.pushLocal().catch(() => {');
    expect(APP_SHELL_SOURCE).toContain('void syncApi.enqueueLocal(showedNoteId, autosave.lastSavedContent)');

    const source = APP_SHELL_SOURCE.split('function handleSourceDraftChange')[1].split(
      'function handleSourceModeChange',
    )[0];
    expect(source).toContain("const draft = sourceModeRef?.currentMarkdown?.();");
    expect(source).toContain('queueRealtimeNote(notes.activeNote.node.uid, draft)');
    expect(source).toContain('controller.change()');
  });

  it('flushes pending realtime sends on close, switch, source mode and unload, and drops them on delete', () => {
    const load = APP_SHELL_SOURCE.split('async function loadNoteDocument')[1].split(
      'clearNoteTextSend();',
    );
    expect(load.length).toBeGreaterThan(1);
    const close = APP_SHELL_SOURCE.split('async function closeEditor')[1].split(
      'async function openNoteById',
    )[0];
    expect(close).toContain('flushRealtimeNote();');
    const open = APP_SHELL_SOURCE.split('async function openNoteById')[1].split(
      'currentDoc = null;',
    )[0];
    expect(open).toContain('flushRealtimeNote();');
    const sync = APP_SHELL_SOURCE.split('function syncNote()')[1].split('let seenRevision')[0];
    expect(sync).toContain('clearNoteTextSend();');
    const unmount = APP_SHELL_SOURCE.split('unlistenVaultLive = null;')[1].split(
      'if (collabIdentityTimer !== undefined)',
    )[0];
    expect(unmount).toContain('flushRealtimeNote();');
    const sourceMode = APP_SHELL_SOURCE.split('function handleSourceModeChange')[1].split(
      '/* Note opening',
    )[0];
    expect(sourceMode).toContain('flushRealtimeNote();');
    const beforeUnload = APP_SHELL_SOURCE.split('function handleBeforeUnload')[1].split(
      'async function',
    )[0];
    expect(beforeUnload).toContain('flushRealtimeNote();');
    const closeGuard = APP_SHELL_SOURCE.split('async function flushBeforeClose')[1].split(
      'async function hideMainWindowToTray',
    )[0];
    expect(closeGuard).toContain('flushRealtimeNote();');
    expect(APP_SHELL_SOURCE).toContain("window.addEventListener('blur', onRealtimeNoteBlur)");
    expect(APP_SHELL_SOURCE).toContain("document.addEventListener('visibilitychange', onRealtimeNoteVisibility)");
    expect(APP_SHELL_SOURCE).toContain("window.removeEventListener('blur', onRealtimeNoteBlur)");
    expect(APP_SHELL_SOURCE).toContain("document.removeEventListener('visibilitychange', onRealtimeNoteVisibility)");
  });
});

describe('Editor "导出为" menu and cross-platform export wiring', () => {
  it('adds an "导出为" submenu entry between share and full width', () => {
    const menu = readShellSource('EditorActionsMenu.tsx');
    const labels = menu;
    expect(labels).toContain("id: 'export'");
    expect(labels).toContain("label: '导出为'");
    expect(labels).toContain("icon: 'export'");
    expect(labels).toContain('hasSubmenu: true');
    expect(labels.indexOf("id: 'share'")).toBeLessThan(labels.indexOf("id: 'export'"));
    expect(labels.indexOf("id: 'export'")).toBeLessThan(labels.indexOf("id: 'fullwidth'"));
    expect(menu).toContain("import { EXPORT_FORMATS, type ExportFormat } from '../export/note/formats'");
    expect(menu).toContain('aria-label="导出格式"');
    expect(menu).toContain('data-export-format={format.id}');
    expect(menu).toContain('aria-haspopup={item.hasSubmenu ? \'menu\' : undefined}');
    expect(menu).toContain('onExportNote?.(format.id)');
    const css = readShellCss('EditorActionsMenu.css');
    expect(css).toContain('.editor-actions-submenu');
    expect(css).toContain('.znote-context-menu-submenu-arrow');
  });

  it('passes the export handler from AppShell to the editor menu', () => {
    expect(APP_SHELL_SOURCE).toContain("from '../export/note/formats'");
    expect(APP_SHELL_SOURCE).toContain('decodeLocalRef');
    expect(APP_SHELL_SOURCE).toContain('localRefBasename');
    expect(APP_SHELL_SOURCE).toContain('mimeFromFilename');
    expect(APP_SHELL_SOURCE).toContain('async function handleExportNote(format: ExportFormat)');
    expect(APP_SHELL_SOURCE).toContain("await import('../export/note/noteExportRun')");
    expect(APP_SHELL_SOURCE).toContain('commands.readNoteAttachmentData(dbPath, noteId, href)');
    expect(APP_SHELL_SOURCE).toContain('createAccountAssetResolver(access.baseUrl, access.token)(href)');
    expect(APP_SHELL_SOURCE).toContain('blobToDataUrl(blob)');
    expect(APP_SHELL_SOURCE).toContain('exportNoteToFile(');
    expect(APP_SHELL_SOURCE).toContain('已导出 ${result.formatName}：${result.filename}');
    expect(APP_SHELL_SOURCE).toContain('导出失败：${errorMessage(error)}');
    // Export reads the current (possibly unsaved) editor content.
    const handler = APP_SHELL_SOURCE.split('async function handleExportNote')[1].split(
      'function jumpToHeading',
    )[0];
    expect(handler).toContain('currentNoteMarkdownForTemp(noteId) ??');
    expect(handler).toContain('note.node.title');
    expect(APP_SHELL_SOURCE).toContain('onExportNote={(format) => void handleExportNote(format)}');
    const pane = readShellSource('WorkspaceEditorPane.tsx');
    expect(pane).toContain('onExportNote?: (format: ExportFormat) => void;');
    expect(pane).toContain('exportDisabled?: boolean;');
    expect(pane).toContain('onExportNote={onExportNote}');
  });
});

describe('desktop update scheduler wiring', () => {
  it('creates one shared update store, renders the prompt and runs the scheduler only on desktop', () => {
    expect(APP_SHELL_SOURCE).toContain("const UpdatePrompt = lazy(() => import('../update/UpdatePrompt'));");
    expect(APP_SHELL_SOURCE).toContain('<Suspense fallback={null}>');
    expect(APP_SHELL_SOURCE).toContain("import { UpdateStore } from '../update/updateService'");
    expect(APP_SHELL_SOURCE).toContain(
      "import { createUpdateScheduler, type UpdateScheduler } from '../update/updateScheduler'",
    );
    expect(APP_SHELL_SOURCE).toContain('const updateStore = new UpdateStore();');
    expect(APP_SHELL_SOURCE).toContain('<UpdatePrompt store={updateStore} />');
    expect(APP_SHELL_SOURCE).toContain('updateStore={updateStore}');
    expect(APP_SHELL_SOURCE).toContain('desktop={isTauriDesktop()}');

    const mount = APP_SHELL_SOURCE.split('function mount() {')[1].split('void bootstrapVault(null);')[0];
    expect(mount).toContain('if (isTauriDesktop()) {');
    expect(mount).toContain('updateScheduler = createUpdateScheduler({');
    expect(mount).toContain('store: updateStore');
    expect(mount).toContain('autoUpdateCheck: settings.autoUpdateCheck');
    expect(mount).toContain('updateIntervalHours: settings.updateIntervalHours');
    expect(mount).toContain('updateScheduler.start();');
    expect(mount).toContain("document.addEventListener('visibilitychange', handleUpdateVisibility);");

    expect(APP_SHELL_SOURCE).toContain("updateScheduler?.setActive(document.visibilityState !== 'hidden');");
    expect(APP_SHELL_SOURCE).toContain('updateScheduler.stop();');
    expect(APP_SHELL_SOURCE).toContain('updateScheduler = null;');
    expect(APP_SHELL_SOURCE).toContain("document.removeEventListener('visibilitychange', handleUpdateVisibility);");
  });
});
