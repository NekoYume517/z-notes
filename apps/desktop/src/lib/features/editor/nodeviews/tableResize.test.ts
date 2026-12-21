import { afterEach, describe, expect, it, vi } from 'vitest';

import { MIN_COL_WIDTH, MIN_ROW_HEIGHT } from '../tableLayout';
import {
  HANDLE_TOLERANCE,
  TOUCH_LONG_PRESS_MS,
  TOUCH_LONG_PRESS_TOLERANCE,
  applyColumnDrag,
  applyRowDrag,
  createTableResizeController,
  hitColumnBoundary,
  hitRowBoundary,
  type TableResizeChange,
} from './tableResize';

describe('table resize geometry', () => {
  it('clamps column drags to the 60px minimum and rounds', () => {
    expect(MIN_COL_WIDTH).toBe(60);
    expect(applyColumnDrag([100, 200], 0, -500)).toEqual([60, 200]);
    expect(applyColumnDrag([100, 200], 1, 50.4)).toEqual([100, 250]);
    expect(applyColumnDrag([100, 200], 0, 30.6)).toEqual([131, 200]);
  });

  it('clamps row drags to the 32px minimum', () => {
    expect(MIN_ROW_HEIGHT).toBe(32);
    expect(applyRowDrag(48, -100)).toBe(32);
    expect(applyRowDrag(48, 12)).toBe(60);
    expect(applyRowDrag(48, 0.4)).toBe(48);
  });

  it('hit-tests column and row borders within the tolerance', () => {
    expect(HANDLE_TOLERANCE).toBe(6);
    const cols = [100, 200, 300];
    expect(hitColumnBoundary(98, cols)).toBe(0);
    expect(hitColumnBoundary(204, cols)).toBe(1);
    expect(hitColumnBoundary(303, cols)).toBe(2);
    expect(hitColumnBoundary(250, cols)).toBeNull();
    expect(hitColumnBoundary(107, cols, 6)).toBeNull();
    const rows = [40, 96];
    expect(hitRowBoundary(42, rows)).toBe(0);
    expect(hitRowBoundary(94, rows)).toBe(1);
    expect(hitRowBoundary(70, rows)).toBeNull();
  });
});

