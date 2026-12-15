import { describe, expect, it } from 'vitest';

import type { TrashEntryDto } from './trashApi';
import {
  daysLeft,
  describeAge,
  filterEntries,
  parentPath,
  RETENTION_DAYS,
  trashSummary,
} from './trashLogic';

function entry(overrides: Partial<TrashEntryDto> = {}): TrashEntryDto {
  return {
    uid: 'uid-1',
    node_id: 1,
    title: '路线图',
    node_type: 'note',
    original_parent_id: null,
    original_sort: 0,
    original_path: '项目 / 路线图',
    deleted_at: '2026-12-10T12:00:00.000Z',
    node_count: 1,
    block_count: 1,
    ...overrides,
  };
}

describe('trash helpers', () => {
  const now = Date.parse('2026-12-10T12:30:00.000Z');

  it('describes the age of a deletion', () => {
    expect(describeAge('2026-12-10T12:29:45.000Z', now)).toBe('刚刚');
    expect(describeAge('2026-12-10T12:25:00.000Z', now)).toBe('5 分钟前');
    expect(describeAge('2026-12-10T10:30:00.000Z', now)).toBe('2 小时前');
    expect(describeAge('2026-12-07T12:30:00.000Z', now)).toBe('3 天前');
  });

  it('counts the retention window down to zero', () => {
    expect(RETENTION_DAYS).toBe(30);
    expect(daysLeft('2026-12-10T12:30:00.000Z', now)).toBe(30);
    expect(daysLeft('2026-11-11T12:30:00.000Z', now)).toBe(1);
    expect(daysLeft('2026-11-10T12:30:00.000Z', now)).toBe(0);
    expect(daysLeft('2026-01-01T00:00:00.000Z', now)).toBe(0);
  });

  it('keeps the full window for an unreadable timestamp', () => {
    expect(describeAge('not-a-date', now)).toBe('刚刚');
    expect(daysLeft('not-a-date', now)).toBe(RETENTION_DAYS);
  });

  it('filters case-insensitively across title, path and type', () => {
    const entries = [
      entry({ uid: 'a', title: '路线图' }),
      entry({ uid: 'b', title: 'Meeting', original_path: 'Work / Meeting' }),
      entry({ uid: 'c', title: '照片', node_type: 'folder', original_path: '资料 / 照片' }),
    ];
    expect(filterEntries(entries, '')).toEqual(entries);
    expect(filterEntries(entries, '路线').map((item) => item.uid)).toEqual(['a']);
    expect(filterEntries(entries, 'WORK').map((item) => item.uid)).toEqual(['b']);
    expect(filterEntries(entries, 'folder').map((item) => item.uid)).toEqual(['c']);
    expect(filterEntries(entries, 'missing')).toEqual([]);
  });

  it('summarises the recoverable nodes and blocks', () => {
    expect(trashSummary([])).toEqual({ count: 0, nodes: 0, blocks: 0 });
    expect(
      trashSummary([
        entry({ uid: 'a', node_count: 3, block_count: 5 }),
        entry({ uid: 'b', node_count: 1, block_count: 2 }),
      ]),
    ).toEqual({ count: 2, nodes: 4, blocks: 7 });
  });

  it('derives the parent location without repeating the entry title', () => {
    expect(parentPath({ title: '路线图', original_path: '项目 / 路线图' })).toBe('项目');
    expect(parentPath({ title: '日记', original_path: '2026年 / 7月 / 日记' })).toBe('2026年 / 7月');
    expect(parentPath({ title: '123', original_path: '123' })).toBe('根目录');
    expect(parentPath({ title: '根目录笔记', original_path: '' })).toBe('根目录');
    expect(parentPath({ title: '未命名', original_path: 'inbox / 已改名' })).toBe('inbox / 已改名');
  });
});
