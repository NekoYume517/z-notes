import { describe, expect, it } from 'vitest';
import {
  TOOLBAR_EDGE_MARGIN,
  TOOLBAR_POSITION_STORAGE_KEY,
  clampToolbarPosition,
  parseToolbarPosition,
  readToolbarPosition,
  writeToolbarPosition,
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
