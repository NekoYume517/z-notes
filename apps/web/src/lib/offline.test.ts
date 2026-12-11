import { beforeEach, describe, expect, it, vi } from 'vitest';

import { isoFromMillis, pageFromCache, searchCache, titleFromMarkdown } from './offline';
import { MemoryCache, type CachedNote } from './cache';

function note(id: number, title: string, markdown: string, updatedAt = id): CachedNote {
  return {
    id,
    title,
    createdAt: updatedAt,
    updatedAt,
    version: `v${id}`,
    markdown,
  };
}

describe('offline projections', () => {
  it('derives a title the same way the server does', () => {
    expect(titleFromMarkdown('# 计划\n\n正文')).toBe('计划');
    expect(titleFromMarkdown('\n\n> 引用开头')).toBe('引用开头');
    expect(titleFromMarkdown('')).toBe('无标题笔记');
  });

  it('formats timestamps as ISO UTC with milliseconds', () => {
    expect(isoFromMillis(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(isoFromMillis(1_767_225_600_123)).toBe('2026-01-01T00:00:00.123Z');
    expect(isoFromMillis(Number.NaN)).toBe('1970-01-01T00:00:00.000Z');
  });

  it('pages a cached list with a cursor', () => {
    const notes = [note(1, 'A', 'a', 10), note(2, 'B', 'b', 20), note(3, 'C', 'c', 30)];
    const first = pageFromCache(notes, 'updated', true, 2, null);
    expect(first.notes.map((row) => row.id)).toEqual([3, 2]);
    expect(first.has_more).toBe(true);
    const second = pageFromCache(notes, 'updated', true, 2, first.next_cursor);
    expect(second.notes.map((row) => row.id)).toEqual([1]);
    expect(second.has_more).toBe(false);
  });

  it('searches cached titles and bodies', () => {
    const hits = searchCache(
      [note(1, '旅行计划', '去看海'), note(2, '购物', '牛奶和海盐')],
      '海',
      10,
    );
    expect(hits.map((hit) => hit.node_id)).toEqual([2, 1]);
    expect(hits.find((hit) => hit.node_id === 1)?.matched).toBe('body');
  });
});

describe('memory cache', () => {
  it('stores notes, list and the outbox', async () => {
    const cache = new MemoryCache();
    await cache.putNote(note(1, 'A', 'a'));
    expect((await cache.getNote(1))?.title).toBe('A');
    await cache.enqueue({ noteId: 1, content: 'a', queuedAt: 1 });
    expect(await cache.outboxCount()).toBe(1);
    const entries = await cache.peekOutbox();
    await cache.removeOutbox(entries[0].queueId!);
    expect(await cache.outboxCount()).toBe(0);
  });
});

beforeEach(() => {
  vi.restoreAllMocks();
});