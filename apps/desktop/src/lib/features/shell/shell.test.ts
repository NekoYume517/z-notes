import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_LAYOUT,
  LAYOUT_STORAGE_KEY,
  LIST_DEFAULT_WIDTH,
  LIST_MAX_WIDTH,
  LIST_MIN_WIDTH,
  LayoutStore,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  WIDTH_STEP,
  clamp,
  clampListWidth,
  clampSidebarWidth,
  normalizeLayout,
  parseLayout,
  readLayout,
  serializeLayout,
  stepWidth,
  writeLayout,
  type LayoutStorage,
  type LayoutState,
} from '../../stores/layout.svelte';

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
      sidebarCollapsed: true,
      listCollapsed: 'yes',
    });
    expect(result.sidebarWidth).toBe(SIDEBAR_MAX_WIDTH);
    expect(result.listWidth).toBe(LIST_MIN_WIDTH);
    expect(result.sidebarCollapsed).toBe(true);
    expect(result.listCollapsed).toBe(false);
  });

  it('returns defaults for non-object input', () => {
    expect(normalizeLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout('nope')).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout(42)).toEqual(DEFAULT_LAYOUT);
  });
});

describe('parse / serialize', () => {
  it('round-trips a layout through serialization', () => {
    const state = layout({ sidebarWidth: 300, listWidth: 360, listCollapsed: true });
    expect(parseLayout(serializeLayout(state))).toEqual(state);
  });

  it('falls back to defaults for null or corrupt payloads', () => {
    expect(parseLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('{ not json')).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('')).toEqual(DEFAULT_LAYOUT);
  });

  it('serializes only the persisted fields', () => {
    const parsed = JSON.parse(serializeLayout(layout()));
    expect(Object.keys(parsed).sort()).toEqual(
      ['editorCollapsed', 'listCollapsed', 'listWidth', 'sidebarCollapsed', 'sidebarWidth'].sort(),
    );
  });
});

