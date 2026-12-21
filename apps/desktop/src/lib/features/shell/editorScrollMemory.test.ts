import { afterEach, describe, expect, it } from 'vitest';
import {
  clearNoteScroll,
  clampScrollTop,
  EDITOR_SCROLL_MAX_ENTRIES,
  EDITOR_SCROLL_STORAGE_KEY,
  readNoteScroll,
  readScrollPositions,
  restoreScrollStep,
  saveNoteScroll,
} from './editorScrollMemory';

afterEach(() => {
  localStorage.removeItem(EDITOR_SCROLL_STORAGE_KEY);
});

describe('editor scroll memory storage', () => {
  it('saves and reads a note scroll position', () => {
    expect(readNoteScroll(1)).toBe(0);
    saveNoteScroll(1, 320.4);
    expect(readNoteScroll(1)).toBe(320);
    expect(readNoteScroll('1')).toBe(320);
    expect(readNoteScroll(2)).toBe(0);
    expect(JSON.parse(localStorage.getItem(EDITOR_SCROLL_STORAGE_KEY) ?? '{}')).toEqual({ '1': 320 });
  });

  it('ignores invalid values and malformed storage', () => {
    saveNoteScroll(1, Number.NaN);
    saveNoteScroll(1, -5);
    expect(readNoteScroll(1)).toBe(0);
    localStorage.setItem(EDITOR_SCROLL_STORAGE_KEY, '{not json');
    expect(readScrollPositions()).toEqual({});
    expect(readNoteScroll(1)).toBe(0);
    localStorage.setItem(EDITOR_SCROLL_STORAGE_KEY, JSON.stringify({ '1': 'abc', '2': -1, '3': 40 }));
    expect(readScrollPositions()).toEqual({ '3': 40 });
  });

  it('clears one note and keeps the map bounded to recent entries', () => {
    saveNoteScroll(1, 10);
    saveNoteScroll(2, 20);
    clearNoteScroll(1);
    expect(readNoteScroll(1)).toBe(0);
    expect(readNoteScroll(2)).toBe(20);

    for (let id = 0; id < EDITOR_SCROLL_MAX_ENTRIES + 25; id += 1) {
      saveNoteScroll(id, id + 1);
    }
    const map = readScrollPositions();
    expect(Object.keys(map)).toHaveLength(EDITOR_SCROLL_MAX_ENTRIES);
    // The earliest entries are evicted; the newest survives.
    expect(map['0']).toBeUndefined();
    expect(map[String(EDITOR_SCROLL_MAX_ENTRIES + 24)]).toBe(EDITOR_SCROLL_MAX_ENTRIES + 25);
  });
});

describe('scroll restore math', () => {
  it('clamps to the real scroll range and reports when content is tall enough', () => {
    expect(clampScrollTop(500, 2000, 600)).toBe(500);
    expect(clampScrollTop(1500, 2000, 600)).toBe(1400);
    expect(clampScrollTop(500, 700, 600)).toBe(100);
    expect(clampScrollTop(0, 2000, 600)).toBe(0);

    expect(restoreScrollStep(500, 2000, 600)).toEqual({ top: 500, done: true });
    expect(restoreScrollStep(500, 700, 600)).toEqual({ top: 100, done: false });
    expect(restoreScrollStep(500, 1100, 600)).toEqual({ top: 500, done: true });
    expect(restoreScrollStep(0, 2000, 600)).toEqual({ top: 0, done: true });
  });
});
