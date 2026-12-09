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
  SIDEBAR_COMPACT_WIDTH,
  SIDEBAR_COMPACT_BREAKPOINT,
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

function readShellSource(file = 'AppShell.svelte'): string {
  const relativePath = `src/lib/features/shell/${file}`;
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
  it('keeps list/editor collapse keyboard accessible without toolbar toggle buttons', () => {
    expect(APP_SHELL_SOURCE).not.toContain('<button');
    expect(APP_SHELL_SOURCE).toContain('<MenuButton');
    expect(APP_SHELL_SOURCE).toContain('event.ctrlKey');
    expect(APP_SHELL_SOURCE).toContain('event.altKey');
    expect(APP_SHELL_SOURCE).toContain("event.code === 'KeyL'");
    expect(APP_SHELL_SOURCE).toContain("event.code === 'KeyE'");
    expect(APP_SHELL_SOURCE).toContain('layout.toggleEditor()');
    expect(APP_SHELL_SOURCE).toContain('layout.toggleList()');
    expect(APP_SHELL_SOURCE).toContain('aria-keyshortcuts="Control+Alt+E"');
    expect(APP_SHELL_SOURCE).toContain('aria-keyshortcuts="Control+Alt+L"');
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

/* N41 replaces N3's zero-width sidebar with an interactive 64px rail.
 * Legacy sidebar box contributors still need explicit resets. */

/** Return the declaration block body of the first rule whose selector matches. */
function cssRuleBody(source: string, selector: RegExp): string {
  const match = source.match(new RegExp(`${selector.source}[^{]*\\{([^}]*)\\}`));
  if (!match) {
    throw new Error(`Could not find CSS rule matching ${selector}`);
  }
  return match[1];
}

describe('AppShell compact sidebar contract', () => {
  it('keeps the rail visible, accessible and exactly 64px wide', () => {
    const aside = openingTag(APP_SHELL_SOURCE, 'aside');
    expect(aside).toContain('class:compact={layout.sidebarCompact}');
    expect(aside).toContain('layout.visibleSidebarWidth');
    expect(aside).not.toContain('inert');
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
    const menu = readShellSource('MenuButton.svelte');
    expect(menu).toContain('type="button"');
    expect(menu).toContain('aria-expanded={expanded}');
    expect(menu).toContain('aria-controls={controls}');
    expect(menu).toContain('ICONS.menu.paths');
    expect(menu).toContain('aria-hidden="true"');
    expect(APP_SHELL_SOURCE).toContain('expanded={!layout.sidebarCompact}');
    expect(APP_SHELL_SOURCE).toContain('onclick={() => layout.toggleSidebar()}');
  });

  it('reuses IconLabel for clickable navigation and unclipped hover/focus labels', () => {
    expect(APP_SHELL_SOURCE).toContain('<IconLabel');
    expect(APP_SHELL_SOURCE).toContain('compact={layout.sidebarCompact}');
    expect(APP_SHELL_SOURCE).toContain('onclick={() => (activeNavigation = item.label)}');
    expect(APP_SHELL_SOURCE).toContain('{@render sidebar(layout.sidebarCompact)}');
    expect(APP_SHELL_SOURCE).toContain('.icon-label:focus-visible .icon-label__text');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.sidebar-inner/)).toContain('overflow: visible');
    expect(APP_SHELL_SOURCE).toContain('{#if !layout.sidebarCompact}');
  });

  it('aligns shell chrome on shared token spacing and navigation row heights', () => {
    expect(APP_SHELL_SOURCE).toContain('--shell-inset: var(--space-4)');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.navigation\s/)).toContain('gap: var(--space-2)');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.navigation :global\(\.icon-label\)/))
      .toContain('min-height: var(--control-height-lg)');
    expect(APP_SHELL_SOURCE).toContain('padding-inline: var(--shell-inset)');
    expect(APP_SHELL_SOURCE).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
  });
});

describe('compact layout persistence and responsive adaptation', () => {
  it('remembers the expanded width and restores a legacy collapsed preference as a rail', () => {
    const storage = createStorage({
      [LAYOUT_STORAGE_KEY]: JSON.stringify({ sidebarWidth: 272, sidebarCollapsed: true }),
    });
    const store = new LayoutStore(storage);
    expect(store.visibleSidebarWidth).toBe(SIDEBAR_COMPACT_WIDTH);
    expect(store.sidebarWidth).toBe(272);
    store.toggleSidebar();
    expect(store.visibleSidebarWidth).toBe(272);
    store.toggleSidebar();
    expect(new LayoutStore(storage).visibleSidebarWidth).toBe(64);
    expect(readLayout(storage).sidebarWidth).toBe(272);
  });

  it('automatically compacts narrow windows without persisting over the user preference', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    store.setSidebarWidth(264);
    storage.setItem.mockClear();
    store.setViewportWidth(SIDEBAR_COMPACT_BREAKPOINT - 1);
    expect(store.sidebarCompact).toBe(true);
    expect(store.sidebarCollapsed).toBe(false);
    expect(store.visibleSidebarWidth).toBe(64);
    store.setListWidth(320);
    expect(readLayout(storage).sidebarCollapsed).toBe(false);
    store.setViewportWidth(SIDEBAR_COMPACT_BREAKPOINT);
    expect(store.visibleSidebarWidth).toBe(264);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });

  it('keeps an explicit compact preference after growing the window', () => {
    const store = new LayoutStore(createStorage());
    store.setSidebarCollapsed(true);
    store.setViewportWidth(640);
    store.setViewportWidth(1280);
    expect(store.sidebarCompact).toBe(true);
  });

  it('allows the menu to expand an automatically compacted rail in a narrow window', () => {
    const storage = createStorage();
    const store = new LayoutStore(storage);
    store.setViewportWidth(640);
    store.toggleSidebar();
    expect(store.sidebarCompact).toBe(false);
    expect(readLayout(storage).sidebarCollapsed).toBe(false);
    store.setViewportWidth(650);
    expect(store.sidebarCompact).toBe(false);
    store.setViewportWidth(1280);
    store.setViewportWidth(640);
    expect(store.sidebarCompact).toBe(true);
  });
});

