import { createElement, Fragment, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import WorkspaceNav, { type WorkspaceTab } from './WorkspaceNav';
import { Splitter } from './PaneControls';

const cleanupFns: Array<() => void> = [];

afterEach(() => {
  while (cleanupFns.length) cleanupFns.pop()?.();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

interface HostOptions {
  initialExpanded?: boolean;
  tab?: WorkspaceTab;
  width?: number;
  dragging?: boolean;
}

interface Harness {
  target: HTMLElement;
  nav: () => HTMLElement;
  toggle: () => HTMLButtonElement;
  tab: (id: WorkspaceTab) => HTMLButtonElement;
  quick: () => HTMLButtonElement;
  select: ReturnType<typeof vi.fn>;
  quickNew: ReturnType<typeof vi.fn>;
  toggleSpy: ReturnType<typeof vi.fn>;
  destroy: () => void;
}

function mountHost(options: HostOptions = {}): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const select = vi.fn();
  const quickNew = vi.fn();
  const toggleSpy = vi.fn();
  const { initialExpanded = false, tab = 'home', width = 240, dragging = false } = options;

  function Host() {
    const [expanded, setExpanded] = useState(initialExpanded);
    return createElement(WorkspaceNav, {
      tab,
      onselect: select,
      onquicknew: quickNew,
      expanded,
      ontoggle: () => {
        toggleSpy();
        setExpanded((value) => !value);
      },
      railwidth: width,
      dragging,
    });
  }

  const root = createRoot(target);
  flushSync(() => root.render(createElement(Host)));
  let destroyed = false;
  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    flushSync(() => root.unmount());
    target.remove();
  };
  cleanupFns.push(destroy);
  const nav = () => target.querySelector<HTMLElement>('.workspace-rail')!;
  return {
    target,
    nav,
    toggle: () => nav().querySelector<HTMLButtonElement>('.rail-toggle')!,
    tab: (id) => nav().querySelector<HTMLButtonElement>(`[data-tab="${id}"]`)!,
    quick: () => nav().querySelector<HTMLButtonElement>('[data-action="quick-new"]')!,
    select,
    quickNew,
    toggleSpy,
    destroy,
  };
}

function mockRect(
  element: HTMLElement,
  rect: { left?: number; right: number; top: number; height: number },
): void {
  const left = rect.left ?? 0;
  const full = {
    left,
    right: rect.right,
    top: rect.top,
    bottom: rect.top + rect.height,
    width: rect.right - left,
    height: rect.height,
    x: left,
    y: rect.top,
    toJSON: () => ({}),
  } as DOMRect;
  element.getBoundingClientRect = () => full;
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Hover a control the way a real pointer does (React defers mouseover work a tick). */
async function hoverIn(element: HTMLElement): Promise<void> {
  element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: null }));
  await tick();
  flushSync(() => {});
}

async function hoverOut(element: HTMLElement): Promise<void> {
  element.dispatchEvent(
    new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
  );
  await tick();
  flushSync(() => {});
}

function tooltip(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.rail-tooltip');
}