describe('readLayout / writeLayout', () => {
  it('writes under the documented key and reads it back', () => {
    const storage = createStorage();
    const state = layout({ sidebarWidth: 300, sidebarCollapsed: true });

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
        sidebarCollapsed: true,
        listCollapsed: false,
      }),
    });

    const store = new LayoutStore(storage);
    expect(store.sidebarWidth).toBe(300);
    expect(store.listWidth).toBe(380);
    expect(store.sidebarCollapsed).toBe(true);
    expect(store.listCollapsed).toBe(false);
  });

  it('persists a full round-trip across instances', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);

    store.setSidebarWidth(300);
    store.setListWidth(400);
    store.setSidebarCollapsed(true);

    const restored = new LayoutStore(storage);
    expect(restored.snapshot()).toEqual({
      sidebarWidth: 300,
      listWidth: 400,
      sidebarCollapsed: true,
      listCollapsed: false,
      editorCollapsed: false,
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
    expect(store.sidebarCollapsed).toBe(true);
    expect(store.listCollapsed).toBe(true);
    expect(store.sidebarWidth).toBe(260);
    expect(store.listWidth).toBe(320);

    const restored = new LayoutStore(storage);
    expect(restored.sidebarCollapsed).toBe(true);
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
    }).not.toThrow();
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

    expect(store.sidebarCollapsed).toBe(true);
    expect(store.listCollapsed).toBe(true);
    expect(store.editorCollapsed).toBe(true);
    // Collapsing keeps each column's remembered width.
    expect(store.sidebarWidth).toBe(260);
    expect(store.listWidth).toBe(320);

    const restored = new LayoutStore(storage);
    expect(restored.snapshot()).toEqual({
      sidebarWidth: 260,
      listWidth: 320,
      sidebarCollapsed: true,
      listCollapsed: true,
      editorCollapsed: true,
    });

    // Expanding only the editor leaves the other two columns collapsed.
    restored.toggleEditor();
    expect(restored.editorCollapsed).toBe(false);
    expect(restored.sidebarCollapsed).toBe(true);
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
 * shell here (that mismatch needs bundler config outside this task's scope).
 * Instead we assert the structural contract of AppShell.svelte directly from
 * source, the same file-reading approach theme.test.ts uses. A native <button>
 * is inherently keyboard reachable (it sits in the tab order), and the editor
 * pane is wired to inert + aria-hidden + the list-fills modifier.
 * ---------------------------------------------------------------------- */

function readShellSource(): string {
  const relativePath = 'src/lib/features/shell/AppShell.svelte';
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate AppShell.svelte for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const APP_SHELL_SOURCE = readShellSource();

/** Return the opening-tag text of an element by its tag name (first match). */
function openingTag(source: string, tag: string): string {
  const [, afterOpen] = source.split(`<${tag}`);
  return afterOpen.split('>')[0];
}

describe('AppShell editor toggle markup', () => {
  it('provides the editor toggle as a third native button that flips aria-pressed', () => {
    // Split on <button so each chunk is one toolbar control. A native button is
    // focusable with Tab by default, so this is the keyboard-reachable entry.
    const buttons = APP_SHELL_SOURCE.split('<button').slice(1);
    expect(buttons).toHaveLength(3);

    const editorToggle = buttons.find((chunk) => chunk.includes('layout.toggleEditor()'));
    expect(editorToggle).toBeDefined();
    expect(editorToggle).toContain('type="button"');
    expect(editorToggle).toContain('aria-pressed={!layout.editorCollapsed}');
    expect(editorToggle).toContain('onclick={() => layout.toggleEditor()}');
    expect(editorToggle).toContain('aria-label={layout.editorCollapsed ? \'展开编辑器\' : \'折叠编辑器\'}');
  });

  it('marks the editor pane inert + aria-hidden when collapsed', () => {
    const editorTag = openingTag(APP_SHELL_SOURCE, 'main');
    expect(editorTag).toContain('class:collapsed={layout.editorCollapsed}');
    expect(editorTag).toContain('aria-hidden={layout.editorCollapsed}');
    expect(editorTag).toContain('inert={layout.editorCollapsed}');
  });

  it('lets the note list fill the freed space only while the editor is collapsed', () => {
    const listTag = openingTag(APP_SHELL_SOURCE, 'section');
    expect(listTag).toContain('class:fill={layout.editorCollapsed && !layout.listCollapsed}');
  });
});

/* --------------------------------------------------------------------------
 * Sidebar collapse must reduce the pane to a true zero width.
 *
 * The legacy global stylesheet (src/app.css) still defines a bare `.sidebar`
 * with `padding: 16px 12px` and a 1px right border. Under border-box sizing a
 * `width: 0` sidebar is therefore floored at 25px (12 + 12 padding + 1 border).
 * The shell therefore needs a more specific `.pane.sidebar.collapsed` rule that
 * zeroes padding and the right border, otherwise the collapsed sidebar leaves a
 * 25px vertical sliver. These assertions lock that contract into the source.
 * ---------------------------------------------------------------------- */

/** Return the declaration block body of the first rule whose selector matches. */
function cssRuleBody(source: string, selector: RegExp): string {
  const match = source.match(new RegExp(`${selector.source}[^{]*\\{([^}]*)\\}`));
  if (!match) {
    throw new Error(`Could not find CSS rule matching ${selector}`);
  }
  return match[1];
}

describe('AppShell sidebar collapse zeroes its box', () => {
  it('declares a sidebar collapsed class selector in the component styles', () => {
    // The collapse modifier is bound on the aside and styled by a dedicated rule.
    expect(APP_SHELL_SOURCE).toMatch(/class:collapsed=\{layout\.sidebarCollapsed\}/);
    expect(APP_SHELL_SOURCE).toMatch(/\.sidebar\.collapsed/);
  });

  it('zeroes the padding and right border that the legacy .sidebar rule adds', () => {
    const body = cssRuleBody(APP_SHELL_SOURCE, /\.pane\.sidebar\.collapsed/);

    // padding-inline/padding-block flatten the legacy `padding: 16px 12px`.
    expect(body).toMatch(/padding-inline:\s*0/);
    expect(body).toMatch(/padding-block:\s*0/);
    // border-right-width zeroes the legacy `border-right: 1px solid`.
    expect(body).toMatch(/border-right-width:\s*0/);
  });

  it('pins width, min-width and opacity so the collapsed pane measures zero', () => {
    const body = cssRuleBody(APP_SHELL_SOURCE, /\.pane\.sidebar\.collapsed/);
    expect(body).toMatch(/width:\s*0/);
    expect(body).toMatch(/min-width:\s*0/);
    expect(body).toMatch(/opacity:\s*0/);
  });
});

