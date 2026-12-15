/**
 * Floating format toolbar DOM contract.
 *
 * The bar is docked at the top of the editor column by default; dragging its
 * left grip lifts it into a fixed position clamped inside the editor column
 * and persists the spot, while double-clicking the grip docks it back at top.
 */
import { flushSync } from './testEditor';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [new DOMRect(8, 20, 40, 18)] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(8, 20, 40, 18);
}
if (typeof window !== 'undefined') window.scrollBy = () => {};
if (typeof Element !== 'undefined') Element.prototype.scrollIntoView = () => {};

import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import Editor from './Editor';
import {
  TOOLBAR_HEIGHT_STORAGE_KEY,
  TOOLBAR_MIN_HEIGHT,
  TOOLBAR_MIN_WIDTH,
  TOOLBAR_ORIENTATION_STORAGE_KEY,
  TOOLBAR_POSITION_STORAGE_KEY,
  TOOLBAR_WIDTH_STORAGE_KEY,
} from './toolbarPosition';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  try {
    window.localStorage.clear();
  } catch {
    // ignore storage restrictions
  }
});

function rect(left: number, top: number, right: number, bottom: number): DOMRect {
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function mountToolbar() {
  const column = document.createElement('div');
  column.className = 'editor-column';
  column.getBoundingClientRect = () => rect(100, 50, 900, 750);
  const target = document.createElement('div');
  const slot = document.createElement('div');
  slot.className = 'editor-header-toolbar-slot';
  column.append(target, slot);
  document.body.append(column);
  const root = createRoot(target);
  flushSync(() => root.render(createElement(Editor, { toolbarSlot: slot } as never)));
  cleanups.push(() => {
    flushSync(() => root.unmount());
    column.remove();
  });
  const wrap = slot.querySelector<HTMLDivElement>('.znote-toolbar-wrap')!;
  wrap.getBoundingClientRect = () => rect(120, 62, 620, 98);
  const handle = slot.querySelector<HTMLButtonElement>('.znote-toolbar-handle')!;
  const resize = slot.querySelector<HTMLButtonElement>('.znote-toolbar-resize')!;
  return { column, slot, wrap, handle, resize };
}

function pointer(type: string, target: Element, x: number, y: number): void {
  flushSync(() => {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      clientX: x,
      clientY: y,
    });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    target.dispatchEvent(event);
  });
}

