import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

import {
  DEFAULT_LAYOUT,
  LAYOUT_STORAGE_KEY,
  LIST_DEFAULT_WIDTH,
  LIST_MAX_WIDTH,
  LIST_MIN_WIDTH,
  LayoutStore,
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

const APP_SHELL_SOURCE = readShellSource() + readShellSource('AppShell.css');
const NAV_SOURCE = readShellSource('WorkspaceNav.tsx');
const MENU_SOURCE = readShellSource('PaneControls.tsx');

/** Return the opening-tag text of an element by its tag name (first match). */
function openingTag(source: string, tag: string): string {
  const [, afterOpen] = source.split(`<${tag}`);
  return afterOpen.split('>')[0];
}

/** Return the declaration block body of the first rule whose selector matches. */
function cssRuleBody(source: string, selector: RegExp): string {
  const match = source.match(new RegExp(`${selector.source}[^{]*\\{([^}]*)\\}`));
  if (!match) {
    throw new Error(`Could not find CSS rule matching ${selector}`);
  }
  return match[1];
}

describe('AppShell sidebar mode entry', () => {
  it('keeps the desktop rail control and exposes narrow drawer controls', () => {
    const toolbar = APP_SHELL_SOURCE.split("<header className={'shell-toolbar'")[1].split('</header>')[0];
    expect(toolbar).toContain('{narrow && (');
    expect(toolbar).toContain("toggleMobilePane('directory')");
    expect(toolbar).toContain("toggleMobilePane('list')");
    expect(toolbar).toContain('<MenuButton');
    expect(APP_SHELL_SOURCE).toContain('expanded={!layout.sidebarCompact}');
    expect(MENU_SOURCE).toContain('onClick={toggle}');
    // Exactly one sidebar control in the markup; the palette context also
    // dispatches the same action, but no second visible toggle exists.
    expect(APP_SHELL_SOURCE.match(/toggle=\{\(\) => layout\.toggleSidebar\(\)\}/g) ?? []).toHaveLength(
      1,
    );
    expect(APP_SHELL_SOURCE).toContain('toggleSidebar: () => layout.toggleSidebar()');
    // No legacy hide/show sidebar toolbar control.
    expect(APP_SHELL_SOURCE).not.toMatch(/隐藏侧(边)?栏|显示侧(边)?栏|隐藏侧栏|显示侧栏/);
  });

  it('routes pane shortcuts through the shared navigation controller', () => {
    expect(APP_SHELL_SOURCE).toContain('event.ctrlKey');
    expect(APP_SHELL_SOURCE).toContain('event.altKey');
    expect(APP_SHELL_SOURCE).toContain("event.code === 'KeyL'");
    expect(APP_SHELL_SOURCE).toContain("event.code === 'KeyE'");
    expect(APP_SHELL_SOURCE).toContain('navigation.toggleEditorPane()');
    expect(APP_SHELL_SOURCE).toContain('navigation.toggleListPane()');
    expect(APP_SHELL_SOURCE).toContain('aria-keyshortcuts="Control+Alt+E"');
    expect(APP_SHELL_SOURCE).toContain('aria-keyshortcuts="Control+Alt+L"');
  });
});

describe('AppShell pane semantics', () => {
  it('marks the editor pane inert + aria-hidden when collapsed', () => {
    const editorTag = openingTag(APP_SHELL_SOURCE, 'main');
    expect(editorTag).toContain("editorHidden ? ' collapsed'");
    expect(editorTag).toContain("aria-hidden={editorHidden}");
    expect(editorTag).toContain("inert={editorHidden}");
  });

  it('lets the note list fill the freed space only while the editor is collapsed', () => {
    const listTag = openingTag(APP_SHELL_SOURCE, 'section');
    expect(listTag).toContain("navigation.editorHidden && !navigation.listHidden && 'fill'");
    expect(listTag).toContain('aria-keyshortcuts="Control+Alt+L"');
  });

  it('passes LIST_MIN_WIDTH to the note-list splitter', () => {
    expect(APP_SHELL_SOURCE).toContain('min={sidebar ? SIDEBAR_MIN_WIDTH : LIST_MIN_WIDTH}');
    expect(APP_SHELL_SOURCE).toContain('import {\n  LIST_MAX_WIDTH,\n  LIST_MIN_WIDTH,');
  });

  it('passes SIDEBAR_MIN_WIDTH (120px) to the sidebar splitter', () => {
    expect(SIDEBAR_MIN_WIDTH).toBe(120);
    expect(APP_SHELL_SOURCE).toContain('min={sidebar ? SIDEBAR_MIN_WIDTH');
  });
});

/* N41 replaces N3's zero-width sidebar with an interactive 64px rail.
 * Legacy sidebar box contributors still need explicit resets. */

describe('AppShell compact sidebar contract', () => {
  it('keeps the rail visible, accessible and exactly 64px wide', () => {
    const aside = openingTag(APP_SHELL_SOURCE.slice(APP_SHELL_SOURCE.indexOf('<aside\n')), 'aside');
    expect(aside).toContain("!narrow && railCompact && 'compact'");
    expect(aside).toContain('style={{ width: sidebarWidth }}');
    expect(aside).toContain("inert={narrow ? navigation.mobilePane !== 'directory' : navigation.focused}");
    expect(aside).not.toContain('aria-hidden');
    const reset = cssRuleBody(APP_SHELL_SOURCE, /\.pane\.sidebar\s/);
    expect(reset).toMatch(/padding:\s*0/);
    expect(reset).toMatch(/border:\s*0/);
    const rail = cssRuleBody(APP_SHELL_SOURCE, /\.pane\.sidebar\.compact/);
    expect(rail).toMatch(/width:\s*64px/);
    expect(rail).toMatch(/min-width:\s*64px/);
    expect(rail).toMatch(/opacity:\s*1/);
  });

  it('uses the shared SVG menu and exposes the effective expanded state', () => {
    expect(MENU_SOURCE).toContain('type="button"');
    expect(MENU_SOURCE).toContain('aria-expanded={expanded}');
    expect(MENU_SOURCE).toContain('aria-controls={controls}');
    expect(MENU_SOURCE).toContain('<Glyph name="menu"');
    expect(APP_SHELL_SOURCE).toContain('controls={navigationId}');
    expect(APP_SHELL_SOURCE).toContain('expanded={!layout.sidebarCompact}');
  });

  it('reuses IconLabel for clickable navigation and unclipped hover/focus labels', () => {
    expect(NAV_SOURCE).toContain('<IconLabel');
    expect(APP_SHELL_SOURCE).toContain('compact={railCompact && !narrow}');
    expect(NAV_SOURCE).toContain('label="回收站"');
    expect(NAV_SOURCE).not.toContain('label="关系图"');
    expect(APP_SHELL_SOURCE).toContain('<ExplorerTree');
    expect(APP_SHELL_SOURCE).toContain('.icon-label:focus-visible .icon-label__text');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.sidebar-inner/)).toContain('overflow: visible');
    expect(APP_SHELL_SOURCE).toContain('hidden={!narrow && railCompact}');
  });
});

