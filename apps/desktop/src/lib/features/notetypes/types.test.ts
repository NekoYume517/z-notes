import { describe, expect, it } from 'vitest';

import {
  NOTE_TYPE_META,
  NOTE_TYPE_ORDER,
  isNoteType,
  noteTypeLabel,
  parseNoteType,
} from './types';

describe('note type metadata', () => {
  it('lists every type exactly once in the declared order', () => {
    expect(NOTE_TYPE_ORDER).toEqual(['text', 'task', 'board', 'whiteboard', 'table']);
    expect(new Set(NOTE_TYPE_ORDER).size).toBe(NOTE_TYPE_ORDER.length);
    for (const type of NOTE_TYPE_ORDER) {
      expect(NOTE_TYPE_META[type].type).toBe(type);
      expect(NOTE_TYPE_META[type].label.length).toBeGreaterThan(0);
      expect(NOTE_TYPE_META[type].glyph.length).toBeGreaterThan(0);
      expect(NOTE_TYPE_META[type].description.length).toBeGreaterThan(0);
    }
  });

  it('labels the five kinds in Chinese', () => {
    expect(noteTypeLabel('text')).toBe('文本');
    expect(noteTypeLabel('task')).toBe('任务');
    expect(noteTypeLabel('board')).toBe('看板');
    expect(noteTypeLabel('whiteboard')).toBe('白板');
    expect(noteTypeLabel('table')).toBe('表格');
  });
});

describe('parseNoteType', () => {
  it('accepts the five spellings', () => {
    for (const type of NOTE_TYPE_ORDER) {
      expect(parseNoteType(type)).toBe(type);
    }
    expect(isNoteType('task')).toBe(true);
    expect(isNoteType('gallery')).toBe(false);
  });

  it('maps blank / unknown to text and the legacy canvas alias to whiteboard', () => {
    expect(parseNoteType('')).toBe('text');
    expect(parseNoteType(null)).toBe('text');
    expect(parseNoteType(undefined)).toBe('text');
    expect(parseNoteType('gallery')).toBe('text');
    expect(parseNoteType('canvas')).toBe('whiteboard');
    expect(parseNoteType('  TASK ')).toBe('task');
  });
});
