import { describe, expect, it } from 'vitest';
import {
  READING_FULL_WIDTH_STORAGE_KEY,
  READING_WIDTH_DEFAULT,
  READING_WIDTH_MIN,
  READING_WIDTH_STORAGE_KEY,
  clampReadingWidth,
  parseReadingFullWidth,
  parseReadingWidth,
  readReadingPreferences,
  serializeReadingFullWidth,
  serializeReadingWidth,
  writeReadingFullWidth,
  writeReadingWidth,
  type ReadingStorage,
} from './readingWidth';

function fakeStorage(seed: Record<string, string> = {}): ReadingStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe('clampReadingWidth', () => {
  it('rounds to whole pixels inside the 480..available range', () => {
    expect(clampReadingWidth(480, 1200)).toBe(480);
    expect(clampReadingWidth(481.6, 1200)).toBe(482);
    expect(clampReadingWidth(2000, 1200)).toBe(1200);
    expect(clampReadingWidth(300, 1200)).toBe(READING_WIDTH_MIN);
  });

  it('falls back to the default for non-finite input', () => {
    expect(clampReadingWidth(Number.NaN, 1200)).toBe(READING_WIDTH_DEFAULT);
    expect(clampReadingWidth(Number.POSITIVE_INFINITY, 1200)).toBe(1200);
  });

  it('keeps the minimum preference when the pane is narrower than 480px', () => {
    expect(clampReadingWidth(700, 320)).toBe(READING_WIDTH_MIN);
  });
});

describe('reading width persistence', () => {
  it('parses valid values and rejects corrupt ones', () => {
    expect(parseReadingWidth('720')).toBe(720);
    expect(parseReadingWidth(' 481 ')).toBe(481);
    expect(parseReadingWidth('120')).toBe(READING_WIDTH_MIN);
    for (const raw of [null, undefined, '', 'abc', '0', '-20', 'NaN', 'Infinity']) {
      expect(parseReadingWidth(raw)).toBeNull();
    }
  });

  it('serialises integers and the full-width flag', () => {
    expect(serializeReadingWidth(719.6)).toBe('720');
    expect(serializeReadingFullWidth(true)).toBe('true');
    expect(serializeReadingFullWidth(false)).toBe('false');
    expect(parseReadingFullWidth('true')).toBe(true);
    expect(parseReadingFullWidth('false')).toBe(false);
    expect(parseReadingFullWidth(null)).toBe(false);
    expect(parseReadingFullWidth('yes')).toBe(false);
  });

  it('reads defaults when storage is missing or holds corrupt values', () => {
    expect(readReadingPreferences(null)).toEqual({ width: READING_WIDTH_DEFAULT, fullWidth: false });
    const corrupt = fakeStorage({
      [READING_WIDTH_STORAGE_KEY]: '{"width": 900}',
      [READING_FULL_WIDTH_STORAGE_KEY]: 'TRUE',
    });
    expect(readReadingPreferences(corrupt)).toEqual({
      width: READING_WIDTH_DEFAULT,
      fullWidth: false,
    });
  });

  it('reads back what it writes', () => {
    const storage = fakeStorage();
    writeReadingWidth(storage, 913);
    writeReadingFullWidth(storage, true);
    expect(storage.data.get(READING_WIDTH_STORAGE_KEY)).toBe('913');
    expect(storage.getItem(READING_FULL_WIDTH_STORAGE_KEY)).toBe('true');
    expect(readReadingPreferences(storage)).toEqual({ width: 913, fullWidth: true });
  });

  it('swallows a blocked storage implementation', () => {
    const blocked: ReadingStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readReadingPreferences(blocked)).toEqual({
      width: READING_WIDTH_DEFAULT,
      fullWidth: false,
    });
    expect(() => writeReadingWidth(blocked, 800)).not.toThrow();
    expect(() => writeReadingFullWidth(blocked, true)).not.toThrow();
  });
});
