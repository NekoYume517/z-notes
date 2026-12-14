import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ReadingWidthHandles from './ReadingWidthHandles';
import { READING_WIDTH_MIN } from './readingWidth';

const mounted: Array<() => void> = [];

afterEach(() => {
  while (mounted.length) mounted.pop()?.();
});

function mount(width: number, clientWidth = 1200) {
  const target = document.createElement('div');
  document.body.append(target);
  const column = document.createElement('div');
  column.className = 'editor-column';
  column.style.setProperty('--reading-width', `${width}px`);
  Object.defineProperty(column, 'clientWidth', { configurable: true, value: clientWidth });
  target.append(column);
  const root = createRoot(column);
  const onCommit = vi.fn();
  flushSync(() =>
    root.render(
      createElement(ReadingWidthHandles, {
        width,
        column: { current: column },
        onCommit,
      }),
    ),
  );
  mounted.push(() => {
    root.unmount();
    target.remove();
  });
  return { column, onCommit };
}

function handle(column: HTMLElement, side: 'left' | 'right'): HTMLElement {
  const found = column.querySelector<HTMLElement>(`.reading-width-handle--${side}`);
  if (!found) throw new Error(`no ${side} handle`);
  return found;
}

function pointer(element: HTMLElement, type: string, clientX: number, pointerId = 1): void {
  const event = new MouseEvent(type, { clientX, bubbles: true });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  element.dispatchEvent(event);
}

function readingWidth(column: HTMLElement): string {
  return column.style.getPropertyValue('--reading-width');
}

describe('ReadingWidthHandles', () => {
  it('previews 2× the horizontal movement and commits once on pointer-up', () => {
    const { column, onCommit } = mount(720);
    const right = handle(column, 'right');
    right.setPointerCapture = vi.fn();

    flushSync(() => pointer(right, 'pointerdown', 500));
    expect(readingWidth(column)).toBe('720px');

    flushSync(() => pointer(right, 'pointermove', 540));
    // The column is centred, so both edges move: +40px becomes +80px.
    expect(readingWidth(column)).toBe('800px');
    expect(onCommit).not.toHaveBeenCalled();

    flushSync(() => pointer(right, 'pointerup', 540));
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(800);
    // lostpointercapture after pointer-up must not commit a second time.
    flushSync(() => pointer(right, 'lostpointercapture', 540));
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('mirrors the direction on the left grip and clamps to the bounds', () => {
    const { column, onCommit } = mount(720, 820);
    const left = handle(column, 'left');
    left.setPointerCapture = vi.fn();

    flushSync(() => pointer(left, 'pointerdown', 500));
    // Dragging left grows the column symmetrically.
    flushSync(() => pointer(left, 'pointermove', 450));
    expect(readingWidth(column)).toBe('820px');
    flushSync(() => pointer(left, 'pointerup', 450));
    expect(onCommit).toHaveBeenLastCalledWith(820);

    onCommit.mockClear();
    flushSync(() => pointer(left, 'pointerdown', 100));
    flushSync(() => pointer(left, 'pointermove', 1000));
    expect(readingWidth(column)).toBe(`${READING_WIDTH_MIN}px`);
    flushSync(() => pointer(left, 'pointerup', 1000));
    expect(onCommit).toHaveBeenLastCalledWith(READING_WIDTH_MIN);
  });

  it('restores the previous inline width when the drag is cancelled', () => {
    const { column, onCommit } = mount(720);
    const right = handle(column, 'right');
    right.setPointerCapture = vi.fn();

    flushSync(() => pointer(right, 'pointerdown', 400));
    flushSync(() => pointer(right, 'pointermove', 460));
    expect(readingWidth(column)).toBe('840px');

    flushSync(() => pointer(right, 'pointercancel', 460));
    expect(readingWidth(column)).toBe('720px');
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('supports keyboard resizing on the separator', () => {
    const { column, onCommit } = mount(720);
    const right = handle(column, 'right');

    flushSync(() => {
      right.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(readingWidth(column)).toBe('736px');
    expect(onCommit).toHaveBeenLastCalledWith(736);

    flushSync(() => {
      right.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(readingWidth(column)).toBe(`${READING_WIDTH_MIN}px`);
    expect(onCommit).toHaveBeenLastCalledWith(READING_WIDTH_MIN);
  });

  it('exposes separator semantics', () => {
    const { column } = mount(720);
    const right = handle(column, 'right');
    expect(right.getAttribute('role')).toBe('separator');
    expect(right.getAttribute('aria-orientation')).toBe('vertical');
    expect(right.getAttribute('aria-valuemin')).toBe(String(READING_WIDTH_MIN));
    expect(right.getAttribute('aria-valuenow')).toBe('720');
    expect(right.tabIndex).toBe(0);
  });
});
