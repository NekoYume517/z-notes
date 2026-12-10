import { describe, expect, it } from 'vitest';

import {
  applyClick,
  clearSelection,
  createSelection,
  isSelected,
  rangeIds,
  selectAll,
  selectOnly,
  selectedInOrder,
  selectionCount,
  toggleSelection,
} from './selection';

const order = [1, 2, 3, 4, 5];

describe('multi-selection: plain / toggle / range', () => {
  it('starts empty', () => {
    const state = createSelection();
    expect(selectionCount(state)).toBe(0);
    expect(state.anchor).toBeNull();
    expect(isSelected(state, 1)).toBe(false);
  });

  it('a plain click replaces the selection and moves the anchor', () => {
    const state = applyClick(selectOnly(1), order, 3, {});
    expect([...state.selected]).toEqual([3]);
    expect(state.anchor).toBe(3);
  });

  it('Ctrl/Cmd click toggles a single row', () => {
    let state = applyClick(createSelection(), order, 2, { ctrl: true });
    expect([...state.selected]).toEqual([2]);
    state = applyClick(state, order, 4, { meta: true });
    expect([...state.selected].sort()).toEqual([2, 4]);
    state = applyClick(state, order, 2, { ctrl: true });
    expect([...state.selected]).toEqual([4]);
  });

  it('Shift click selects the inclusive range from the anchor', () => {
    const anchored = applyClick(createSelection(), order, 2, {});
    const state = applyClick(anchored, order, 5, { shift: true });
    expect([...state.selected]).toEqual([2, 3, 4, 5]);
    expect(state.anchor).toBe(2);
  });

  it('a second Shift click keeps extending from the original anchor', () => {
    let state = applyClick(createSelection(), order, 2, {});
    state = applyClick(state, order, 4, { shift: true });
    state = applyClick(state, order, 3, { shift: true });
    expect([...state.selected]).toEqual([2, 3]);
    expect(state.anchor).toBe(2);
  });

  it('Shift without an anchor still selects the clicked row', () => {
    const state = applyClick(createSelection(), order, 3, { shift: true });
    expect([...state.selected]).toEqual([3]);
    expect(state.anchor).toBe(3);
  });

  it('rangeIds tolerates endpoints outside the loaded order', () => {
    expect(rangeIds(order, null, 3)).toEqual([3]);
    expect(rangeIds(order, 99, 3)).toEqual([3]);
    expect(rangeIds(order, 2, 99)).toEqual([99]);
    expect(rangeIds(order, 4, 2)).toEqual([2, 3, 4]);
  });
});

describe('multi-selection: select all / clear', () => {
  it('Ctrl+A selects every id in order with the first as anchor', () => {
    const state = selectAll(order);
    expect(selectionCount(state)).toBe(5);
    expect(state.anchor).toBe(1);
    expect(selectedInOrder(order, state)).toEqual(order);
  });

  it('Esc clears everything including the anchor', () => {
    const state = clearSelection();
    expect(selectionCount(state)).toBe(0);
    expect(state.anchor).toBeNull();
  });

  it('selectedInOrder ignores ids that are no longer loaded', () => {
    const built = { selected: new Set([3, 99]), anchor: 3 };
    expect(selectedInOrder(order, built)).toEqual([3]);
  });

  it('toggle removes then re-adds a row', () => {
    const once = toggleSelection(createSelection(), 2);
    const removed = toggleSelection(once, 2);
    expect(selectionCount(removed)).toBe(0);
    const readded = toggleSelection(removed, 2);
    expect(selectionCount(readded)).toBe(1);
    expect(isSelected(readded, 2)).toBe(true);
  });
});
