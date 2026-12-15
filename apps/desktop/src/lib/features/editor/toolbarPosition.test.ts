import { describe, expect, it } from 'vitest';
import {
  TOOLBAR_EDGE_MARGIN,
  TOOLBAR_HEIGHT_STORAGE_KEY,
  TOOLBAR_MIN_HEIGHT,
  TOOLBAR_MIN_WIDTH,
  TOOLBAR_POSITION_STORAGE_KEY,
  TOOLBAR_WIDTH_STORAGE_KEY,
  clampToolbarHeight,
  clampToolbarPosition,
  clampToolbarWidth,
  parseToolbarHeight,
  parseToolbarPosition,
  parseToolbarWidth,
  readToolbarHeight,
  readToolbarPosition,
  readToolbarWidth,
  writeToolbarHeight,
  writeToolbarPosition,
  writeToolbarWidth,
  type ToolbarPositionStorage,
} from './toolbarPosition';

const bounds = { left: 100, top: 50, right: 900, bottom: 750 };
const size = { width: 500, height: 36 };

function memoryStorage(): ToolbarPositionStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

describe('clampToolbarPosition', () => {
  it('keeps an in-bounds point rounded to whole pixels', () => {
    expect(clampToolbarPosition({ left: 220.4, top: 111.6 }, bounds, size)).toEqual({
      left: 220,
      top: 112,
    });
  });

  it('keeps the whole bar inside the editor column with the edge margin', () => {
    expect(clampToolbarPosition({ left: -500, top: -500 }, bounds, size)).toEqual({
      left: bounds.left + TOOLBAR_EDGE_MARGIN,
      top: bounds.top + TOOLBAR_EDGE_MARGIN,
    });
    expect(clampToolbarPosition({ left: 5000, top: 5000 }, bounds, size)).toEqual({
      left: bounds.right - TOOLBAR_EDGE_MARGIN - size.width,
      top: bounds.bottom - TOOLBAR_EDGE_MARGIN - size.height,
    });
  });

  it('pins to the top-left instead of inverting when the bar is larger than the bounds', () => {
    const tiny = { left: 0, top: 0, right: 200, bottom: 20 };
    expect(clampToolbarPosition({ left: 80, top: 10 }, tiny, size)).toEqual({
      left: TOOLBAR_EDGE_MARGIN,
      top: TOOLBAR_EDGE_MARGIN,
    });
  });
});

describe('toolbar position persistence', () => {
  it('parses only finite numeric left/top pairs', () => {
    expect(parseToolbarPosition(null)).toBeNull();
    expect(parseToolbarPosition('')).toBeNull();
    expect(parseToolbarPosition('nope')).toBeNull();
    expect(parseToolbarPosition('[1,2]')).toBeNull();
    expect(parseToolbarPosition('{"left":"1","top":2}')).toBeNull();
    expect(parseToolbarPosition('{"left":1e999,"top":2}')).toBeNull();
    expect(parseToolbarPosition('{"left":10,"top":20}')).toEqual({ left: 10, top: 20 });
  });

  it('round-trips through storage and removes the key when docked', () => {
    const storage = memoryStorage();
    expect(readToolbarPosition(storage)).toBeNull();
    writeToolbarPosition(storage, { left: 240, top: 96 });
    expect(storage.data.get(TOOLBAR_POSITION_STORAGE_KEY)).toBe('{"left":240,"top":96}');
    expect(readToolbarPosition(storage)).toEqual({ left: 240, top: 96 });
    writeToolbarPosition(storage, null);
    expect(storage.data.has(TOOLBAR_POSITION_STORAGE_KEY)).toBe(false);
    expect(readToolbarPosition(storage)).toBeNull();
  });

  it('degrades to docked when storage throws', () => {
    const throwing: ToolbarPositionStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readToolbarPosition(throwing)).toBeNull();
    expect(() => writeToolbarPosition(throwing, { left: 1, top: 2 })).not.toThrow();
    expect(readToolbarPosition(null)).toBeNull();
    expect(() => writeToolbarPosition(null, { left: 1, top: 2 })).not.toThrow();
  });
});


describe('clampToolbarWidth', () => {
  it('keeps widths inside the allowed range, rounding and clamping', () => {
    expect(clampToolbarWidth(420.6, 700)).toBe(421);
    expect(clampToolbarWidth(50, 700)).toBe(TOOLBAR_MIN_WIDTH);
    expect(clampToolbarWidth(900, 700)).toBe(700);
    expect(clampToolbarWidth(Number.NaN, 700)).toBe(TOOLBAR_MIN_WIDTH);
  });

  it('never inverts the range when the available width is smaller than the minimum', () => {
    expect(clampToolbarWidth(500, 120)).toBe(TOOLBAR_MIN_WIDTH);
  });
});

describe('toolbar width persistence', () => {
  it('parses only finite positive widths', () => {
    expect(parseToolbarWidth(null)).toBeNull();
    expect(parseToolbarWidth('')).toBeNull();
    expect(parseToolbarWidth('abc')).toBeNull();
    expect(parseToolbarWidth('0')).toBeNull();
    expect(parseToolbarWidth('-40')).toBeNull();
    expect(parseToolbarWidth('Infinity')).toBeNull();
    expect(parseToolbarWidth('560')).toBe(560);
  });

  it('round-trips through storage and removes the key for auto width', () => {
    const storage = memoryStorage();
    expect(readToolbarWidth(storage)).toBeNull();
    writeToolbarWidth(storage, 512.4);
    expect(storage.data.get(TOOLBAR_WIDTH_STORAGE_KEY)).toBe('512');
    expect(readToolbarWidth(storage)).toBe(512);
    writeToolbarWidth(storage, null);
    expect(storage.data.has(TOOLBAR_WIDTH_STORAGE_KEY)).toBe(false);
    expect(readToolbarWidth(storage)).toBeNull();
  });

  it('degrades to auto width when storage throws', () => {
    const throwing: ToolbarPositionStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readToolbarWidth(throwing)).toBeNull();
    expect(() => writeToolbarWidth(throwing, 400)).not.toThrow();
    expect(readToolbarWidth(null)).toBeNull();
    expect(() => writeToolbarWidth(null, 400)).not.toThrow();
  });
});


describe('clampToolbarHeight and persistence', () => {
  it('clamps heights into the allowed range', () => {
    expect(clampToolbarHeight(320.6, 600)).toBe(321);
    expect(clampToolbarHeight(50, 600)).toBe(TOOLBAR_MIN_HEIGHT);
    expect(clampToolbarHeight(900, 600)).toBe(600);
    expect(clampToolbarHeight(Number.NaN, 600)).toBe(TOOLBAR_MIN_HEIGHT);
    expect(clampToolbarHeight(500, 100)).toBe(TOOLBAR_MIN_HEIGHT);
  });

  it('parses and round-trips vertical height with safe fallbacks', () => {
    expect(parseToolbarHeight(null)).toBeNull();
    expect(parseToolbarHeight('abc')).toBeNull();
    expect(parseToolbarHeight('0')).toBeNull();
    expect(parseToolbarHeight('-10')).toBeNull();
    expect(parseToolbarHeight('360')).toBe(360);
    const storage = memoryStorage();
    writeToolbarHeight(storage, 360.4);
    expect(storage.data.get(TOOLBAR_HEIGHT_STORAGE_KEY)).toBe('360');
    expect(readToolbarHeight(storage)).toBe(360);
    writeToolbarHeight(storage, null);
    expect(readToolbarHeight(storage)).toBeNull();
    expect(readToolbarHeight(null)).toBeNull();
  });
});
