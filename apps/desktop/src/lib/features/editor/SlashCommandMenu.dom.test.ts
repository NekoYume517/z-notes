import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import SlashMenu from './SlashCommandMenu';
import { SLASH_ITEMS } from './slashMenu';

const mounted: Array<() => void> = [];
afterEach(() => {
  while (mounted.length) mounted.pop()?.();
});

function mount(
  props: Partial<{
    anchor: { left: number; top: number; bottom: number } | null;
    items: typeof SLASH_ITEMS;
    active: number;
    onAccept: (index: number) => void;
  }> = {},
) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(SlashMenu, {
        anchor: { left: 100, top: 100, bottom: 120 },
        items: SLASH_ITEMS,
        active: 0,
        onAccept: vi.fn(),
        ...props,
      }),
    ),
  );
  mounted.push(() => {
    root.unmount();
    target.remove();
  });
  return { target };
}

describe('SlashMenu', () => {
  it('keeps the hint outside the scrollable option list', () => {
    const { target } = mount();
    const menu = target.querySelector<HTMLElement>('.znote-slash-menu')!;
    const list = menu.querySelector<HTMLElement>('.znote-slash-list')!;
    const hint = menu.querySelector<HTMLElement>('.znote-slash-hint')!;
    expect(list.getAttribute('role')).toBe('listbox');
    expect(list.querySelectorAll('[data-slash-id]')).toHaveLength(SLASH_ITEMS.length);
    expect(list.contains(hint)).toBe(false);
    expect(menu.contains(list)).toBe(true);
    expect(menu.contains(hint)).toBe(true);
    expect(hint.textContent).toContain('↑↓ 选择');
  });

  it('clamps itself inside the viewport like the context menu', () => {
    // jsdom has no layout: the fallback 244x316 box is used.
    const viewportW = window.innerWidth || 1024;
    const viewportH = window.innerHeight || 768;
    const { target } = mount({
      anchor: { left: viewportW - 10, top: viewportH - 40, bottom: viewportH - 20 },
    });
    const menu = target.querySelector<HTMLElement>('.znote-slash-menu')!;
    expect(menu.style.left).toBe(`${Math.max(4, viewportW - 244 - 4)}px`);
    expect(menu.style.top).toBe(`${Math.max(4, viewportH - 316 - 4)}px`);

    const second = mount({ anchor: { left: -50, top: -80, bottom: -60 } });
    const clamped = second.target.querySelector<HTMLElement>('.znote-slash-menu')!;
    expect(clamped.style.left).toBe('4px');
    expect(clamped.style.top).toBe('4px');
  });

  it('calls onAccept with the clicked option index', () => {
    const onAccept = vi.fn();
    const { target } = mount({ onAccept });
    const options = target.querySelectorAll<HTMLButtonElement>('[data-slash-id]');
    flushSync(() => options[2].click());
    expect(onAccept).toHaveBeenCalledWith(2);
  });
});
