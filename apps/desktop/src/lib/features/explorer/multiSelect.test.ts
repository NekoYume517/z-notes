import { describe, expect, it } from 'vitest';

import {
  enterMultiSelection,
  MARQUEE_THRESHOLD,
  marqueeSelection,
  multiClickSelection,
  rectBetween,
  rectsIntersect,
} from './multiSelect';
import { clearSelection, type SelectionState } from './selection';

const ids = [1, 2, 3, 4];
const state = (...selected: number[]): SelectionState => ({
  selected: new Set(selected),
  anchor: selected[0] ?? null,
});

describe('marquee geometry', () => {
  it('normalises a rectangle drawn in any direction', () => {
    expect(rectBetween(100, 80, 20, 10)).toEqual({ left: 20, top: 10, right: 100, bottom: 80 });
    expect(rectBetween(10, 10, 50, 60)).toEqual({ left: 10, top: 10, right: 50, bottom: 60 });
  });

  it('detects overlapping rectangles and ignores edge-only touches', () => {
    const a = { left: 0, top: 0, right: 50, bottom: 40 };
    expect(rectsIntersect(a, { left: 49, top: 39, right: 90, bottom: 80 })).toBe(true);
    expect(rectsIntersect(a, { left: 10, top: 10, right: 20, bottom: 20 })).toBe(true);
    expect(rectsIntersect(a, { left: 50, top: 0, right: 90, bottom: 40 })).toBe(false);
    expect(rectsIntersect(a, { left: 60, top: 0, right: 90, bottom: 40 })).toBe(false);
  });

  it('uses a small drag threshold so a plain blank click is not a marquee', () => {
    expect(MARQUEE_THRESHOLD).toBeGreaterThan(0);
  });
});

describe('marqueeSelection', () => {
  it('selects every hit row from an empty baseline', () => {
    const next = marqueeSelection(clearSelection(), [2, 4]);
    expect([...next.selected].sort()).toEqual([2, 4]);
    expect(next.anchor).toBe(2);
  });

  it('keeps baseline rows and adds intersecting ones', () => {
    const next = marqueeSelection(state(1), [2, 3]);
    expect([...next.selected].sort()).toEqual([1, 2, 3]);
    expect(next.anchor).toBe(1);
  });

  it('leaves the baseline untouched when nothing intersects', () => {
    const next = marqueeSelection(state(1, 4), []);
    expect([...next.selected].sort()).toEqual([1, 4]);
  });
});

describe('multiClickSelection', () => {
  it('toggles rows one by one on a plain click', () => {
    let next = multiClickSelection(clearSelection(), ids, 2, {});
    expect([...next.selected]).toEqual([2]);
    next = multiClickSelection(next, ids, 4, {});
    expect([...next.selected].sort()).toEqual([2, 4]);
    next = multiClickSelection(next, ids, 2, {});
    expect([...next.selected]).toEqual([4]);
  });

  it('treats Ctrl/Cmd like a toggle as well', () => {
    const next = multiClickSelection(state(1), ids, 3, { ctrl: true });
    expect([...next.selected].sort()).toEqual([1, 3]);
    const back = multiClickSelection(next, ids, 1, { meta: true });
    expect([...back.selected]).toEqual([3]);
  });

  it('extends a range from the anchor on Shift click', () => {
    const next = multiClickSelection(state(2), ids, 4, { shift: true });
    expect([...next.selected].sort()).toEqual([2, 3, 4]);
    expect(next.anchor).toBe(2);
    const backwards = multiClickSelection(next, ids, 1, { shift: true });
    expect([...backwards.selected].sort()).toEqual([1, 2]);
  });
});

describe('enterMultiSelection', () => {
  it('keeps the current selection and adds the Ctrl-clicked row', () => {
    const next = enterMultiSelection(state(1), ids, 3, { ctrl: true }, null);
    expect([...next.selected].sort()).toEqual([1, 3]);
  });

  it('falls back to the store selected row when the click selection is empty', () => {
    const next = enterMultiSelection(clearSelection(), ids, 2, { ctrl: true }, 4);
    expect([...next.selected].sort()).toEqual([2, 4]);
  });

  it('selects at least the clicked row when it is the only one', () => {
    const next = enterMultiSelection(state(1), ids, 1, { ctrl: true }, 1);
    expect([...next.selected]).toEqual([1]);
    const fallback = enterMultiSelection(clearSelection(), ids, 1, { ctrl: true }, 1);
    expect([...fallback.selected]).toEqual([1]);
  });

  it('supports Shift ranges when entering from single selection', () => {
    const next = enterMultiSelection(state(2), ids, 4, { shift: true }, 2);
    expect([...next.selected].sort()).toEqual([2, 3, 4]);
  });
});
