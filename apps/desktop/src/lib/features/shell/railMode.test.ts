import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RAIL_EXPANDED_STORAGE_KEY,
  readRailExpanded,
  writeRailExpanded,
} from './railMode';

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('rail expanded preference', () => {
  it('defaults to the compact rail when nothing or an unknown value is stored', () => {
    expect(readRailExpanded()).toBe(false);
    window.localStorage.setItem(RAIL_EXPANDED_STORAGE_KEY, 'yes');
    expect(readRailExpanded()).toBe(false);
  });

  it('round-trips the expanded choice through localStorage', () => {
    writeRailExpanded(true);
    expect(window.localStorage.getItem(RAIL_EXPANDED_STORAGE_KEY)).toBe('true');
    expect(readRailExpanded()).toBe(true);

    writeRailExpanded(false);
    expect(window.localStorage.getItem(RAIL_EXPANDED_STORAGE_KEY)).toBe('false');
    expect(readRailExpanded()).toBe(false);
  });

  it('falls back safely when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(readRailExpanded()).toBe(false);

    vi.restoreAllMocks();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => writeRailExpanded(true)).not.toThrow();
  });
});