describe('AppShell compact nav highlight width', () => {
  it('makes each compact nav button a fixed 48px block centred in the rail', () => {
    // Exact `.compact .navigation` rule (the negative lookahead skips the
    // `.compact .navigation :global(...)` descendant rules further down).
    const rail = cssRuleBody(APP_SHELL_SOURCE, /\.compact \.navigation(?=\s*\{)/);
    const inset = rail.match(/padding-inline:\s*([^;]+);/)?.[1]?.trim() ?? '';
    const insetPx = inset === '0' || inset === '0px' ? 0 : Number.parseFloat(inset);
    expect(Number.isNaN(insetPx)).toBe(false);
    expect(insetPx).toBe(0);

    const item = cssRuleBody(APP_SHELL_SOURCE, /\.compact \.navigation \.icon-label\b/);
    const width = item.match(/width:\s*([^;]+);/)?.[1]?.trim() ?? '';
    const widthPx = width === '48px' ? 48 : Number.parseFloat(width);
    expect(widthPx).toBe(48);
    expect(widthPx).toBeGreaterThanOrEqual(48); // ≥48px acceptance floor
    // A fixed 48px block centred in the 64px rail, not stretched to fill it.
    expect(item).toMatch(/margin-inline:\s*auto/);
    expect(item).toMatch(/justify-content:\s*center/);
    expect(item).not.toMatch(/width:\s*100%/);
  });
});

describe('AppShell left navigation', () => {
  it('provides separate home and library destinations alongside the explorer', () => {
    expect(APP_SHELL_SOURCE).toContain('<ExplorerTree');
    expect(APP_SHELL_SOURCE).toContain('onselectnote={openNoteById}');
    expect(NAV_SOURCE).toContain('label="全部笔记"');
    expect(NAV_SOURCE).toContain('label="首页"');
    expect(NAV_SOURCE).toContain('label="回收站"');
    // The graph view is temporarily not shipped in the app shell.
    expect(NAV_SOURCE).not.toContain('label="关系图"');
    // The old secondary nav set must not creep back in.
    expect(APP_SHELL_SOURCE).not.toContain("label: '收件箱'");
    expect(APP_SHELL_SOURCE).not.toContain("label: '项目'");
    expect(APP_SHELL_SOURCE).not.toContain("label: '归档'");
  });

  it('does not duplicate the navigation tabs at the top of the note list', () => {
    // The list region is the pane-inner of the list section; it renders the
    // note list and, critically, no second copy of the navigation tabs.
    const listSection = APP_SHELL_SOURCE.split('aria-label="笔记列表"')[1].split('</section>')[0];
    expect(listSection).not.toContain('<IconLabel');
    expect(listSection).not.toContain('class="navigation"');
    expect(listSection).not.toContain('role="tablist"');
  });
});

describe('AppShell note list interactions (N43 wiring)', () => {
  it('renders the shared NotesStore through NoteList instead of a local array', () => {
    expect(APP_SHELL_SOURCE).toContain('<NoteList');
    expect(APP_SHELL_SOURCE).toContain('<NoteList store={notes} onselect={openNoteById}');
    expect(APP_SHELL_SOURCE).toContain('const notes = new NotesStore()');
    expect(APP_SHELL_SOURCE).not.toContain('const notes: NoteSummary[]');
  });

  it('opens a row through the store and keeps selection in the store', () => {
    expect(APP_SHELL_SOURCE).toContain('async function openNoteById(noteId: number)');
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
    expect(APP_SHELL_SOURCE).toContain("import CreateNote from '../notetypes/CreateNote'");
    expect(APP_SHELL_SOURCE).not.toContain('NoteTypeMenu');
    expect(APP_SHELL_SOURCE).not.toContain('getNoteType');
    expect(APP_SHELL_SOURCE).not.toContain('setNoteType');
    expect(APP_SHELL_SOURCE).not.toContain('handleNoteTypeChange');
    expect(APP_SHELL_SOURCE).toContain('notes.createNote(parent, title, { activate: false })');
    // Legacy note types never open a different editor; the whiteboard stays an
    // opt-in canvas view from the actions menu.
    expect(APP_SHELL_SOURCE).not.toContain("if (noteType === 'whiteboard')");
    expect(APP_SHELL_SOURCE).toContain('enterWhiteboard');
  });

  it('opens the trash as an editor-area panel and keeps the graph out of the bundle', () => {
    expect(APP_SHELL_SOURCE).toContain('<TrashPanel');
    expect(APP_SHELL_SOURCE).toContain("viewMode === 'trash'");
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

  it('persists the open note and restores it on the next launch', () => {
    expect(APP_SHELL_SOURCE).toContain('layout.selectNote(noteId)');
    expect(APP_SHELL_SOURCE).toContain('restoreLastNote()');
    expect(APP_SHELL_SOURCE).toContain('layout.selectedNoteId');
    expect(APP_SHELL_SOURCE).toContain('layout.selectNote(null)');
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
  it('renders a collapsible token-sized aside with three tabs', () => {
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
    expect(APP_SHELL_SOURCE).toContain('onopen={openNoteById}');
    expect(APP_SHELL_SOURCE).toContain('<TagsPanelComponent');
    expect(APP_SHELL_SOURCE).toContain('onfilter={handleTagFilter}');
    // The cross-filter result is surfaced even while another tab is active.
    expect(APP_SHELL_SOURCE).toContain('function handleTagFilter(ids: number[], active = false)');
    expect(APP_SHELL_SOURCE).toContain('标签筛选 {tagFilterIds.length}');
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
    expect(APP_SHELL_SOURCE).toContain("await import('../mindmap/MindMap')");
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/links\//);
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/tags\//);
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/mindmap\//);
  });
});

/* --------------------------------------------------------------------------
 * N75 — mind-map view
 * ---------------------------------------------------------------------- */

describe('AppShell mind map view (N75)', () => {
  it('offers a toolbar entry that mirrors recycle-bin / graph styling', () => {
    // The entry now lives in the "…" menu; the menu reflects the open state.
    expect(APP_SHELL_SOURCE).toContain('mindmapOpen={mindmapOpen}');
    expect(APP_SHELL_SOURCE).toContain('onToggleMindmap={() => void toggleMindMap()}');
    // The title now also explains why a >5 MB note cannot open the map.
    expect(APP_SHELL_SOURCE).toContain("'以思维导图查看当前笔记'");
    expect(APP_SHELL_SOURCE).toContain('<EditorActionsMenu');
  });

  it('renders the map in the editor area with the open note’s Markdown', () => {
    expect(APP_SHELL_SOURCE).toContain('<MindMapComponent');
    expect(APP_SHELL_SOURCE).toContain('markdown={mindmapMarkdown}');
    // Write-back is only wired for editable (pure-outline) notes; a body note
    // opens read-only and passes no onchange.
    expect(APP_SHELL_SOURCE).toContain('onchange={mindmapReadonly ? undefined : handleMindMapChange}');
    expect(APP_SHELL_SOURCE).toContain('mindmapMarkdown = markdown');
    expect(APP_SHELL_SOURCE).toContain('{mindmapOpen ? (');
  });

  it('writes edits back through the shared document and the existing autosave', () => {
    const body = APP_SHELL_SOURCE.split('function handleMindMapChange')[1].split(
      'function closeMindMap',
    )[0];
    expect(body).toContain('editorHost.markdownToEditorDoc(markdown)');
    expect(body).toContain('currentDoc = doc');
    expect(body).toContain('autosave?.change()');
    // Never bypass the debounced autosave with a direct write.
    expect(body).not.toContain('createTauriAutosaveBackend');
    expect(body).not.toContain('invoke(');
    // A new note or panel destination ends the map session.
    expect(APP_SHELL_SOURCE).toContain('closeMindMap();');
  });
});

/* --------------------------------------------------------------------------
 * N76 hand-off — the editor's hover preview opens the linked note
 * ---------------------------------------------------------------------- */

describe('AppShell link preview hand-off (N76)', () => {
  it('passes the same open-note handler the backlinks panel uses', () => {
    expect(APP_SHELL_SOURCE).toContain(
      'onopenlink={openNoteById}',
    );
  });
});

/* --------------------------------------------------------------------------
 * N75 rework — real tag filtering + read-only mind-map guard
 * ---------------------------------------------------------------------- */

describe('AppShell real tag filtering (N75 rework)', () => {
  it('drives the shared store filter instead of only badge counts', () => {
    const body = APP_SHELL_SOURCE.split('function handleTagFilter')[1].split(
      'async function enterMindMap',
    )[0];
    expect(body).toContain('notes.setFilterNoteIds(next)');
    // An empty selection (or one covering the whole vault) clears to null.
    expect(body).toContain('coversEverything');
    expect(body).toContain('ids.length === 0 || coversEverything ? null : ids');
    // The badge is bound to the same value, so "清除筛选" removes it.
    expect(APP_SHELL_SOURCE).toContain('{tagFilterIds !== null && (');
    expect(APP_SHELL_SOURCE).toContain('标签筛选 {tagFilterIds.length}');
  });

  it('keeps list filtering in the shared store, not a local array copy', () => {
    expect(APP_SHELL_SOURCE).toContain('<NoteList store={notes}');
  });
});

describe('AppShell read-only mind map guard (N75 rework)', () => {
  it('detects body content lazily and opens the map read-only with a notice', () => {
    expect(APP_SHELL_SOURCE).toContain("await import('../mindmap/fromNote')");
    expect(APP_SHELL_SOURCE).toContain('hasBodyBeyondHeadings(markdown)');
    expect(APP_SHELL_SOURCE).toContain('mindmapReadonly');
    expect(APP_SHELL_SOURCE).toContain('这篇笔记含正文，导图仅用于查看大纲，编辑请在正文中进行');
    // The map gets the readonly flag; onchange is withheld in that mode.
    expect(APP_SHELL_SOURCE).toContain('readonly={mindmapReadonly}');
    expect(APP_SHELL_SOURCE).toContain('onchange={mindmapReadonly ? undefined : handleMindMapChange}');
  });

  it('blocks entering the map for >5 MB notes and disables the button', () => {
    const enter = APP_SHELL_SOURCE.split('async function enterMindMap')[1].split(
      'function exitMindMap',
    )[0];
    expect(enter).toContain("largeDocLevel === 'huge'");
    expect(enter).toContain('无法打开思维导图');
    expect(APP_SHELL_SOURCE).toContain("mindmapDisabled={!mindmapOpen && huge}");
    expect(APP_SHELL_SOURCE).toContain('笔记超过 5 MB');
  });

  it('flushes pending edits when leaving the map', () => {
    const exit = APP_SHELL_SOURCE.split('function exitMindMap')[1].split(
      'async function toggleMindMap',
    )[0];
    expect(exit).toContain('void autosave?.flush()');
  });
});

/* --------------------------------------------------------------------------
 * N23 — full-text search entry + panel hand-off
 * ---------------------------------------------------------------------- */

describe('AppShell full-text search entry (N23)', () => {
  it('adds a sidebar entry and a Ctrl+Shift+F shortcut', () => {
    expect(NAV_SOURCE).toContain('label="搜索"');
    expect(NAV_SOURCE).toContain('icon="search"');
    expect(NAV_SOURCE).toContain('onClick={openSearch}');
    expect(APP_SHELL_SOURCE).toContain("event.code === 'KeyF'");
    expect(APP_SHELL_SOURCE).toContain('event.shiftKey');
    expect(APP_SHELL_SOURCE).toContain('async function openSearch()');
  });

  it('loads the panel on demand, never from the first-paint chunk', () => {
    expect(APP_SHELL_SOURCE).toContain("await import('../search/SearchPanel')");
    expect(APP_SHELL_SOURCE).toContain('function ensureSearchPanel');
    expect(APP_SHELL_SOURCE).toContain('<SearchPanelComponent');
    // No static import of any search module in the shell.
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/search\//);
  });

  it('opens a hit in the editor and tries to locate the matched block', () => {
    expect(APP_SHELL_SOURCE).toContain('function handleSearchOpen');
    expect(APP_SHELL_SOURCE).toContain('await openNoteById(hit.node_id)');
    expect(APP_SHELL_SOURCE).toContain("hit.matched === 'body'");
    expect(APP_SHELL_SOURCE).toContain('function locateSearchHit');
    expect(APP_SHELL_SOURCE).toContain('onopen={handleSearchOpen}');
    expect(APP_SHELL_SOURCE).toContain('onclose={closeSearch}');
  });

  it('locates the real highlighted term, not the first bracket pair', () => {
    // Regression: `/\[([^\]]+)\]/` grabbed `link` from `see [link](url)` or `0`
    // from `array[0]`. The needle now comes from the escaping-aware helper, so
    // only genuine highlights are considered.
    const fn = APP_SHELL_SOURCE.split('function locateSearchHit')[1].split('async function newNote')[0];
    expect(fn).toContain("import('../search/searchLogic')");
    expect(fn).toContain('snippetNeedle');
    expect(fn).not.toContain('/\\[([^\\]]+)\\]/');
  });

  it('finds the needle across split text nodes and scrolls with a Range', () => {
    const fn = APP_SHELL_SOURCE.split('function locateSearchHit')[1].split('async function newNote')[0];
    expect(fn).toContain('createTreeWalker');
    expect(fn).toContain('indexOf');
    expect(fn).toContain('createRange');
    expect(fn).toContain('scrollIntoView');
  });
});

/* --------------------------------------------------------------------------
 * N23 rework — Esc close returns focus to where it came from
 * ---------------------------------------------------------------------- */

describe('AppShell search focus return (N23 rework)', () => {
  it('saves the focused element before opening and restores it on close', () => {
    expect(APP_SHELL_SOURCE).toContain('searchReturnFocus');
    expect(APP_SHELL_SOURCE).toContain('document.activeElement');
    expect(APP_SHELL_SOURCE).toContain('function closeSearch');
    const close = APP_SHELL_SOURCE.split('function closeSearch')[1].split('async function')[0];
    expect(close).toContain('.focus()');
  });

  it('captures the previously focused element inside openSearch', () => {
    const open = APP_SHELL_SOURCE.split('async function openSearch')[1].split(
      'async function handleSearchOpen',
    )[0];
    expect(open).toContain('document.activeElement');
    expect(open).toContain('searchReturnFocus');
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
    '{lazyError &&',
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
