/**
 * Pointer-drag resizing for table columns and rows.
 *
 * Pure geometry helpers (`applyColumnDrag`, `applyRowDrag`, boundary hit
 * tests) live next to a small drag controller so the table node view stays
 * declarative: the controller owns the pointer session, clamps sizes and calls
 * `preview` while moving, exactly one `commit` on pointerup, and `cancel` on
 * pointercancel / Escape / dispose. Preview only mutates the rendered DOM, so
 * a drag does not flood undo history; the node view commits one transaction.
 */
import {
  DEFAULT_COL_WIDTH,
  clampColumnWidth,
  clampRowHeight,
} from '../tableLayout';

/** How close (CSS px) a pointer must be to a border to hit its handle. */
export const HANDLE_TOLERANCE = 6;

/**
 * Touch screens: a finger resting on a handle starts a resize only after this
 * long-press delay. Until then any movement pans the page/table instead, so
 * simply scrolling over a table border never triggers a resize by accident.
 * Mouse drags stay immediate.
 */
export const TOUCH_LONG_PRESS_MS = 480;
/** Movement (CSS px) that cancels a pending touch long-press and hands the gesture back to scrolling. */
export const TOUCH_LONG_PRESS_TOLERANCE = 10;

export type TableResizeAxis = 'column' | 'row';

export interface TableResizeChange {
  axis: TableResizeAxis;
  index: number;
  /** Whole-table column widths for a column drag, or `[height]` for a row. */
  sizes: number[];
}

/** Column widths after a horizontal drag at `index`, clamped to the minimum. */
export function applyColumnDrag(
  startWidths: readonly number[],
  index: number,
  deltaX: number,
): number[] {
  const next = startWidths.map((width) => clampColumnWidth(width));
  if (index >= 0 && index < next.length) {
    const base = clampColumnWidth(
      Number.isFinite(startWidths[index]) ? startWidths[index] : DEFAULT_COL_WIDTH,
    );
    next[index] = clampColumnWidth(base + (Number.isFinite(deltaX) ? deltaX : 0));
  }
  return next;
}

/** Row height after a vertical drag, clamped to the minimum. */
export function applyRowDrag(startHeight: number, deltaY: number): number {
  const base = clampRowHeight(startHeight);
  return clampRowHeight(base + (Number.isFinite(deltaY) ? deltaY : 0));
}

function nearestBoundary(
  coordinate: number,
  boundaries: readonly number[],
  tolerance: number,
): number | null {
  let bestIndex: number | null = null;
  let bestDistance = Infinity;
  for (let i = 0; i < boundaries.length; i += 1) {
    const distance = Math.abs(coordinate - boundaries[i]);
    if (distance <= tolerance && distance < bestDistance) {
      bestDistance = distance;
      bestIndex = i;
    }
  }
  return bestIndex;
}

/** Column index whose right border is within `tolerance` of `x`. */
export function hitColumnBoundary(
  x: number,
  boundaries: readonly number[],
  tolerance = HANDLE_TOLERANCE,
): number | null {
  return nearestBoundary(x, boundaries, tolerance);
}

/** Row index whose bottom border is within `tolerance` of `y`. */
export function hitRowBoundary(
  y: number,
  boundaries: readonly number[],
  tolerance = HANDLE_TOLERANCE,
): number | null {
  return nearestBoundary(y, boundaries, tolerance);
}

