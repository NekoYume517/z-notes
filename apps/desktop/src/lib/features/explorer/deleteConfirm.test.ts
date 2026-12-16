import { describe, expect, it } from 'vitest';

import { buildDeleteConfirm, TRASH_RECOVERY_DETAIL } from './deleteConfirm';

describe('buildDeleteConfirm', () => {
  it('names a single folder inside quotes', () => {
    expect(buildDeleteConfirm({ kind: 'folder', title: '项目资料' })).toEqual({
      heading: '文件夹“项目资料”将会被放入回收站',
      detail: '30天内可恢复或在回收站中永久删除',
    });
  });

  it('names a single note inside quotes', () => {
    expect(buildDeleteConfirm({ kind: 'note', title: '周报' })).toEqual({
      heading: '笔记“周报”将会被放入回收站',
      detail: TRASH_RECOVERY_DETAIL,
    });
  });

  it('counts a mixed explorer batch as items', () => {
    expect(buildDeleteConfirm({ kind: 'items', count: 3 }).heading).toBe(
      '选中的 3 项将会被放入回收站',
    );
  });

  it('counts a note-list batch as notes', () => {
    expect(buildDeleteConfirm({ kind: 'notes', count: 4 }).heading).toBe(
      '选中的 4 条笔记将会被放入回收站',
    );
  });

  it('falls back to 未命名 for blank or missing titles', () => {
    expect(buildDeleteConfirm({ kind: 'folder', title: '   ' }).heading).toBe(
      '文件夹“未命名”将会被放入回收站',
    );
    expect(buildDeleteConfirm({ kind: 'note' }).heading).toBe(
      '笔记“未命名”将会被放入回收站',
    );
    expect(buildDeleteConfirm({ kind: 'note', title: undefined }).heading).toBe(
      '笔记“未命名”将会被放入回收站',
    );
  });

  it('keeps quotes and special characters in the title verbatim', () => {
    expect(buildDeleteConfirm({ kind: 'note', title: 'A“B” <C> & D' }).heading).toBe(
      '笔记“A“B” <C> & D”将会被放入回收站',
    );
    expect(buildDeleteConfirm({ kind: 'folder', title: ' 保留空格 ' }).heading).toBe(
      '文件夹“保留空格”将会被放入回收站',
    );
  });
});
