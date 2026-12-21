import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import EditorActionsMenu, { type EditorActionsMenuProps } from './EditorActionsMenu';

const mounted: Array<() => void> = [];

afterEach(() => {
  while (mounted.length) mounted.pop()?.();
  vi.restoreAllMocks();
});

function defaults(overrides: Partial<EditorActionsMenuProps> = {}): EditorActionsMenuProps {
  return {
    sourceView: false,
    sourceTitle: '查看 Markdown 源码',
    detailOpen: false,
    shareDisabled: false,
    shareDisabledReason: '',
    fullWidth: false,
    onToggleSource: vi.fn(),
    onToggleDetail: vi.fn(),
    onOpenShare: vi.fn(),
    onToggleFullWidth: vi.fn(),
    onExportNote: vi.fn(),
    ...overrides,
  };
}

function mount(overrides: Partial<EditorActionsMenuProps> = {}) {
  const target = document.createElement('div');
  document.body.append(target);
  const root = createRoot(target);
  const props = defaults(overrides);
  const render = (next: Partial<EditorActionsMenuProps> = {}) => {
    Object.assign(props, next);
    flushSync(() => root.render(createElement(EditorActionsMenu, props)));
  };
  render();
  mounted.push(() => {
    root.unmount();
    target.remove();
  });
  return { target, props, render };
}

function trigger(target: HTMLElement): HTMLButtonElement {
  const button = target.querySelector<HTMLButtonElement>('.editor-actions-trigger');
  if (!button) throw new Error('no trigger');
  return button;
}

function item(target: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')).find(
    (button) => button.textContent?.replace('✓', '').trim() === label,
  );
  if (!found) throw new Error(`no menu item ${label}`);
  return found;
}

function submenu(target: HTMLElement): HTMLElement | null {
  return target.querySelector<HTMLElement>('[role="menu"][aria-label="导出格式"]');
}

function submenuItem(target: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(
    submenu(target)?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
  ).find((button) => button.textContent?.trim() === label);
  if (!found) throw new Error(`no format item ${label}`);
  return found;
}

