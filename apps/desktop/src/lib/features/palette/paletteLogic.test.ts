import { describe, expect, it } from 'vitest';

import { CommandRegistry, type CommandDefinition } from '../../commands/registry';
import {
  clampIndex,
  commandItems,
  highlightSegments,
  noteItems,
  noteSubtitle,
  stepIndex,
} from './paletteLogic';
import type { PaletteNote } from './noteSource';

function notes(): PaletteNote[] {
  return [
    { id: 1, title: 'Alpha 计划', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 2, title: 'Beta 记录', updatedAt: '2026-02-01T00:00:00Z' },
    { id: 3, title: 'Gamma 归档', updatedAt: '2026-03-01T00:00:00Z' },
    { id: 4, title: '无标题占位', updatedAt: '2026-03-02T00:00:00Z' },
  ];
}

function registryWith(commands: CommandDefinition[]): CommandRegistry {
  const registry = new CommandRegistry(null);
  registry.registerAll(commands);
  return registry;
}

describe('commandItems', () => {
  it('maps registry matches to palette rows with display metadata', () => {
    const registry = registryWith([
      {
        id: 'note.new',
        title: '新建笔记',
        category: '笔记',
        icon: 'plus',
        shortcut: 'Ctrl+N',
        run: () => {},
      },
    ]);
    const rows = commandItems(registry, '新建');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'command:note.new',
      kind: 'command',
      title: '新建笔记',
      subtitle: '笔记',
      icon: 'plus',
      shortcut: 'Ctrl+N',
    });
    expect(rows[0].command?.id).toBe('note.new');
    expect(rows[0].positions.length).toBeGreaterThan(0);
  });

  it('returns every command for an empty query', () => {
    const registry = registryWith([
      { id: 'a', title: '命令 A', category: '测试', run: () => {} },
      { id: 'b', title: '命令 B', category: '测试', run: () => {} },
    ]);
    expect(commandItems(registry, '').map((row) => row.id)).toEqual([
      'command:a',
      'command:b',
    ]);
  });
});

describe('noteItems', () => {
  it('puts recently opened notes first when the query is empty', () => {
    const rows = noteItems(notes(), '', [1, 3]);
    expect(rows.map((row) => row.noteId)).toEqual([1, 3, 4, 2]);
    expect(rows[0].id).toBe('note:1');
    expect(rows[0].kind).toBe('note');
    expect(rows[0].subtitle).toBe('2026-01-01');
    expect(rows.every((row) => row.score === 0)).toBe(true);
  });

  it('falls back to updatedAt descending without recents', () => {
    const rows = noteItems(notes(), '', []);
    expect(rows.map((row) => row.noteId)).toEqual([4, 3, 2, 1]);
  });

  it('ranks fuzzy title matches by score and highlights them', () => {
    const rows = noteItems(notes(), 'gmm', [1]);
    expect(rows).toHaveLength(1);
    expect(rows[0].noteId).toBe(3);
    expect(rows[0].positions).toEqual([0, 2, 3]);
  });

  it('uses recency as the tie-breaker for equal scores', () => {
    const tied = [
      { id: 1, title: 'xza', updatedAt: '2026-01-01T00:00:00Z' },
      { id: 2, title: 'yza', updatedAt: '2026-01-01T00:00:00Z' },
    ];
    const rows = noteItems(tied, 'a', [2]);
    expect(rows[0].noteId).toBe(2);
    expect(rows[1].noteId).toBe(1);
  });

  it('never returns more than the limit and tolerates zero', () => {
    expect(noteItems(notes(), '', [], 2)).toHaveLength(2);
    expect(noteItems(notes(), '', [], 0)).toEqual([]);
    expect(noteItems([], '', [])).toEqual([]);
    expect(noteItems(notes(), 'zzz', [])).toEqual([]);
  });
});

describe('noteSubtitle', () => {
  it('formats an ISO date and falls back for unknown shapes', () => {
    expect(noteSubtitle('2026-12-10T08:00:00Z')).toBe('2026-12-10');
    expect(noteSubtitle('')).toBe('笔记');
    expect(noteSubtitle('刚刚')).toBe('笔记');
  });
});

describe('highlightSegments', () => {
  it('merges adjacent matches and keeps the rest plain', () => {
    expect(highlightSegments('abcdef', [1, 2, 4])).toEqual([
      { text: 'a', match: false },
      { text: 'bc', match: true },
      { text: 'd', match: false },
      { text: 'e', match: true },
      { text: 'f', match: false },
    ]);
  });

  it('handles leading, trailing and absent matches', () => {
    expect(highlightSegments('ab', [0])).toEqual([
      { text: 'a', match: true },
      { text: 'b', match: false },
    ]);
    expect(highlightSegments('ab', [1])).toEqual([
      { text: 'a', match: false },
      { text: 'b', match: true },
    ]);
    expect(highlightSegments('ab', [])).toEqual([{ text: 'ab', match: false }]);
    expect(highlightSegments('', [])).toEqual([]);
  });

  it('ignores out-of-range and duplicate positions', () => {
    expect(highlightSegments('ab', [-1, 0, 0, 9])).toEqual([
      { text: 'a', match: true },
      { text: 'b', match: false },
    ]);
  });
});

describe('selection math', () => {
  it('clamps an index into range', () => {
    expect(clampIndex(-3, 4)).toBe(0);
    expect(clampIndex(9, 4)).toBe(3);
    expect(clampIndex(2, 4)).toBe(2);
    expect(clampIndex(0, 0)).toBe(-1);
  });

  it('steps with wrapping at both ends', () => {
    expect(stepIndex(0, -1, 3)).toBe(2);
    expect(stepIndex(2, 1, 3)).toBe(0);
    expect(stepIndex(0, 1, 3)).toBe(1);
    expect(stepIndex(1, 5, 3)).toBe(0);
    expect(stepIndex(0, 1, 0)).toBe(-1);
  });
});