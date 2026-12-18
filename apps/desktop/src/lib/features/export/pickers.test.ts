import { describe, expect, it, vi } from 'vitest';

import {
  noteSaveDefaultPath,
  pickDirectory,
  pickMarkdownFile,
  pickMarkdownFiles,
  pickNoteSavePath,
  toPaths,
} from './pickers';

describe('toPaths', () => {
  it('normalises string, list and cancel results', () => {
    expect(toPaths(null)).toEqual([]);
    expect(toPaths(undefined)).toEqual([]);
    expect(toPaths('')).toEqual([]);
    expect(toPaths('D:/notes')).toEqual(['D:/notes']);
    expect(toPaths(['a.md', '', 'b.md'])).toEqual(['a.md', 'b.md']);
  });
});

describe('pickDirectory', () => {
  it('opens the native directory picker for one folder and returns its path', async () => {
    const open = vi.fn(async () => 'D:/vault/dir');
    const picked = await pickDirectory('选择文件夹', { open });
    expect(picked).toBe('D:/vault/dir');
    expect(open).toHaveBeenCalledWith({ title: '选择文件夹', directory: true, multiple: false });
  });

  it('returns null when the user cancels', async () => {
    const open = vi.fn(async () => null);
    expect(await pickDirectory('选择文件夹', { open })).toBeNull();
  });
});

describe('pickMarkdownFiles', () => {
  it('opens a multi-select file picker filtered to Markdown', async () => {
    const open = vi.fn(async () => ['D:/a.md', 'D:/b.md']);
    const picked = await pickMarkdownFiles('选择 Markdown', { open });
    expect(picked).toEqual(['D:/a.md', 'D:/b.md']);
    expect(open).toHaveBeenCalledWith({
      title: '选择 Markdown',
      multiple: true,
      directory: false,
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
    });
  });

  it('returns an empty list when cancelled', async () => {
    const open = vi.fn(async () => null);
    expect(await pickMarkdownFiles('x', { open })).toEqual([]);
  });
});

describe('pickMarkdownFile', () => {
  it('asks for a single Markdown file', async () => {
    const open = vi.fn(async () => 'D:/one.md');
    expect(await pickMarkdownFile('x', { open })).toBe('D:/one.md');
    expect(open).toHaveBeenCalledWith({
      title: 'x',
      multiple: false,
      directory: false,
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
    });
    expect(await pickMarkdownFile('x', { open: vi.fn(async () => null) })).toBeNull();
  });
});

describe('pickNoteSavePath', () => {
  it('uses the native save dialog with a .md filter', async () => {
    const save = vi.fn(async () => 'D:/out/周报导出.md');
    const picked = await pickNoteSavePath('导出笔记', '周报导出.md', { save });
    expect(picked).toBe('D:/out/周报导出.md');
    expect(save).toHaveBeenCalledWith({
      title: '导出笔记',
      defaultPath: '周报导出.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
  });

  it('returns null on cancel or blank path', async () => {
    expect(await pickNoteSavePath('t', 'a.md', { save: vi.fn(async () => null) })).toBeNull();
    expect(await pickNoteSavePath('t', 'a.md', { save: vi.fn(async () => '  ') })).toBeNull();
  });
});

describe('noteSaveDefaultPath', () => {
  it('builds a safe .md default file name from a note title', () => {
    expect(noteSaveDefaultPath('周报')).toBe('周报.md');
    expect(noteSaveDefaultPath('a/b:c?')).toBe('a_b_c_.md');
    expect(noteSaveDefaultPath('   ')).toBe('未命名.md');
    expect(noteSaveDefaultPath('title. ')).toBe('title.md');
  });
});