describe('floating format toolbar', () => {
  it('docks at the top by default with a move grip and an invisible right resize edge', () => {
    const { wrap, handle, resize } = mountToolbar();
    expect(handle.getAttribute('aria-label')).toBe('移动格式工具栏');
    expect(handle.getAttribute('title')).toBe('拖动移动工具栏，双击回到顶部');
    expect(handle.querySelector('svg')).not.toBeNull();
    expect(resize.tagName).toBe('DIV');
    expect(resize.getAttribute('role')).toBe('separator');
    expect(resize.getAttribute('aria-label')).toBe('调整格式工具栏宽度');
    expect(resize.getAttribute('title')).toBe(
      '左右拖动调整宽度，向下拖动切换竖排，双击恢复自适应',
    );
    expect(resize.querySelector('svg')).toBeNull();
    expect(wrap.classList.contains('floating')).toBe(false);
    expect(wrap.classList.contains('vertical')).toBe(false);
    expect(wrap.style.left).toBe('');
    expect(wrap.style.width).toBe('');
  });

  it('drags from the handle into a clamped fixed position and persists it', () => {
    const { wrap, handle } = mountToolbar();
    pointer('pointerdown', handle, 10, 10);
    pointer('pointermove', handle, 110, 60); // dx=100, dy=50 from (120,62)
    expect(wrap.classList.contains('floating')).toBe(true);
    expect(wrap.style.left).toBe('220px');
    expect(wrap.style.top).toBe('112px');
    pointer('pointerup', handle, 110, 60);
    expect(window.localStorage.getItem(TOOLBAR_POSITION_STORAGE_KEY)).toBe(
      '{"left":220,"top":112}',
    );

    // Dragging far outside the column clamps the bar against the 8px margin.
    pointer('pointerdown', handle, 10, 10);
    pointer('pointermove', handle, -900, -900);
    expect(wrap.style.left).toBe('108px'); // column.left 100 + margin 8
    expect(wrap.style.top).toBe('58px'); // column.top 50 + margin 8
    pointer('pointerup', handle, -900, -900);
    expect(window.localStorage.getItem(TOOLBAR_POSITION_STORAGE_KEY)).toBe(
      '{"left":108,"top":58}',
    );
  });

  it('ignores a tiny pointer wiggle until the drag threshold is crossed', () => {
    const { wrap, handle } = mountToolbar();
    pointer('pointerdown', handle, 10, 10);
    pointer('pointermove', handle, 11, 11);
    expect(wrap.classList.contains('floating')).toBe(false);
    pointer('pointerup', handle, 11, 11);
    expect(window.localStorage.getItem(TOOLBAR_POSITION_STORAGE_KEY)).toBeNull();
  });

  it('restores a remembered position and docks back to the top on double-click', () => {
    window.localStorage.setItem(
      TOOLBAR_POSITION_STORAGE_KEY,
      JSON.stringify({ left: 300, top: 200 }),
    );
    const { wrap, handle } = mountToolbar();
    expect(wrap.classList.contains('floating')).toBe(true);
    expect(wrap.style.left).toBe('300px');
    expect(wrap.style.top).toBe('200px');

    flushSync(() => {
      handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    });
    expect(wrap.classList.contains('floating')).toBe(false);
    expect(wrap.style.left).toBe('');
    expect(window.localStorage.getItem(TOOLBAR_POSITION_STORAGE_KEY)).toBeNull();
  });

  it('moves the floating bar with arrow keys for keyboard users', () => {
    const { wrap, handle } = mountToolbar();
    handle.focus();
    flushSync(() => {
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
      );
    });
    expect(wrap.classList.contains('floating')).toBe(true);
    expect(wrap.style.left).toBe('128px');
    expect(wrap.style.top).toBe('62px');
    flushSync(() => {
      handle.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(wrap.style.top).toBe('94px');
  });
});


describe('format toolbar width resize', () => {
  it('drags the right edge with the mouse, clamps and persists the width', () => {
    const { wrap, resize } = mountToolbar();
    pointer('pointerdown', resize, 10, 10);
    pointer('pointermove', resize, 110, 10); // +100 from mocked 500px width
    expect(wrap.style.width).toBe('600px');
    pointer('pointerup', resize, 110, 10);
    expect(window.localStorage.getItem(TOOLBAR_WIDTH_STORAGE_KEY)).toBe('600');

    // Cannot shrink below the minimum usable width.
    pointer('pointerdown', resize, 10, 10);
    pointer('pointermove', resize, -500, 10);
    expect(wrap.style.width).toBe(`${TOOLBAR_MIN_WIDTH}px`);
    pointer('pointerup', resize, -500, 10);
    expect(window.localStorage.getItem(TOOLBAR_WIDTH_STORAGE_KEY)).toBe(
      String(TOOLBAR_MIN_WIDTH),
    );
  });

  it('restores a saved width and double-click resets to auto width', () => {
    window.localStorage.setItem(TOOLBAR_WIDTH_STORAGE_KEY, '540');
    const { wrap, resize } = mountToolbar();
    expect(wrap.style.width).toBe('540px');
    flushSync(() => {
      resize.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    });
    expect(wrap.style.width).toBe('');
    expect(window.localStorage.getItem(TOOLBAR_WIDTH_STORAGE_KEY)).toBeNull();
  });

  it('adjusts width with the arrow keys and ignores sub-threshold wiggles', () => {
    const { wrap, resize } = mountToolbar();
    pointer('pointerdown', resize, 10, 10);
    pointer('pointermove', resize, 11, 10);
    pointer('pointerup', resize, 11, 10);
    expect(wrap.style.width).toBe('');
    expect(window.localStorage.getItem(TOOLBAR_WIDTH_STORAGE_KEY)).toBeNull();

    resize.focus();
    flushSync(() => {
      resize.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
      );
    });
    expect(wrap.style.width).toBe('516px'); // mocked wrap width 500 + 16
    expect(window.localStorage.getItem(TOOLBAR_WIDTH_STORAGE_KEY)).toBe('516');
  });
});