function sameSizes(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

/* -------------------------------------------------------------------------- */
/* Drag controller                                                             */
/* -------------------------------------------------------------------------- */

/** The pointer fields the controller reads (a MouseEvent satisfies this too). */
export interface PointerEventLike {
  button?: number;
  pointerId?: number;
  /** `'mouse'`, `'touch'`, `'pen'` or undefined in synthetic tests. */
  pointerType?: string;
  clientX: number;
  clientY: number;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export interface TableResizeControllerOptions {
  preview: (change: TableResizeChange) => void;
  commit: (change: TableResizeChange) => void;
  cancel: (change: TableResizeChange) => void;
  onDragStateChange?: (axis: TableResizeAxis | null) => void;
  /** Fires when a drag actually becomes active (immediately for mouse, after the long press for touch). */
  onDragStart?: (axis: TableResizeAxis, index: number) => void;
  /** Touch long-press delay before a resize starts (defaults to TOUCH_LONG_PRESS_MS). */
  longPressMs?: number;
  /** Touch movement tolerance that cancels the pending long press (defaults to TOUCH_LONG_PRESS_TOLERANCE). */
  longPressTolerance?: number;
}

export interface TableResizeController {
  start(
    axis: TableResizeAxis,
    index: number,
    event: PointerEventLike,
    startSizes: readonly number[],
  ): boolean;
  cancel(): void;
  isDragging(): boolean;
  /** True while a touch pointer is held down and the long-press timer is still running. */
  isPending(): boolean;
  dispose(): void;
}

interface DragState {
  axis: TableResizeAxis;
  index: number;
  pointerId: number | undefined;
  startX: number;
  startY: number;
  startSizes: number[];
  lastSizes: number[];
  moved: boolean;
  changed: boolean;
}

interface PendingState {
  axis: TableResizeAxis;
  index: number;
  pointerId: number | undefined;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  startSizes: number[];
  timer: ReturnType<typeof setTimeout>;
}

const BODY_BASE_CLASS = 'znote-table-resizing';

function removeBodyClasses(): void {
  if (typeof document === 'undefined') return;
  document.body.classList.remove(BODY_BASE_CLASS, `${BODY_BASE_CLASS}-col`, `${BODY_BASE_CLASS}-row`);
}

function addBodyClasses(axis: TableResizeAxis): void {
  if (typeof document === 'undefined') return;
  document.body.classList.add(
    BODY_BASE_CLASS,
    axis === 'column' ? `${BODY_BASE_CLASS}-col` : `${BODY_BASE_CLASS}-row`,
  );
}

export function createTableResizeController(
  options: TableResizeControllerOptions,
): TableResizeController {
  const longPressMs = options.longPressMs ?? TOUCH_LONG_PRESS_MS;
  const longPressTolerance = options.longPressTolerance ?? TOUCH_LONG_PRESS_TOLERANCE;
  let drag: DragState | null = null;
  let pending: PendingState | null = null;
  let listenersAttached = false;

  const changeOf = (state: DragState): TableResizeChange => ({
    axis: state.axis,
    index: state.index,
    sizes: state.lastSizes.slice(),
  });

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    if (pending !== null) {
      event.preventDefault();
      cancelPending();
      return;
    }
    if (drag === null) return;
    event.preventDefault();
    finish(false);
  }

  function onMove(event: Event): void {
    const pointer = event as unknown as PointerEventLike;
    const waiting = pending;
    if (waiting !== null) {
      if (
        waiting.pointerId !== undefined &&
        pointer.pointerId !== undefined &&
        pointer.pointerId !== waiting.pointerId
      ) {
        return;
      }
      waiting.lastX = pointer.clientX;
      waiting.lastY = pointer.clientY;
      const dx = pointer.clientX - waiting.startX;
      const dy = pointer.clientY - waiting.startY;
      // The finger is swiping, not holding: hand the gesture back to the
      // browser (page / table scrolling) and never start a resize.
      if (Math.hypot(dx, dy) > longPressTolerance) cancelPending();
      return;
    }
    const state = drag;
    if (state === null) return;
    if (
      state.pointerId !== undefined &&
      pointer.pointerId !== undefined &&
      pointer.pointerId !== state.pointerId
    ) {
      return;
    }
    event.preventDefault?.();
    let sizes: number[];
    if (state.axis === 'column') {
      sizes = applyColumnDrag(
        state.startSizes,
        state.index,
        pointer.clientX - state.startX,
      );
    } else {
      sizes = [applyRowDrag(state.startSizes[0] ?? 0, pointer.clientY - state.startY)];
    }
    state.moved = true;
    state.lastSizes = sizes;
    state.changed = !sameSizes(sizes, state.startSizes);
    options.preview(changeOf(state));
  }

  function onUp(event: Event): void {
    const pointer = event as unknown as PointerEventLike;
    const waiting = pending;
    if (waiting !== null) {
      if (
        waiting.pointerId !== undefined &&
        pointer.pointerId !== undefined &&
        pointer.pointerId !== waiting.pointerId
      ) {
        return;
      }
      // Released before the long press completed: a tap on the handle, no resize.
      cancelPending();
      return;
    }
    const state = drag;
    if (state === null) return;
    if (
      state.pointerId !== undefined &&
      pointer.pointerId !== undefined &&
      pointer.pointerId !== state.pointerId
    ) {
      return;
    }
    event.preventDefault?.();
    finish(true);
  }

  function onCancel(): void {
    if (pending !== null) {
      cancelPending();
      return;
    }
    finish(false);
  }

  /**
   * Touch scrolling must stay possible while the finger only rests on a handle.
   * Once the long press has activated the resize, a non-passive touchmove
   * listener prevents the browser from turning the drag into a scroll.
   */
  function onTouchMove(event: Event): void {
    if (drag === null) return;
    event.preventDefault?.();
  }

  function onContextMenu(event: Event): void {
    if (drag === null && pending === null) return;
    event.preventDefault?.();
    event.stopPropagation?.();
  }

  function attach(): void {
    if (listenersAttached || typeof window === 'undefined') return;
    listenersAttached = true;
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
    window.addEventListener('contextmenu', onContextMenu, true);
  }

  function detach(): void {
    if (!listenersAttached || typeof window === 'undefined') return;
    listenersAttached = false;
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('touchmove', onTouchMove, true);
    window.removeEventListener('contextmenu', onContextMenu, true);
  }

  function beginDrag(
    axis: TableResizeAxis,
    index: number,
    pointerId: number | undefined,
    startX: number,
    startY: number,
    startSizes: number[],
  ): void {
    drag = {
      axis,
      index,
      pointerId,
      startX,
      startY,
      startSizes,
      lastSizes: startSizes.slice(),
      moved: false,
      changed: false,
    };
    addBodyClasses(axis);
    options.onDragStart?.(axis, index);
    options.onDragStateChange?.(axis);
  }

  function activatePending(): void {
    const waiting = pending;
    if (waiting === null) return;
    pending = null;
    beginDrag(
      waiting.axis,
      waiting.index,
      waiting.pointerId,
      waiting.lastX,
      waiting.lastY,
      waiting.startSizes,
    );
  }

  function cancelPending(): void {
    const waiting = pending;
    if (waiting === null) return;
    pending = null;
    clearTimeout(waiting.timer);
    detach();
  }

  function finish(commit: boolean): void {
    const state = drag;
    if (state === null) return;
    drag = null;
    if (pending !== null) {
      clearTimeout(pending.timer);
      pending = null;
    }
    detach();
    removeBodyClasses();
    options.onDragStateChange?.(null);
    const change = changeOf(state);
    if (!commit) {
      options.cancel(change);
    } else if (state.changed) {
      options.commit(change);
    } else if (state.moved) {
      options.cancel(change);
    }
  }

  return {
    start(axis, index, event, startSizes) {
      if (drag !== null || pending !== null) return false;
      if (event.button !== undefined && event.button !== 0) return false;
      if (startSizes.length === 0 || !Number.isFinite(startSizes[0])) return false;
      if (axis === 'column' && (index < 0 || index >= startSizes.length)) return false;
      if (axis === 'row' && index < 0) return false;
      const normalized =
        axis === 'column'
          ? startSizes.map((width) => clampColumnWidth(width))
          : [clampRowHeight(startSizes[0])];
      if (event.pointerType === 'touch') {
        // Do not preventDefault / capture here: a swipe that starts on a border
        // must keep scrolling the page or the table. Only a held finger starts
        // a resize.
        event.stopPropagation?.();
        pending = {
          axis,
          index,
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          lastX: event.clientX,
          lastY: event.clientY,
          startSizes: normalized,
          timer: setTimeout(() => activatePending(), longPressMs),
        };
        attach();
        return true;
      }
      event.preventDefault?.();
      event.stopPropagation?.();
      beginDrag(axis, index, event.pointerId, event.clientX, event.clientY, normalized);
      attach();
      return true;
    },
    cancel() {
      if (pending !== null) {
        cancelPending();
        return;
      }
      finish(false);
    },
    isDragging() {
      return drag !== null;
    },
    isPending() {
      return pending !== null;
    },
    dispose() {
      if (pending !== null) cancelPending();
      finish(false);
      detach();
    },
  };
}
