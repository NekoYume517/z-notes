import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { clampReadingWidth, READING_WIDTH_MIN } from './readingWidth';
import './ReadingWidthHandles.css';

type Side = 'left' | 'right';

interface Props {
  /** Committed width in CSS pixels. */
  width: number;
  /** The centred editor column whose `--reading-width` is being changed. */
  column: RefObject<HTMLElement | null>;
  /** Called once on pointer-up (or a keyboard resize) with the final width. */
  onCommit: (width: number) => void;
}

interface DragState {
  pointerId: number;
  side: Side;
  startX: number;
  startWidth: number;
  lastWidth: number;
  /** Inline value before the drag, so a cancel can restore it verbatim. */
  origin: string;
}

const KEYBOARD_STEP = 16;

/**
 * Two invisible vertical grips in the gutter just outside the reading column's
 * edges (wide hit strip, hover line kept clear of the text).
 *
 * The column is centred, so dragging either edge by Δx changes the total
 * width by 2Δx (both sides grow/shrink symmetrically). During the drag we
 * write the CSS variable straight to the column element — no state update per
 * pointermove — and only commit (state + localStorage) on pointer-up. A
 * cancelled drag or an unmount puts the previous inline value back.
 */
export default function ReadingWidthHandles({ width, column, onCommit }: Props) {
  const [dragging, setDragging] = useState(false);
  const drag = useRef<DragState | null>(null);

  function restoreInline(node: HTMLElement | null, origin: string): void {
    if (!node) return;
    if (origin) node.style.setProperty('--reading-width', origin);
    else node.style.removeProperty('--reading-width');
  }

  // Leaving the view (source / mind map / narrow window) mid-drag must not
  // leave the live preview behind on the unmounted column.
  useEffect(
    () => () => {
      const active = drag.current;
      if (!active) return;
      drag.current = null;
      restoreInline(column.current, active.origin);
    },
    [column],
  );

  function start(event: ReactPointerEvent<HTMLDivElement>, side: Side): void {
    if (event.button !== 0 || drag.current) return;
    const node = column.current;
    if (!node) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const max = Math.max(READING_WIDTH_MIN, Math.floor(node.clientWidth));
    const startWidth = Math.min(width, max);
    drag.current = {
      pointerId: event.pointerId,
      side,
      startX: event.clientX,
      startWidth,
      lastWidth: startWidth,
      origin: node.style.getPropertyValue('--reading-width'),
    };
    setDragging(true);
  }

  function move(event: ReactPointerEvent<HTMLDivElement>): void {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const node = column.current;
    if (!node) return;
    const delta = event.clientX - active.startX;
    const candidate = active.side === 'left' ? active.startWidth - delta * 2 : active.startWidth + delta * 2;
    const next = clampReadingWidth(candidate, node.clientWidth);
    active.lastWidth = next;
    node.style.setProperty('--reading-width', `${next}px`);
  }

  function finish(event: ReactPointerEvent<HTMLDivElement>): void {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    // Keep the previewed inline value; the parent commits the same number,
    // so the column does not jump between pointer-up and re-render.
    onCommit(active.lastWidth);
  }

  function cancel(event: ReactPointerEvent<HTMLDivElement>): void {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    restoreInline(column.current, active.origin);
  }

  function keydown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const node = column.current;
    if (!node) return;
    let next: number | null = null;
    if (event.key === 'Home') next = READING_WIDTH_MIN;
    else if (event.key === 'End') next = Math.max(READING_WIDTH_MIN, Math.floor(node.clientWidth));
    else if (event.key === 'ArrowLeft') next = width - KEYBOARD_STEP;
    else if (event.key === 'ArrowRight') next = width + KEYBOARD_STEP;
    if (next === null) return;
    event.preventDefault();
    const committed = clampReadingWidth(next, node.clientWidth);
    node.style.setProperty('--reading-width', `${committed}px`);
    onCommit(committed);
  }

  const handle = (side: Side) => (
    <div
      className={`reading-width-handle reading-width-handle--${side}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整阅读列宽度"
      aria-valuemin={READING_WIDTH_MIN}
      aria-valuenow={Math.round(width)}
      aria-valuetext={`${Math.round(width)} 像素`}
      tabIndex={0}
      title="拖动调整阅读列宽度"
      data-dragging={dragging || undefined}
      onPointerDown={(event) => start(event, side)}
      onPointerMove={move}
      onPointerUp={finish}
      onPointerCancel={cancel}
      onLostPointerCapture={finish}
      onKeyDown={keydown}
    />
  );

  return (
    <>
      {handle('left')}
      {handle('right')}
    </>
  );
}
