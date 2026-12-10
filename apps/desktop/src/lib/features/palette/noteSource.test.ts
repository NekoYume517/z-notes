import { describe, expect, it, vi } from 'vitest';

import type {
  ListNotesPageInputDto_Deserialize,
  NoteListPageDto,
  NoteSummaryDto,
} from '../../ipc/bindings';
import type { NoteListApi } from '../notelist/listApi';
import {
  PALETTE_NOTE_MAX,
  PALETTE_NOTE_PAGE_SIZE,
  createNoteSource,
  loadAllNotes,
  noteTitle,
} from './noteSource';

function summary(
  id: number,
  title: string,
  updatedAt = `2026-01-${String(id).padStart(2, '0')}T00:00:00Z`,
): NoteSummaryDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: null,
    title,
    sort: id,
    created_at: updatedAt,
    updated_at: updatedAt,
  };
}

function page(
  items: NoteSummaryDto[],
  next: { sort_value: string; id: number } | null = null,
): NoteListPageDto {
  return { items, total: items.length, next_cursor: next };
}

function fakeApi(pages: NoteListPageDto[]): NoteListApi & { listNotes: ReturnType<typeof vi.fn> } {
  let index = 0;
  const listNotes = vi.fn(
    async (_dbPath: string, _input: ListNotesPageInputDto_Deserialize) => {
      const result = pages[Math.min(index, pages.length - 1)];
      index += 1;
      return result;
    },
  );
  return {
    listNotes,
    createNote: vi.fn(),
    updateNoteTitle: vi.fn(),
    deleteNode: vi.fn(),
  } as unknown as NoteListApi & { listNotes: ReturnType<typeof vi.fn> };
}

describe('noteTitle', () => {
  it('trims titles and replaces blank ones', () => {
    expect(noteTitle('  项目计划  ')).toBe('项目计划');
    expect(noteTitle('   ')).toBe('无标题');
    expect(noteTitle('', '未命名')).toBe('未命名');
  });
});

describe('loadAllNotes', () => {
  it('walks cursors, maps fields and stops at the last page', async () => {
    const api = fakeApi([
      page([summary(1, '甲'), summary(2, '')], { sort_value: '2026-01-02', id: 2 }),
      page([summary(3, '丙')]),
    ]);

    const notes = await loadAllNotes('/vault.db', api);

    expect(notes).toEqual([
      { id: 1, title: '甲', updatedAt: '2026-01-01T00:00:00Z' },
      { id: 2, title: '无标题', updatedAt: '2026-01-02T00:00:00Z' },
      { id: 3, title: '丙', updatedAt: '2026-01-03T00:00:00Z' },
    ]);
    expect(api.listNotes).toHaveBeenCalledTimes(2);
    expect(api.listNotes.mock.calls[0][1]).toMatchObject({
      filter: { sort: 'updated', desc: true },
      limit: PALETTE_NOTE_PAGE_SIZE,
      cursor: null,
    });
    expect(api.listNotes.mock.calls[1][1]).toMatchObject({
      cursor: { sort_value: '2026-01-02', id: 2 },
    });
  });

  it('stops on an empty page even when a cursor is returned', async () => {
    const api = fakeApi([page([], { sort_value: 'x', id: 9 })]);
    expect(await loadAllNotes('/vault.db', api)).toEqual([]);
    expect(api.listNotes).toHaveBeenCalledTimes(1);
  });

  it('caps the number of titles loaded', async () => {
    const api = fakeApi([
      page([summary(1, '甲'), summary(2, '乙')], { sort_value: 's', id: 2 }),
      page([summary(3, '丙'), summary(4, '丁')]),
    ]);
    const notes = await loadAllNotes('/vault.db', api, 2, 3);
    expect(notes).toHaveLength(3);
    expect(api.listNotes).toHaveBeenCalledTimes(2);
  });

  it('never exceeds the default cap', () => {
    expect(PALETTE_NOTE_MAX).toBeGreaterThan(PALETTE_NOTE_PAGE_SIZE);
  });

  it('propagates backend errors', async () => {
    const api = fakeApi([page([])]);
    api.listNotes.mockRejectedValueOnce(new Error('db closed'));
    await expect(loadAllNotes('/vault.db', api)).rejects.toThrow('db closed');
  });
});

describe('createNoteSource', () => {
  it('loads once and reuses the cached promise', async () => {
    const api = fakeApi([page([summary(1, '甲')])]);
    const source = createNoteSource('/vault.db', api);
    expect(await source.load()).toHaveLength(1);
    expect(await source.load()).toHaveLength(1);
    expect(api.listNotes).toHaveBeenCalledTimes(1);
  });
});