describe('WorkspaceNav dual-form rail', () => {
  it('renders the compact icon rail by default and keeps hidden labels in the DOM', () => {
    const h = mountHost();
    const nav = h.nav();
    expect(nav.classList.contains('expanded')).toBe(false);
    expect(nav.classList.contains('dragging')).toBe(false);
    expect(nav.getAttribute('data-expanded')).toBe('false');
    expect(nav.style.width).toBe('');

    const toggle = h.toggle();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('展开功能栏');
    expect(toggle.getAttribute('title')).toBeNull();
    expect(toggle.querySelector('svg path')?.getAttribute('d')).toBe('M4 6h16M4 12h16M4 18h16');
    expect(toggle.querySelector('span')?.textContent).toBe('收起文字');

    const labels = Array.from(nav.querySelectorAll('.rail-tab > span')).map(
      (span) => span.textContent,
    );
    expect(labels).toEqual(['快速新建', '首页', '浏览', '搜索', '回收站', '设置']);
    for (const button of nav.querySelectorAll<HTMLButtonElement>('.rail-tab')) {
      expect(button.getAttribute('aria-label')).toBeTruthy();
      expect(button.getAttribute('title')).toBeNull();
    }
  });

  it('toggles between the compact and expanded strip forms through the controlled props', () => {
    const h = mountHost();
    flushSync(() => h.toggle().click());

    expect(h.toggleSpy).toHaveBeenCalledTimes(1);
    expect(h.nav().classList.contains('expanded')).toBe(true);
    expect(h.nav().getAttribute('data-expanded')).toBe('true');
    expect(h.nav().style.width).toBe('240px');
    expect(h.toggle().getAttribute('aria-expanded')).toBe('true');
    expect(h.toggle().getAttribute('aria-label')).toBe('收起文字');
    expect(h.toggle().querySelector('span')?.textContent).toBe('收起文字');

    flushSync(() => h.toggle().click());
    expect(h.toggleSpy).toHaveBeenCalledTimes(2);
    expect(h.nav().classList.contains('expanded')).toBe(false);
    expect(h.nav().getAttribute('data-expanded')).toBe('false');
    expect(h.nav().style.width).toBe('');
    expect(h.toggle().getAttribute('aria-expanded')).toBe('false');
    expect(h.toggle().getAttribute('aria-label')).toBe('展开功能栏');
  });

  it('applies the expanded rail width and dragging class only while expanded', () => {
    const expanded = mountHost({ initialExpanded: true, width: 320, dragging: true });
    expect(expanded.nav().classList.contains('expanded')).toBe(true);
    expect(expanded.nav().classList.contains('dragging')).toBe(true);
    expect(expanded.nav().style.width).toBe('320px');
    expanded.destroy();

    const compact = mountHost({ width: 320 });
    expect(compact.nav().style.width).toBe('');
    expect(compact.nav().classList.contains('dragging')).toBe(false);
  });

  it('shows a floating tooltip to the right of a tab on hover/focus in compact form', async () => {
    const h = mountHost();
    const browse = h.tab('browse');
    mockRect(browse, { left: 8, right: 80, top: 100, height: 58 });

    await hoverIn(browse);
    const shown = tooltip();
    expect(shown).not.toBeNull();
    expect(shown!.getAttribute('role')).toBe('tooltip');
    expect(shown!.textContent).toBe('浏览');
    expect(shown!.parentElement).toBe(document.body);
    expect(h.nav().contains(shown)).toBe(false);
    expect(shown!.style.left).toBe('90px');
    expect(shown!.style.top).toBe('129px');

    await hoverOut(browse);
    expect(tooltip()).toBeNull();

    // Keyboard focus reveals the label too, and blur hides it.
    mockRect(browse, { right: 80, top: 100, height: 58 });
    flushSync(() => browse.focus());
    expect(tooltip()?.textContent).toBe('浏览');
    flushSync(() => browse.blur());
    expect(tooltip()).toBeNull();
  });

  it('keeps tooltips compact-only: the expanded strip shows every label inline', async () => {
    const h = mountHost();
    const toggle = h.toggle();
    mockRect(toggle, { left: 10, right: 40, top: 12, height: 30 });

    await hoverIn(toggle);
    expect(tooltip()?.textContent).toBe('展开功能栏');

    // Clicking the toggle clears the old tooltip and expands the rail.
    flushSync(() => toggle.click());
    expect(tooltip()).toBeNull();
    expect(h.nav().classList.contains('expanded')).toBe(true);

    await hoverOut(toggle);
    await hoverIn(toggle);
    expect(tooltip()).toBeNull();

    // Labels are visible in the expanded strip, so tab hover/focus stays quiet.
    const browse = h.tab('browse');
    mockRect(browse, { right: 200, top: 100, height: 46 });
    await hoverIn(browse);
    expect(tooltip()).toBeNull();
    flushSync(() => browse.focus());
    expect(tooltip()).toBeNull();
    flushSync(() => browse.blur());
  });

  it('invokes quick-new and tab selection and marks the active tab', async () => {
    const h = mountHost({ tab: 'browse' });
    const active = h.tab('browse');
    expect(active.classList.contains('active')).toBe(true);
    expect(active.getAttribute('aria-current')).toBe('page');
    expect(h.tab('home').classList.contains('active')).toBe(false);
    expect(h.tab('home').getAttribute('aria-current')).toBeNull();

    const home = h.tab('home');
    mockRect(home, { right: 80, top: 160, height: 58 });
    await hoverIn(home);
    expect(tooltip()?.textContent).toBe('首页');
    flushSync(() => home.click());
    expect(h.select).toHaveBeenCalledWith('home');
    expect(tooltip()).toBeNull();

    flushSync(() => h.quick().click());
    expect(h.quickNew).toHaveBeenCalledTimes(1);
  });

  it('removes the tooltip portal when unmounted', async () => {
    const h = mountHost();
    const search = h.tab('search');
    mockRect(search, { right: 80, top: 220, height: 58 });
    await hoverIn(search);
    expect(tooltip()).not.toBeNull();
    h.destroy();
    expect(tooltip()).toBeNull();
  });
});

