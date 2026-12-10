/**
 * Context menu behaviour in a real DOM (N22).
 *
 * Vitest resolves bare `svelte` through its server entry, where `mount` is
 * unavailable, so this file points the component's own `svelte` import at the
 * client runtime (same technique as `Dialog.dom.test.ts`). The menu is then
 * mounted and driven through real DOM events: it positions itself at the
 * cursor, steps over disabled rows with the arrow keys, activates on Enter,
 * closes on Escape, and closes on an outside press.
 */
vi.mock('svelte', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../node_modules/svelte/src/index-client.js');
});
vi.mock('svelte/internal/init-operations', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../node_modules/svelte/src/internal/init-operations.js');
});

// @ts-expect-error -- file-path import of the package's client entry
import { flushSync, mount, unmount } from '../../../node_modules/svelte/src/index-client.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ContextMenu from './ContextMenu.svelte';
import type { ContextMenuItem } from '../features/explorer/contextMenu';

interface Harness {
  target: HTMLElement;
  actions: string[];
  closes: number[];
  destroy: () => void;
  menu: () => HTMLElement;
  items: () => HTMLButtonElement[];
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

function mountMenu(
  items: ContextMenuItem[],
  pos: { x: number; y: number } = { x: 40, y: 60 },
): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const actions: string[] = [];
  const closes: number[] = [];
  const instance = mount(ContextMenu as never, {
    target,
    props: {
      x: pos.x,
      y: pos.y,
      items,
      onaction: (id: string) => actions.push(id),
      onclose: () => closes.push(Date.now()),
    } as never,
  });
  flushSync();
  let destroyed = false;
  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    unmount(instance);
    target.remove();
  };
  cleanup = destroy;
  return {
    target,
    actions,
    closes,
    destroy,
    menu: () => target.querySelector('[role="menu"]') as HTMLElement,
    items: () => Array.from(target.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')),
  };
}

function press(target: EventTarget, key: string): void {
  flushSync(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

const ITEMS: ContextMenuItem[] = [
  { id: 'open', label: '打开' },
  { id: 'rename', label: '重命名', disabled: true },
  { id: 'move', label: '移动' },
];

describe('ContextMenu', () => {
  it('renders one row per item and positions at the cursor', () => {
    const h = mountMenu(ITEMS, { x: 40, y: 60 });
    expect(h.items()).toHaveLength(3);
    expect(h.menu().style.left).toBe('40px');
    expect(h.menu().style.top).toBe('60px');
  });

  it('skips disabled rows with the arrow keys and activates on Enter', () => {
    const h = mountMenu(ITEMS);
    const menu = h.menu();
    // First row starts active; ArrowDown jumps past the disabled rename row.
    press(menu, 'ArrowDown');
    press(menu, 'Enter');
    expect(h.actions).toEqual(['move']);
  });

  it('closes on Escape', () => {
    const h = mountMenu(ITEMS);
    press(h.menu(), 'Escape');
    expect(h.closes).toHaveLength(1);
    expect(h.actions).toHaveLength(0);
  });

  it('closes on an outside pointer press but not an inside one', () => {
    const h = mountMenu(ITEMS);
    flushSync(() => {
      h.items()[0].dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(h.closes).toHaveLength(0);
    flushSync(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(h.closes).toHaveLength(1);
  });

  it('dispatches the clicked action', () => {
    const h = mountMenu(ITEMS);
    flushSync(() => h.items()[2].dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(h.actions).toEqual(['move']);
  });
});
