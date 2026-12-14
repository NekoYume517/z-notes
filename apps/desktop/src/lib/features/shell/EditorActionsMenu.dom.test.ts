import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import EditorActionsMenu, { type EditorActionsMenuProps } from './EditorActionsMenu';

const mounted: Array<() => void> = [];

afterEach(() => {
  while (mounted.length) mounted.pop()?.();
});

function defaults(overrides: Partial<EditorActionsMenuProps> = {}): EditorActionsMenuProps {
  return {
    sourceView: false,
    sourceDisabled: false,
    sourceTitle: '查看 Markdown 源码',
    mindmapOpen: false,
    mindmapDisabled: false,
    mindmapTitle: '以思维导图查看当前笔记',
    detailOpen: false,
    shareDisabled: false,
    shareDisabledReason: '',
    fullWidth: false,
    onToggleSource: vi.fn(),
    onToggleMindmap: vi.fn(),
    onOpenWhiteboard: vi.fn(),
    onToggleDetail: vi.fn(),
    onOpenShare: vi.fn(),
    onToggleFullWidth: vi.fn(),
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

    flushSync(() => item(target, '白板').click());
    expect(props.onOpenWhiteboard).toHaveBeenCalledTimes(1);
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
    const { target } = mount({ sourceView: true, mindmapOpen: true, detailOpen: true, fullWidth: true });
    flushSync(() => trigger(target).click());
    expect(item(target, '源码').getAttribute('data-active')).toBe('true');
    expect(item(target, '导图').getAttribute('data-active')).toBe('true');
    expect(item(target, '详情').getAttribute('data-active')).toBe('true');
    const full = item(target, '全宽');
    expect(full.getAttribute('role')).toBe('menuitemcheckbox');
    expect(full.getAttribute('aria-checked')).toBe('true');
  });

  it('disables items with their reasons instead of firing them', () => {
    const { target, props } = mount({
      mindmapDisabled: true,
      mindmapTitle: '笔记超过 5 MB，无法打开思维导图',
      shareDisabled: true,
      shareDisabledReason: '先连接同步服务器才能分享',
    });
    flushSync(() => trigger(target).click());
    const mindmap = item(target, '导图');
    expect(mindmap.disabled).toBe(true);
    expect(mindmap.getAttribute('title')).toBe('笔记超过 5 MB，无法打开思维导图');
    const share = item(target, '分享…');
    expect(share.disabled).toBe(true);
    expect(share.getAttribute('title')).toBe('先连接同步服务器才能分享');
    flushSync(() => {
      mindmap.click();
      share.click();
    });
    expect(props.onToggleMindmap).not.toHaveBeenCalled();
    expect(props.onOpenShare).not.toHaveBeenCalled();
    // Disabled items do not close the menu.
    expect(target.querySelector('[role="menu"]')).not.toBeNull();
  });
});