describe('WorkspaceNav expanded strip with rail edge splitter', () => {
  it('tracks pointer drags and persists the width through the shared Splitter', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const persist = vi.fn();
    const root = createRoot(target);

    function ResizeHost() {
      const [width, setWidth] = useState(240);
      const [dragging, setDragging] = useState(false);
      return createElement(
        Fragment,
        null,
        createElement(WorkspaceNav, {
          tab: 'home',
          onselect: () => {},
          onquicknew: () => {},
          expanded: true,
          ontoggle: () => {},
          railwidth: width,
          dragging,
        }),
        createElement(Splitter, {
          value: width,
          min: 160,
          max: 420,
          label: '调整功能栏宽度',
          resize: (next: number, commit: boolean) => {
            setWidth(next);
            if (commit) persist(next);
          },
          onDragChange: setDragging,
        }),
      );
    }

    flushSync(() => root.render(createElement(ResizeHost)));
    cleanupFns.push(() => {
      flushSync(() => root.unmount());
      target.remove();
    });

    const nav = () => target.querySelector<HTMLElement>('.workspace-rail')!;
    const divider = target.querySelector<HTMLElement>('[role="separator"]')!;
    expect(divider.getAttribute('aria-label')).toBe('调整功能栏宽度');
    expect(divider.getAttribute('aria-valuemin')).toBe('160');
    expect(divider.getAttribute('aria-valuemax')).toBe('420');
    expect(divider.getAttribute('aria-valuenow')).toBe('240');
    expect(nav().style.width).toBe('240px');
    divider.setPointerCapture = vi.fn();

    async function pointer(type: string, clientX: number): Promise<void> {
      const event = new MouseEvent(type, { clientX, bubbles: true });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      divider.dispatchEvent(event);
      await tick();
      flushSync(() => {});
    }

    await pointer('pointerdown', 240);
    expect(nav().classList.contains('dragging')).toBe(true);
    await pointer('pointermove', 304);
    expect(divider.getAttribute('aria-valuenow')).toBe('304');
    expect(nav().style.width).toBe('304px');
    expect(persist).not.toHaveBeenCalled();
    await pointer('pointerup', 304);
    expect(nav().classList.contains('dragging')).toBe(false);
    expect(persist).toHaveBeenCalledWith(304);

    // Keyboard arrows step by 16px, Home/End jump to the shared bounds.
    persist.mockClear();
    for (const key of ['ArrowLeft', 'Home', 'End']) {
      flushSync(() =>
        divider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })),
      );
    }
    expect(persist.mock.calls).toEqual([[288], [160], [420]]);
    expect(nav().style.width).toBe('420px');
  });
});