describe('table resize drag controller', () => {
  afterEach(() => {
    document.body.className = '';
  });

  function setup() {
    const previews: TableResizeChange[] = [];
    const commits: TableResizeChange[] = [];
    const cancels: TableResizeChange[] = [];
    const states: Array<string | null> = [];
    const controller = createTableResizeController({
      preview: (change) => previews.push(change),
      commit: (change) => commits.push(change),
      cancel: (change) => cancels.push(change),
      onDragStateChange: (axis) => states.push(axis),
    });
    return { controller, previews, commits, cancels, states };
  }

  function pointer(type: string, init: MouseEventInit & { pointerId?: number } = {}): MouseEvent {
    return new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
  }

  it('previews live and commits once on pointerup', () => {
    const { controller, previews, commits, cancels, states } = setup();
    const down = pointer('pointerdown', { clientX: 100, clientY: 10 });
    expect(controller.start('column', 0, down, [120, 200])).toBe(true);
    expect(controller.isDragging()).toBe(true);
    expect(document.body.classList.contains('znote-table-resizing')).toBe(true);
    expect(document.body.classList.contains('znote-table-resizing-col')).toBe(true);

    window.dispatchEvent(pointer('pointermove', { clientX: 140, clientY: 10 }));
    window.dispatchEvent(pointer('pointermove', { clientX: 160, clientY: 10 }));
    expect(previews.map((p) => p.sizes)).toEqual([
      [160, 200],
      [180, 200],
    ]);
    expect(commits).toEqual([]);
    expect(cancels).toEqual([]);

    window.dispatchEvent(pointer('pointerup', { clientX: 160, clientY: 10 }));
    expect(commits).toEqual([{ axis: 'column', index: 0, sizes: [180, 200] }]);
    expect(cancels).toEqual([]);
    expect(controller.isDragging()).toBe(false);
    expect(document.body.classList.contains('znote-table-resizing-col')).toBe(false);
    expect(states).toEqual(['column', null]);
  });

  it('clamps a preview/commit to the minimum column width', () => {
    const { controller, commits } = setup();
    controller.start('column', 1, pointer('pointerdown', { clientX: 300, clientY: 0 }), [120, 180]);
    window.dispatchEvent(pointer('pointermove', { clientX: -500, clientY: 0 }));
    window.dispatchEvent(pointer('pointerup', { clientX: -500, clientY: 0 }));
    expect(commits).toEqual([{ axis: 'column', index: 1, sizes: [120, 60] }]);
  });

  it('drags row heights vertically with the same commit flow', () => {
    const { controller, previews, commits, states } = setup();
    controller.start('row', 1, pointer('pointerdown', { clientX: 0, clientY: 60 }), [44]);
    window.dispatchEvent(pointer('pointermove', { clientX: 0, clientY: 80 }));
    expect(previews).toEqual([{ axis: 'row', index: 1, sizes: [64] }]);
    window.dispatchEvent(pointer('pointerup', { clientX: 0, clientY: 80 }));
    expect(commits).toEqual([{ axis: 'row', index: 1, sizes: [64] }]);
    expect(states).toEqual(['row', null]);
  });

  it('restores on pointercancel without committing', () => {
    const { controller, cancels, commits } = setup();
    controller.start('row', 0, pointer('pointerdown', { clientX: 0, clientY: 40 }), [48]);
    window.dispatchEvent(pointer('pointermove', { clientX: 0, clientY: 90 }));
    window.dispatchEvent(pointer('pointercancel'));
    expect(commits).toEqual([]);
    expect(cancels).toEqual([{ axis: 'row', index: 0, sizes: [98] }]);
    expect(document.body.classList.contains('znote-table-resizing')).toBe(false);
  });

  it('restores on Escape and on dispose', () => {
    const first = setup();
    first.controller.start('column', 0, pointer('pointerdown', { clientX: 0, clientY: 0 }), [100, 100]);
    window.dispatchEvent(pointer('pointermove', { clientX: 30, clientY: 0 }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(first.cancels).toHaveLength(1);
    expect(first.commits).toEqual([]);

    const second = setup();
    second.controller.start('column', 0, pointer('pointerdown', { clientX: 0, clientY: 0 }), [100, 100]);
    window.dispatchEvent(pointer('pointermove', { clientX: 30, clientY: 0 }));
    second.controller.dispose();
    expect(second.cancels).toHaveLength(1);
    expect(second.commits).toEqual([]);
    expect(second.controller.isDragging()).toBe(false);
  });

  it('does not commit a plain click without movement', () => {
    const { controller, previews, commits, cancels } = setup();
    controller.start('column', 0, pointer('pointerdown', { clientX: 50, clientY: 0 }), [100, 100]);
    window.dispatchEvent(pointer('pointerup', { clientX: 50, clientY: 0 }));
    expect(previews).toEqual([]);
    expect(commits).toEqual([]);
    expect(cancels).toEqual([]);
  });

  it('ignores non-primary buttons and a second concurrent drag', () => {
    const { controller } = setup();
    expect(
      controller.start(
        'column',
        0,
        new MouseEvent('pointerdown', { button: 2, clientX: 0, clientY: 0 }),
        [100],
      ),
    ).toBe(false);
    expect(controller.start('column', 0, pointer('pointerdown'), [100])).toBe(true);
    expect(controller.start('row', 0, pointer('pointerdown'), [40])).toBe(false);
    controller.cancel();
  });

  it('keeps mouse drags immediate with an explicit mouse pointerType', () => {
    const { controller, commits } = setup();
    const down = pointer('pointerdown', { clientX: 100, clientY: 10 });
    Object.defineProperty(down, 'pointerType', { value: 'mouse' });
    expect(controller.start('column', 0, down, [120, 200])).toBe(true);
    expect(controller.isDragging()).toBe(true);
    expect(controller.isPending()).toBe(false);
    expect(down.defaultPrevented).toBe(true);
    window.dispatchEvent(pointer('pointermove', { clientX: 140, clientY: 10 }));
    window.dispatchEvent(pointer('pointerup', { clientX: 140, clientY: 10 }));
    expect(commits).toEqual([{ axis: 'column', index: 0, sizes: [160, 200] }]);
  });

  describe('touch long-press gating', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    function touch(type: string, init: MouseEventInit & { pointerId?: number } = {}): MouseEvent {
      const event = pointer(type, init);
      Object.defineProperty(event, 'pointerType', { value: 'touch' });
      Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 11 });
      return event;
    }

    function touchMoveEvent(): Event {
      return new Event('touchmove', { bubbles: true, cancelable: true });
    }

    it('does not resize on touch down; activates only after the long-press delay', () => {
      vi.useFakeTimers();
      const previews: TableResizeChange[] = [];
      const commits: TableResizeChange[] = [];
      const states: Array<string | null> = [];
      const starts: Array<[string, number]> = [];
      const tracked = createTableResizeController({
        preview: (change) => previews.push(change),
        commit: (change) => commits.push(change),
        cancel: () => {},
        onDragStateChange: (axis) => states.push(axis),
        onDragStart: (axis, index) => starts.push([axis, index]),
      });

      const down = touch('pointerdown', { clientX: 100, clientY: 10 });
      expect(tracked.start('column', 0, down, [120, 200])).toBe(true);
      expect(tracked.isPending()).toBe(true);
      expect(tracked.isDragging()).toBe(false);
      expect(starts).toEqual([]);
      expect(document.body.classList.contains('znote-table-resizing')).toBe(false);
      // Pointerdown is not cancelled so a swipe can still pan the page/table.
      expect(down.defaultPrevented).toBe(false);

      vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS - 1);
      expect(tracked.isDragging()).toBe(false);
      vi.advanceTimersByTime(1);
      expect(tracked.isPending()).toBe(false);
      expect(tracked.isDragging()).toBe(true);
      expect(starts).toEqual([['column', 0]]);
      expect(states).toEqual(['column']);
      expect(document.body.classList.contains('znote-table-resizing-col')).toBe(true);

      window.dispatchEvent(touch('pointermove', { clientX: 150, clientY: 10 }));
      expect(previews.map((p) => p.sizes)).toEqual([[170, 200]]);
      window.dispatchEvent(touch('pointerup', { clientX: 150, clientY: 10 }));
      expect(commits).toEqual([{ axis: 'column', index: 0, sizes: [170, 200] }]);
      expect(tracked.isDragging()).toBe(false);
      tracked.dispose();
    });

    it('starts the drag from the finger position at activation (no jump after a small drift)', () => {
      vi.useFakeTimers();
      const { controller, commits } = setup();
      controller.start('column', 0, touch('pointerdown', { clientX: 100, clientY: 10 }), [120, 200]);
      window.dispatchEvent(touch('pointermove', { clientX: 104, clientY: 13 }));
      vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS);
      window.dispatchEvent(touch('pointermove', { clientX: 154, clientY: 13 }));
      window.dispatchEvent(touch('pointerup', { clientX: 154, clientY: 13 }));
      expect(commits).toEqual([{ axis: 'column', index: 0, sizes: [170, 200] }]);
    });

    it('cancels the pending long press once the finger moves past the swipe tolerance', () => {
      vi.useFakeTimers();
      const { controller, previews, commits, states } = setup();
      controller.start('column', 0, touch('pointerdown', { clientX: 100, clientY: 10 }), [120, 200]);
      const swipe = touch('pointermove', {
        clientX: 100 + TOUCH_LONG_PRESS_TOLERANCE + 1,
        clientY: 10,
      });
      window.dispatchEvent(swipe);
      // Swiping is never preventDefaulted: the browser scrolls.
      expect(swipe.defaultPrevented).toBe(false);
      expect(controller.isPending()).toBe(false);
      expect(controller.isDragging()).toBe(false);
      vi.advanceTimersByTime(2000);
      expect(controller.isDragging()).toBe(false);
      expect(previews).toEqual([]);
      expect(commits).toEqual([]);
      expect(states).toEqual([]);
      expect(document.body.classList.contains('znote-table-resizing')).toBe(false);
      window.dispatchEvent(touch('pointermove', { clientX: 220, clientY: 10 }));
      expect(commits).toEqual([]);
    });

    it('cancels a pending press on early release, pointercancel or Escape without committing', () => {
      vi.useFakeTimers();
      const { controller, commits, states } = setup();

      controller.start('column', 0, touch('pointerdown', { clientX: 100, clientY: 0 }), [120, 200]);
      window.dispatchEvent(touch('pointerup', { clientX: 100, clientY: 0 }));
      expect(controller.isPending()).toBe(false);
      vi.advanceTimersByTime(1000);
      expect(controller.isDragging()).toBe(false);

      controller.start('column', 0, touch('pointerdown', { clientX: 100, clientY: 0 }), [120, 200]);
      window.dispatchEvent(touch('pointercancel', { clientX: 100, clientY: 0 }));
      vi.advanceTimersByTime(1000);
      expect(controller.isDragging()).toBe(false);

      controller.start('column', 0, touch('pointerdown', { clientX: 100, clientY: 0 }), [120, 200]);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      vi.advanceTimersByTime(1000);
      expect(controller.isPending()).toBe(false);
      expect(controller.isDragging()).toBe(false);
      expect(commits).toEqual([]);
      expect(states).toEqual([]);
    });

    it('suppresses touch scrolling and the context menu only once the long press activated', () => {
      vi.useFakeTimers();
      const { controller } = setup();
      controller.start('column', 0, touch('pointerdown', { clientX: 100, clientY: 0 }), [120, 200]);

      const earlyMove = touchMoveEvent();
      window.dispatchEvent(earlyMove);
      expect(earlyMove.defaultPrevented).toBe(false);
      const earlyMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      window.dispatchEvent(earlyMenu);
      expect(earlyMenu.defaultPrevented).toBe(true);

      vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS);
      expect(controller.isDragging()).toBe(true);
      const activeMove = touchMoveEvent();
      window.dispatchEvent(activeMove);
      expect(activeMove.defaultPrevented).toBe(true);
      const activeMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      window.dispatchEvent(activeMenu);
      expect(activeMenu.defaultPrevented).toBe(true);

      window.dispatchEvent(touch('pointerup', { clientX: 100, clientY: 0 }));
      // After the drag ends the listeners are gone: scrolling is unrestricted.
      const afterMove = touchMoveEvent();
      window.dispatchEvent(afterMove);
      expect(afterMove.defaultPrevented).toBe(false);
    });

    it('supports row heights through the same touch long-press flow', () => {
      vi.useFakeTimers();
      const { controller, commits } = setup();
      controller.start('row', 0, touch('pointerdown', { clientX: 0, clientY: 50 }), [44]);
      vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS);
      window.dispatchEvent(touch('pointermove', { clientX: 0, clientY: 80 }));
      window.dispatchEvent(touch('pointerup', { clientX: 0, clientY: 80 }));
      expect(commits).toEqual([{ axis: 'row', index: 0, sizes: [74] }]);
    });

    it('cancel and dispose drop a pending press', () => {
      vi.useFakeTimers();
      const first = setup();
      first.controller.start('column', 0, touch('pointerdown', { clientX: 0, clientY: 0 }), [100, 100]);
      first.controller.cancel();
      expect(first.controller.isPending()).toBe(false);
      vi.advanceTimersByTime(1000);
      expect(first.controller.isDragging()).toBe(false);

      const second = setup();
      second.controller.start('column', 0, touch('pointerdown', { clientX: 0, clientY: 0 }), [100, 100]);
      second.controller.dispose();
      vi.advanceTimersByTime(1000);
      expect(second.controller.isDragging()).toBe(false);
      expect(second.commits).toEqual([]);
    });
  });
});