describe('format toolbar vertical mode', () => {
  const settle = () =>
    Promise.all([new Promise((r) => setTimeout(r, 0)), new Promise((r) => setTimeout(r, 0))]);

  it('turns into a vertical icon bar when the right edge is dragged down, and bottom strip resizes height', async () => {
    const { wrap, resize } = mountToolbar();
    pointer('pointerdown', resize, 10, 10);
    pointer('pointermove', resize, 10, 90); // dy=+80
    await settle();
    expect(wrap.classList.contains('vertical')).toBe(true);
    expect(wrap.classList.contains('floating')).toBe(true);
    expect(window.localStorage.getItem(TOOLBAR_ORIENTATION_STORAGE_KEY)).toBe('vertical');
    expect(resize.getAttribute('aria-orientation')).toBe('horizontal');
    expect(resize.getAttribute('aria-label')).toBe('调整格式工具栏高度');
    expect(resize.getAttribute('title')).toBe(
      '上下拖动调整高度，向右上角拖动恢复横排，双击恢复自适应高度',
    );
    pointer('pointerup', resize, 10, 90);

    // Bottom edge drag adjusts the explicit height and persists it.
    wrap.getBoundingClientRect = () => rect(120, 62, 156, 562); // 36 x 500
    pointer('pointerdown', resize, 10, 10);
    pointer('pointermove', resize, 10, 60); // +50 from mocked 500px height -> clamped to natural max
    await settle();
    expect(wrap.style.height).not.toBe('');
    expect(Number.parseInt(wrap.style.height, 10)).toBeGreaterThanOrEqual(220);
    pointer('pointerup', resize, 10, 60);
    expect(window.localStorage.getItem(TOOLBAR_HEIGHT_STORAGE_KEY)).toBe(
      wrap.style.height.replace('px', ''),
    );

    // Dragging far up clamps to the minimum height.
    pointer('pointerdown', resize, 10, 10);
    pointer('pointermove', resize, 10, -900);
    await settle();
    expect(wrap.style.height).toBe(`${TOOLBAR_MIN_HEIGHT}px`);
    pointer('pointerup', resize, 10, -900);
    expect(window.localStorage.getItem(TOOLBAR_HEIGHT_STORAGE_KEY)).toBe(
      String(TOOLBAR_MIN_HEIGHT),
    );

    // Double-click the bottom edge resets height to auto but keeps vertical mode.
    flushSync(() => {
      resize.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    });
    expect(wrap.style.height).toBe('');
    expect(window.localStorage.getItem(TOOLBAR_HEIGHT_STORAGE_KEY)).toBeNull();
    expect(wrap.classList.contains('vertical')).toBe(true);
  });

  it('keeps one continuous drag through horizontal -> vertical height -> horizontal width', async () => {
    const { wrap, resize } = mountToolbar();
    const settle = () =>
      Promise.all([new Promise((r) => setTimeout(r, 0)), new Promise((r) => setTimeout(r, 0))]);

    pointer('pointerdown', resize, 10, 10);
    // 1) Pull down from the right edge: flips to vertical, still holding.
    pointer('pointermove', resize, 10, 60);
    await settle();
    expect(wrap.classList.contains('vertical')).toBe(true);
    expect(wrap.style.height).toBe('616px');

    // 2) Keep dragging up without releasing: vertical height follows 1:1.
    pointer('pointermove', resize, 10, 0);
    await settle();
    expect(wrap.style.height).toBe('556px');

    // 3) Swing toward the upper-right corner: flips back horizontal, still holding.
    pointer('pointermove', resize, 80, -30);
    await settle();
    expect(wrap.classList.contains('vertical')).toBe(false);
    expect(wrap.style.height).toBe('');
    expect(wrap.style.width).toBe('500px');

    // 4) Keep moving right: horizontal width follows 1:1 with no re-grab.
    pointer('pointermove', resize, 140, -30);
    await settle();
    expect(wrap.style.width).toBe('560px');
    pointer('pointerup', resize, 140, -30);
    await settle();
    expect(window.localStorage.getItem(TOOLBAR_WIDTH_STORAGE_KEY)).toBe('560');
    expect(window.localStorage.getItem(TOOLBAR_HEIGHT_STORAGE_KEY)).toBe('556');
    expect(window.localStorage.getItem(TOOLBAR_ORIENTATION_STORAGE_KEY)).toBe('horizontal');
  });

  it('returns to horizontal when the bottom edge is dragged toward the upper-right corner', async () => {
    const { wrap, resize } = mountToolbar();
    pointer('pointerdown', resize, 10, 10);
    pointer('pointermove', resize, 10, 90);
    await settle();
    expect(wrap.classList.contains('vertical')).toBe(true);
    pointer('pointerup', resize, 10, 90);

    pointer('pointerdown', resize, 80, 80);
    pointer('pointermove', resize, 160, 10); // dx=+80, dy=-70 -> upper right
    await settle();
    expect(wrap.classList.contains('vertical')).toBe(false);
    expect(window.localStorage.getItem(TOOLBAR_ORIENTATION_STORAGE_KEY)).toBe('horizontal');
    pointer('pointerup', resize, 160, 10);
  });
});

