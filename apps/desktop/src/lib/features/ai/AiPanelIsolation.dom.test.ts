import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import {
  AI_DEFAULT_WIDTH,
  AI_MAX_WIDTH,
  AI_MIN_WIDTH,
  LAYOUT_STORAGE_KEY,
  LayoutStore,
  normalizeLayout,
  type LayoutStorage,
} from '../../stores/layout';
import { AiPanelStore } from './aiPanelStore';
import { AiToggleButton } from './AiToggleButton';
import { AiDock } from './AiDock';

vi.mock('./AiPanel', async () => {
  const React = await import('react');
  return {
    default: (props: { open?: boolean }) =>
      React.createElement('div', {
        'data-testid': 'fake-ai-panel',
        'data-open': String(props.open === true),
      }),
  };
});

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function memoryStorage(initial: Record<string, string> = {}): LayoutStorage & {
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

describe('AI panel store isolation', () => {
  it('keeps the panel visible after closing and notifies once per toggle', () => {
    const store = new AiPanelStore();
    const listener = vi.fn();
    store.subscribe(listener);
    expect(store.open).toBe(false);
    expect(store.visible).toBe(false);

    store.toggle();
    expect(store.open).toBe(true);
    expect(store.visible).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    store.close();
    expect(store.open).toBe(false);
    expect(store.visible).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);

    // Closing again is a no-op.
    store.close();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('toggling the AI column does not re-render its parent (AppShell/editor tree)', async () => {
    const store = new AiPanelStore();
    const layout = new LayoutStore(memoryStorage());
    let parentRenders = 0;
    const getNoteMarkdown = () => null;
    const onOpenSettings = () => {};
    const onNotesMutated = () => {};
    function Parent() {
      parentRenders += 1;
      return createElement(
        'div',
        null,
        createElement(AiToggleButton, { store }),
        createElement(AiDock, {
          store,
          layout,
          maxWidth: AI_MAX_WIDTH,
          activeNoteId: null,
          activeNoteTitle: '',
          getNoteMarkdown,
          onOpenSettings,
          onNotesMutated,
          revision: 0,
        }),
      );
    }
    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    flushSync(() => root.render(createElement(Parent)));
    mounted.push({
      target,
      destroy: () => {
        root.unmount();
        target.remove();
      },
    });

    expect(parentRenders).toBe(1);
    // Default closed: neither the column nor its resize splitter is mounted.
    expect(target.querySelector('.ai-sheet')).toBeNull();
    expect(target.querySelector('[role="separator"]')).toBeNull();

    const toggle = target.querySelector<HTMLButtonElement>('button[aria-label="AI 助手"]')!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    flushSync(() => toggle.click());
    expect(parentRenders).toBe(1);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    const sheet = target.querySelector<HTMLElement>('.ai-sheet')!;
    expect(sheet.classList.contains('open')).toBe(true);
    expect(sheet.getAttribute('aria-hidden')).toBe('false');
    expect(sheet.style.width).toBe(`${AI_DEFAULT_WIDTH}px`);
    const divider = target.querySelector<HTMLElement>('[role="separator"]')!;
    expect(divider.getAttribute('aria-label')).toBe('调整 AI 助手宽度');
    expect(divider.getAttribute('aria-valuemin')).toBe(String(AI_MIN_WIDTH));
    expect(divider.getAttribute('aria-valuemax')).toBe(String(AI_MAX_WIDTH));
    expect(divider.getAttribute('aria-valuenow')).toBe(String(AI_DEFAULT_WIDTH));
    // The splitter sits before the docked column in DOM order (its left edge).
    expect(divider.nextElementSibling).toBe(sheet);
    await vi.waitFor(() => expect(target.querySelector('[data-testid="fake-ai-panel"]')).not.toBeNull());
    expect(target.querySelector('[data-testid="fake-ai-panel"]')?.getAttribute('data-open')).toBe('true');

    // Closing keeps the panel mounted (conversations survive) and still does
    // not touch the parent.
    flushSync(() => toggle.click());
    expect(parentRenders).toBe(1);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    const closed = target.querySelector<HTMLElement>('.ai-sheet')!;
    expect(closed.classList.contains('open')).toBe(false);
    expect(closed.getAttribute('aria-hidden')).toBe('true');
    expect(target.querySelector('[role="separator"]')).toBeNull();
    expect(target.querySelector('[data-testid="fake-ai-panel"]')?.getAttribute('data-open')).toBe('false');

    // Reopening reuses the already-loaded chunk without remounting the dock.
    flushSync(() => toggle.click());
    expect(parentRenders).toBe(1);
    expect(target.querySelector('[data-testid="fake-ai-panel"]')?.getAttribute('data-open')).toBe('true');
  });
});

describe('docked AI column resize', () => {
  it('drags from the left edge, inverts keyboard arrows and persists the width', () => {
    const storage = memoryStorage();
    const store = new AiPanelStore();
    const layout = new LayoutStore(storage);
    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    mounted.push({
      target,
      destroy: () => {
        root.unmount();
        target.remove();
      },
    });
    const render = () =>
      flushSync(() =>
        root.render(
          createElement(AiDock, {
            store,
            layout,
            maxWidth: AI_MAX_WIDTH,
            activeNoteId: null,
            activeNoteTitle: '',
            getNoteMarkdown: () => null,
            onOpenSettings: () => {},
            onNotesMutated: () => {},
            revision: 0,
          }),
        ),
      );
    render();
    store.setOpen(true);
    render();

    const sheet = target.querySelector<HTMLElement>('.ai-sheet')!;
    const divider = target.querySelector<HTMLElement>('[role="separator"]')!;
    expect(sheet.style.width).toBe(`${AI_DEFAULT_WIDTH}px`);

    // Pointer drag: dragging the left edge 40px to the LEFT grows the column.
    divider.setPointerCapture = vi.fn();
    function pointer(type: string, clientX: number) {
      flushSync(() => {
        const event = new MouseEvent(type, { clientX, bubbles: true });
        Object.defineProperty(event, 'pointerId', { value: 1 });
        divider.dispatchEvent(event);
      });
    }
    pointer('pointerdown', 500);
    pointer('pointermove', 460);
    expect(layout.aiWidth).toBe(AI_DEFAULT_WIDTH + 40);
    expect(sheet.style.width).toBe(`${AI_DEFAULT_WIDTH + 40}px`);
    expect(sheet.classList.contains('dragging')).toBe(true);
    // Transient drag frames do not write storage.
    expect(storage.data.has(LAYOUT_STORAGE_KEY)).toBe(false);
    pointer('pointerup', 460);
    expect(sheet.classList.contains('dragging')).toBe(false);
    expect(JSON.parse(storage.data.get(LAYOUT_STORAGE_KEY)!).aiWidth).toBe(AI_DEFAULT_WIDTH + 40);

    // Dragging right shrinks; the width clamps at the minimum.
    pointer('pointerdown', 500);
    pointer('pointermove', 900);
    pointer('pointerup', 900);
    expect(layout.aiWidth).toBe(AI_MIN_WIDTH);
    expect(sheet.style.width).toBe(`${AI_MIN_WIDTH}px`);

    // Keyboard: ArrowLeft widens a right-hand pane, ArrowRight shrinks it.
    flushSync(() => {
      divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(layout.aiWidth).toBe(AI_MIN_WIDTH + 16);
    flushSync(() => {
      divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(layout.aiWidth).toBe(AI_MIN_WIDTH);
    flushSync(() => {
      divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(layout.aiWidth).toBe(AI_MAX_WIDTH);
    flushSync(() => {
      divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(layout.aiWidth).toBe(AI_MIN_WIDTH);

    // Persisted width is restored by a fresh LayoutStore.
    layout.setAiWidth(420);
    expect(new LayoutStore(storage).aiWidth).toBe(420);
  });

  it('clamps the rendered width to the viewport bound without overwriting the stored width', () => {
    const storage = memoryStorage({ [LAYOUT_STORAGE_KEY]: JSON.stringify({ aiWidth: 560 }) });
    const layout = new LayoutStore(storage);
    const store = new AiPanelStore();
    store.setOpen(true);
    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    mounted.push({
      target,
      destroy: () => {
        root.unmount();
        target.remove();
      },
    });
    flushSync(() =>
      root.render(
        createElement(AiDock, {
          store,
          layout,
          maxWidth: 400,
          activeNoteId: null,
          activeNoteTitle: '',
          getNoteMarkdown: () => null,
          onOpenSettings: () => {},
          onNotesMutated: () => {},
          revision: 0,
        }),
      ),
    );
    const sheet = target.querySelector<HTMLElement>('.ai-sheet')!;
    const divider = target.querySelector<HTMLElement>('[role="separator"]')!;
    expect(sheet.style.width).toBe('400px');
    expect(divider.getAttribute('aria-valuemax')).toBe('400');
    expect(divider.getAttribute('aria-valuenow')).toBe('400');
    expect(layout.aiWidth).toBe(560);
  });

  it('keeps the docked column open across layout-store changes and defaults to closed', () => {
    const layout = new LayoutStore(memoryStorage());
    const store = new AiPanelStore();
    expect(store.open).toBe(false);
    expect(layout.aiWidth).toBe(AI_DEFAULT_WIDTH);
    store.toggle();
    // Other layout updates (rail/content width, viewport) leave the AI column
    // open; only the top-right toggle or its own close button closes it.
    layout.setListWidth(240);
    layout.setSidebarWidth(320);
    layout.setViewportWidth(1000);
    expect(store.open).toBe(true);
    expect(store.visible).toBe(true);
  });
});

describe('AI width layout state', () => {
  it('clamps and normalizes the persisted aiWidth', () => {
    expect(normalizeLayout({}).aiWidth).toBe(AI_DEFAULT_WIDTH);
    expect(normalizeLayout({ aiWidth: 1 }).aiWidth).toBe(AI_MIN_WIDTH);
    expect(normalizeLayout({ aiWidth: 9999 }).aiWidth).toBe(AI_MAX_WIDTH);
    expect(normalizeLayout({ aiWidth: 'nope' }).aiWidth).toBe(AI_DEFAULT_WIDTH);
  });

  it('clamps LayoutStore.setAiWidth and persists only on commit', () => {
    const storage = memoryStorage();
    const store = new LayoutStore(storage);
    store.setAiWidth(123, { persist: false });
    expect(store.aiWidth).toBe(AI_MIN_WIDTH);
    expect(storage.data.has(LAYOUT_STORAGE_KEY)).toBe(false);
    store.setAiWidth(9999, { persist: true });
    expect(store.aiWidth).toBe(AI_MAX_WIDTH);
    expect(JSON.parse(storage.data.get(LAYOUT_STORAGE_KEY)!).aiWidth).toBe(AI_MAX_WIDTH);
    store.reset();
    expect(store.aiWidth).toBe(AI_DEFAULT_WIDTH);
  });
});

describe('AiPanel streaming render isolation', () => {
  it('memoizes messages and tool cards so token deltas only re-render the active part', () => {
    const source = readFileSync(resolve(__dirname, 'AiPanel.tsx'), 'utf8');
    expect(source).toContain('memo(function AiToolCard');
    expect(source).toContain('memo(function AiPartView');
    expect(source).toContain('memo(function AssistantMessageView');
    expect(source).toContain('memo(function UserMessageView');
    expect(source).not.toContain('function renderPart(');
  });
});