function keydown(element: HTMLElement, key: string): void {
  flushSync(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
}

describe('EditorActionsMenu', () => {
  it('opens from the "…" trigger and closes on select while running one action', () => {
    const { target, props } = mount();
    const button = trigger(target);
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('aria-label')).toBe('更多操作');

    flushSync(() => button.click());
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(target.querySelector('[role="menu"]')).not.toBeNull();

    flushSync(() => item(target, '详情').click());
    expect(props.onToggleDetail).toHaveBeenCalledTimes(1);
    expect(target.querySelector('[role="menu"]')).toBeNull();
    // The trigger regains focus so keyboard users are not dropped into body.
    expect(document.activeElement).toBe(button);
  });

  it('closes on Escape, on an outside pointer press, and only on Escape restores focus', () => {
    const { target } = mount();
    const button = trigger(target);
    flushSync(() => button.click());
    flushSync(() => {
      target.querySelector('[role="menu"]')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(target.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(button);

    flushSync(() => button.click());
    flushSync(() => {
      // jsdom has no PointerEvent; the shell only reads the event target.
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(target.querySelector('[role="menu"]')).toBeNull();
  });

  it('reflects active states and the full-width checkbox', () => {
    const { target } = mount({ sourceView: true, detailOpen: true, fullWidth: true });
    flushSync(() => trigger(target).click());
    expect(item(target, '源码').getAttribute('data-active')).toBe('true');
    expect(item(target, '详情').getAttribute('data-active')).toBe('true');
    const full = item(target, '全宽');
    expect(full.getAttribute('role')).toBe('menuitemcheckbox');
    expect(full.getAttribute('aria-checked')).toBe('true');
  });

  it('offers source, detail, share, export and full width — no mind map or whiteboard', () => {
    const { target } = mount();
    flushSync(() => trigger(target).click());
    const labels = Array.from(target.querySelectorAll('[role^="menuitem"]')).map(
      (button) => button.textContent?.replace('✓', '').trim(),
    );
    expect(labels).toEqual(['源码', '详情', '分享…', '导出为', '全宽']);
    expect(labels).not.toContain('导图');
    expect(labels).not.toContain('白板');
  });

  it('disables items with their reasons instead of firing them', () => {
    const { target, props } = mount({
      shareDisabled: true,
      shareDisabledReason: '先连接同步服务器才能分享',
    });
    flushSync(() => trigger(target).click());
    const share = item(target, '分享…');
    expect(share.disabled).toBe(true);
    expect(share.getAttribute('title')).toBe('先连接同步服务器才能分享');
    flushSync(() => {
      share.click();
    });
    expect(props.onOpenShare).not.toHaveBeenCalled();
    // Disabled items do not close the menu.
    expect(target.querySelector('[role="menu"]')).not.toBeNull();
  });

  it('opens the "导出为" submenu on click and exports the chosen format', () => {
    const { target, props } = mount();
    flushSync(() => trigger(target).click());
    const row = item(target, '导出为');
    expect(row.getAttribute('aria-haspopup')).toBe('menu');
    expect(row.getAttribute('aria-expanded')).toBe('false');

    flushSync(() => row.click());
    expect(row.getAttribute('aria-expanded')).toBe('true');
    const formats = Array.from(
      submenu(target)!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).map((button) => button.textContent?.trim());
    expect(formats).toEqual([
      'Markdown (.md)',
      'HTML (.html)',
      'Word (.docx)',
      'PDF (.pdf)',
      '纯文本 (.txt)',
    ]);

    flushSync(() => submenuItem(target, 'PDF (.pdf)').click());
    expect(props.onExportNote).toHaveBeenCalledTimes(1);
    expect(props.onExportNote).toHaveBeenCalledWith('pdf');
    expect(submenu(target)).toBeNull();
    expect(target.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger(target));
  });

  it('opens the submenu on hover and closes it when hovering another row', async () => {
    const { target } = mount();
    flushSync(() => trigger(target).click());
    const row = item(target, '导出为');
    row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
    await vi.waitFor(() => expect(submenu(target)).not.toBeNull());
    expect(submenuItem(target, 'Word (.docx)').getAttribute('data-export-format')).toBe('docx');

    item(target, '详情').dispatchEvent(
      new MouseEvent('mouseover', { bubbles: true, relatedTarget: row }),
    );
    await vi.waitFor(() => expect(submenu(target)).toBeNull());
  });

  it('navigates and activates formats with the keyboard (ArrowRight / arrows / Enter)', () => {
    const { target, props } = mount();
    flushSync(() => trigger(target).click());
    const menu = target.querySelector<HTMLElement>('[role="menu"]')!;
    // Trigger opens with the first item active; move down to 导出为.
    keydown(menu, 'ArrowDown');
    keydown(menu, 'ArrowDown');
    keydown(menu, 'ArrowDown');
    expect(item(target, '导出为').className).toContain('active');

    keydown(menu, 'ArrowRight');
    expect(submenu(target)).not.toBeNull();
    const items = Array.from(submenu(target)!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(items[0].className).toContain('active');
    keydown(menu, 'ArrowDown');
    keydown(menu, 'ArrowDown');
    expect(items[2].className).toContain('active');
    keydown(menu, 'Enter');
    expect(props.onExportNote).toHaveBeenCalledWith('docx');
    expect(target.querySelector('[role="menu"]')).toBeNull();
  });

  it('Escape closes the submenu first, then the main menu', () => {
    const { target } = mount();
    const button = trigger(target);
    flushSync(() => button.click());
    flushSync(() => item(target, '导出为').click());
    expect(submenu(target)).not.toBeNull();
    const menu = target.querySelector<HTMLElement>('.editor-actions-menu')!;
    keydown(menu, 'Escape');
    expect(submenu(target)).toBeNull();
    expect(target.querySelector('.editor-actions-menu')).not.toBeNull();
    keydown(menu, 'Escape');
    expect(target.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('closes both menus on an outside pointer press', () => {
    const { target } = mount();
    flushSync(() => trigger(target).click());
    flushSync(() => item(target, '导出为').click());
    expect(submenu(target)).not.toBeNull();
    flushSync(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(target.querySelector('[role="menu"]')).toBeNull();
  });

  it('respects exportDisabled and its reason', () => {
    const { target, props } = mount({
      exportDisabled: true,
      exportDisabledReason: '正在导出',
    });
    flushSync(() => trigger(target).click());
    const row = item(target, '导出为');
    expect(row.disabled).toBe(true);
    expect(row.getAttribute('title')).toBe('正在导出');
    flushSync(() => row.click());
    expect(submenu(target)).toBeNull();
    expect(props.onExportNote).not.toHaveBeenCalled();
  });

  it('flips the format submenu to the left and clamps it when space is tight', () => {
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 400 });
    try {
      const { target } = mount();
      flushSync(() => trigger(target).click());
      const row = item(target, '导出为');
      const menu = target.querySelector<HTMLElement>('.editor-actions-menu')!;
      row.getBoundingClientRect = () =>
        ({ left: 300, right: 380, top: 500, bottom: 530, width: 80, height: 30, x: 300, y: 500, toJSON: () => ({}) }) as DOMRect;
      menu.getBoundingClientRect = () =>
        ({ left: 200, right: 380, top: 400, bottom: 600, width: 180, height: 200, x: 200, y: 400, toJSON: () => ({}) }) as DOMRect;
      flushSync(() => row.click());
      flushSync(() => {
        window.dispatchEvent(new Event('resize'));
      });
      const sub = submenu(target)!;
      // 200px fallback width: 380 + 4 + 200 overflows 400 -> clamps to 196px.
      expect(sub.style.left).toBe('196px');
      // 190px fallback height: 500 + 190 overflows 400 -> clamps to 206px.
      expect(sub.style.top).toBe('206px');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalHeight });
    }
  });
});
