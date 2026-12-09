// Unit tests for the fixed-height windowing math (N9).

import { describe, expect, it } from 'vitest';
import {
  computeVirtualWindow,
  OVERSCAN,
  ROW_HEIGHT,
} from './virtualList';

describe('computeVirtualWindow', () => {
  it('renders nothing for an empty list', () => {
    const win = computeVirtualWindow({
      scrollTop: 0,
      viewportHeight: 640,
      rowHeight: ROW_HEIGHT,
      itemCount: 0,
    });
    expect(win).toEqual({
      start: 0,
      end: 0,
      topPad: 0,
      totalHeight: 0,
      visibleCount: 0,
    });
  });

  it('starts at the top with an overscan tail', () => {
    const win = computeVirtualWindow({
      scrollTop: 0,
      viewportHeight: 640,
      rowHeight: 64,
      itemCount: 100,
      overscan: 2,
    });
    // 10 visible rows, plus 2 overscan below, none above.
    expect(win.visibleCount).toBe(10);
    expect(win.start).toBe(0);
    expect(win.end).toBe(12);
    expect(win.topPad).toBe(0);
    expect(win.totalHeight).toBe(6400);
  });

  it('centres an overscan buffer around the middle of the list', () => {
    const win = computeVirtualWindow({
      scrollTop: 640, // row 10 at the top edge
      viewportHeight: 640,
      rowHeight: 64,
      itemCount: 100,
      overscan: 2,
    });
    expect(win.start).toBe(8); // 10 - 2
    expect(win.end).toBe(22); // 10 + 10 + 2
    expect(win.topPad).toBe(8 * 64);
  });

  it('clamps the window to the end of the list near the bottom', () => {
    const itemCount = 20;
    const viewportHeight = 640;
    const scrollTop = itemCount * 64 - viewportHeight; // exact bottom
    const win = computeVirtualWindow({
      scrollTop,
      viewportHeight,
      rowHeight: 64,
      itemCount,
      overscan: 4,
    });
    expect(win.end).toBe(itemCount);
    expect(win.start).toBe(6); // 10 - 4
    expect(win.start).toBeLessThan(win.end);
  });

  it('never renders past the list even when scrolled far beyond it', () => {
    const win = computeVirtualWindow({
      scrollTop: 100_000,
      viewportHeight: 640,
      rowHeight: 64,
      itemCount: 5,
    });
    expect(win.start).toBe(win.end);
    expect(win.totalHeight).toBe(5 * 64);
  });

  it('defaults the overscan when omitted', () => {
    const win = computeVirtualWindow({
      scrollTop: 12 * 64,
      viewportHeight: 640,
      rowHeight: 64,
      itemCount: 1000,
    });
    expect(win.start).toBe(12 - OVERSCAN);
  });
});
