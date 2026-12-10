import { describe, expect, it } from 'vitest';

import { navigationKey, nextSelectedIndex } from './listSelection';

describe('nextSelectedIndex', () => {
  it('returns null for an empty list', () => {
    expect(nextSelectedIndex(-1, 0, 'ArrowDown')).toBeNull();
    expect(nextSelectedIndex(0, 0, 'Home')).toBeNull();
  });

  it('starts at either end when nothing is selected', () => {
    expect(nextSelectedIndex(-1, 5, 'ArrowDown')).toBe(0);
    expect(nextSelectedIndex(-1, 5, 'ArrowUp')).toBe(4);
    expect(nextSelectedIndex(2, 5, 'Home')).toBe(0);
    expect(nextSelectedIndex(2, 5, 'End')).toBe(4);
  });

  it('steps one row and clamps at the ends', () => {
    expect(nextSelectedIndex(0, 5, 'ArrowDown')).toBe(1);
    expect(nextSelectedIndex(4, 5, 'ArrowDown')).toBe(4);
    expect(nextSelectedIndex(0, 5, 'ArrowUp')).toBe(0);
    expect(nextSelectedIndex(3, 5, 'ArrowUp')).toBe(2);
  });
});

describe('navigationKey', () => {
  it('accepts only the listbox navigation keys', () => {
    expect(navigationKey('ArrowDown')).toBe('ArrowDown');
    expect(navigationKey('ArrowUp')).toBe('ArrowUp');
    expect(navigationKey('Home')).toBe('Home');
    expect(navigationKey('End')).toBe('End');
    expect(navigationKey('Enter')).toBeNull();
    expect(navigationKey('a')).toBeNull();
  });
});
