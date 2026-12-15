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
  it('keeps the right control edge on the pointer, clamps and persists the width', () => {
    const { wrap, resize } = mountToolbar();
    // The mocked wrap spans x=120..620; pressing the right edge at 620 and
    // moving to 720 makes the right edge follow to 720 (width 600).
    pointer('pointerdown', resize, 620, 80);
    pointer('pointermove', resize, 720, 80);
    expect(wrap.style.width).toBe('600px');
    pointer('pointerup', resize, 720, 80);
    expect(window.localStorage.getItem(TOOLBAR_WIDTH_STORAGE_KEY)).toBe('600');

    // Cannot shrink below the minimum usable width.
    pointer('pointerdown', resize, 620, 80);
    pointer('pointermove', resize, 100, 80);
    expect(wrap.style.width).toBe(`${TOOLBAR_MIN_WIDTH}px`);
    pointer('pointerup', resize, 100, 80);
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
    pointer('pointerdown', resize, 620, 80);
    pointer('pointermove', resize, 621, 80);
    pointer('pointerup', resize, 621, 80);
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

  it('caps a docked resize to the available slot width but leaves floating width unbounded', () => {
    const { slot, wrap, resize, handle } = mountToolbar();
    // Docked slot spans x=120..520 (400px wide): the maximum docked width.
    Object.defineProperty(slot, 'clientWidth', { configurable: true, value: 400 });
    slot.getBoundingClientRect = () => rect(120, 62, 520, 98);

    pointer('pointerdown', resize, 620, 80);
    pointer('pointermove', resize, 900, 80); // wants 780px, capped to the 400px slot
    expect(wrap.style.width).toBe('400px');
    pointer('pointerup', resize, 900, 80);
    expect(window.localStorage.getItem(TOOLBAR_WIDTH_STORAGE_KEY)).toBe('400');

    // Lift into floating: left moves from 120 to 220.
    pointer('pointerdown', handle, 10, 10);
    pointer('pointermove', handle, 110, 60);
    pointer('pointerup', handle, 110, 60);
    expect(wrap.classList.contains('floating')).toBe(true);
    expect(wrap.style.left).toBe('220px');

    // Floating is not capped by the slot or the old editor-column ceiling:
    // right edge at 1000 → width 780 (column right is only 900).
    pointer('pointerdown', resize, 620, 80);
    pointer('pointermove', resize, 1000, 80);
    expect(wrap.style.width).toBe('780px');
    pointer('pointerup', resize, 1000, 80);
    expect(window.localStorage.getItem(TOOLBAR_WIDTH_STORAGE_KEY)).toBe('780');
  });
});

describe('format toolbar vertical mode', () => {
  const settle = () =>
    Promise.all([new Promise((r) => setTimeout(r, 0)), new Promise((r) => setTimeout(r, 0))]);

  it('turns into a vertical icon bar when the right edge is dragged down, and bottom strip resizes height', async () => {
    const { wrap, resize } = mountToolbar();
    pointer('pointerdown', resize, 620, 80);
    pointer('pointermove', resize, 620, 110); // dy=+30 -> flips vertical
    await settle();
    expect(wrap.classList.contains('vertical')).toBe(true);
    expect(wrap.classList.contains('floating')).toBe(true);
    expect(window.localStorage.getItem(TOOLBAR_ORIENTATION_STORAGE_KEY)).toBe('vertical');
    expect(resize.getAttribute('aria-orientation')).toBe('horizontal');
    expect(resize.getAttribute('aria-label')).toBe('调整格式工具栏高度');
    expect(resize.getAttribute('title')).toBe(
      '上下拖动调整高度，向右上角拖动恢复横排，双击恢复自适应高度',
    );
    // Bottom control edge sits exactly on the pointer: top 58 + height 52 = 110.
    expect(wrap.style.height).toBe('52px');
    expect(wrap.style.top).toBe('58px');
    pointer('pointerup', resize, 620, 110);

    // Bottom edge drag: height follows the pointer absolutely (top 58).
    pointer('pointerdown', resize, 140, 100);
    pointer('pointermove', resize, 140, 360);
    await settle();
    expect(wrap.style.height).toBe('302px'); // 360 - top 58
    pointer('pointerup', resize, 140, 360);
    expect(window.localStorage.getItem(TOOLBAR_HEIGHT_STORAGE_KEY)).toBe('302');

    // Dragging far up clamps to the minimum height.
    pointer('pointerdown', resize, 130, 100);
    pointer('pointermove', resize, 130, -900);
    await settle();
    expect(wrap.style.height).toBe(`${TOOLBAR_MIN_HEIGHT}px`);
    pointer('pointerup', resize, 130, -900);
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

  it('keeps one continuous drag and puts the active control edge under the pointer through both switches', async () => {
    const { wrap, resize } = mountToolbar();

    pointer('pointerdown', resize, 620, 80);
    // 1) Pull down from the right edge: flips to vertical, still holding.
    //    Bottom edge = top 58 + height 52 = 110 (exactly pointer y).
    pointer('pointermove', resize, 620, 110);
    await settle();
    expect(wrap.classList.contains('vertical')).toBe(true);
    expect(wrap.style.height).toBe('52px');
    expect(wrap.style.top).toBe('58px');

    // 2) Keep dragging down without releasing: bottom edge follows pointer y=310.
    pointer('pointermove', resize, 620, 310);
    await settle();
    expect(wrap.style.height).toBe('252px'); // 310 - 58

    // 3) Swing toward the upper-right while still holding: flips horizontal
    //    with the right edge exactly under pointer x=240 (left 120 -> width 120).
    pointer('pointermove', resize, 240, 250);
    await settle();
    expect(wrap.classList.contains('vertical')).toBe(false);
    expect(wrap.style.height).toBe('');
    expect(wrap.style.width).toBe('120px');

    // 4) Keep moving right without releasing: right edge follows pointer x=300.
    pointer('pointermove', resize, 300, 250);
    await settle();
    expect(wrap.style.width).toBe('180px');
    pointer('pointerup', resize, 300, 250);
    await settle();
    expect(window.localStorage.getItem('znotes.formatToolbar.width')).toBe('180');
    expect(window.localStorage.getItem('znotes.formatToolbar.height')).toBe('252');
    expect(window.localStorage.getItem('znotes.formatToolbar.orientation')).toBe('horizontal');
  });

  it('returns to horizontal when the bottom edge is dragged toward the upper-right corner', async () => {
    const { wrap, resize } = mountToolbar();
    pointer('pointerdown', resize, 620, 80);
    pointer('pointermove', resize, 620, 110);
    await settle();
    expect(wrap.classList.contains('vertical')).toBe(true);
    pointer('pointerup', resize, 620, 110);

    pointer('pointerdown', resize, 140, 80);
    pointer('pointermove', resize, 230, 10); // x-left = 110 >= min width, dy=-70
    await settle();
    expect(wrap.classList.contains('vertical')).toBe(false);
    expect(wrap.style.width).toBe('110px');
    expect(window.localStorage.getItem(TOOLBAR_ORIENTATION_STORAGE_KEY)).toBe('horizontal');
    pointer('pointerup', resize, 230, 10);
  });
});
