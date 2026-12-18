import { describe, expect, it } from 'vitest';

import {
  buildBlankMenuItems,
  buildCopyLink,
  buildMenuItems,
  buildSingleMenuItems,
  clampMenuPosition,
  menuKeyAction,
  menuNodeFromEntry,
  menuNodeFromNote,
  nextEnabledIndex,
  type ContextMenuItem,
  type MenuNode,
} from './contextMenu';

const note: MenuNode = { id: 1, title: '项目计划', nodeType: 'note' };
const folder: MenuNode = { id: 2, title: '工作', nodeType: 'folder' };

describe('single-row menu items', () => {
  it('offers new note / new folder / open / rename / move / import / export / copy-link / delete for a note', () => {
    const items = buildSingleMenuItems(note);
    expect(items.map((item) => item.id)).toEqual([
      'new-note',
      'new-folder',
      'open',
      'rename',
      'move',
      'import',
      'export',
      'copy-link',
      'delete',
    ]);
    expect(items.find((item) => item.id === 'import')?.label).toBe('导入到此处…');
    expect(items.find((item) => item.id === 'export')?.label).toBe('导出此笔记…');
    expect(items[0].label).toBe('新建笔记');
    expect(items[1].label).toBe('新建文件夹');
    const copy = items.find((item) => item.id === 'copy-link');
    expect(copy?.disabled).toBe(false);
    const del = items.find((item) => item.id === 'delete');
    expect(del?.danger).toBe(true);
    expect(del?.shortcut).toBe('Del');
    expect(del).toBe(items[items.length - 1]);
  });

  it('offers new note / new folder / rename / move / import / export / copy-link / delete for a folder', () => {
    const items = buildSingleMenuItems(folder);
    expect(items.map((item) => item.id)).toEqual([
      'new-note',
      'new-folder',
      'rename',
      'move',
      'import',
      'export',
      'copy-link',
      'delete',
    ]);
    expect(items.find((item) => item.id === 'import')?.label).toBe('导入到此处…');
    expect(items.find((item) => item.id === 'export')?.label).toBe('导出此文件夹…');
    expect(items.find((item) => item.id === 'new-note')?.label).toBe('新建笔记');
    expect(items.find((item) => item.id === 'new-folder')?.label).toBe('新建文件夹');
    expect(items.find((item) => item.id === 'rename')?.shortcut).toBe('F2');
    const copy = items.find((item) => item.id === 'copy-link');
    expect(copy?.disabled).toBe(true);
    const del = items.find((item) => item.id === 'delete');
    expect(del?.danger).toBe(true);
    expect(del).toBe(items[items.length - 1]);
  });
});

describe('buildBlankMenuItems', () => {
  it('offers new note / new folder / import / export library for blank space', () => {
    const items = buildBlankMenuItems();
    expect(items.map((item) => item.id)).toEqual(['new-note', 'new-folder', 'import', 'export-library']);
    expect(items.map((item) => item.label)).toEqual(['新建笔记', '新建文件夹', '导入…', '导出笔记库…']);
    // Tree mode (or the root of file-manager mode) has no current folder to export.
    expect(items.some((item) => item.id === 'export-folder')).toBe(false);
  });

  it('adds "导出当前文件夹…" when directory mode is inside a folder', () => {
    const items = buildBlankMenuItems({ currentFolder: true });
    expect(items.map((item) => item.id)).toEqual([
      'new-note',
      'new-folder',
      'import',
      'export-folder',
      'export-library',
    ]);
    expect(items.find((item) => item.id === 'export-folder')?.label).toBe('导出当前文件夹…');
  });
});

describe('buildMenuItems', () => {
  it('uses the single menu for one node', () => {
    expect(buildMenuItems([note])).toEqual(buildSingleMenuItems(note));
  });

  it('uses the batch menu for several nodes, counting them', () => {
    const items = buildMenuItems([note, folder, { ...note, id: 3 }]);
    expect(items.map((item) => item.id)).toEqual(['move', 'tag', 'export', 'delete']);
    expect(items[0].label).toContain('3');
    expect(items[2].label).toBe('导出选中的 3 项…');
    expect(items[3].label).toContain('3');
  });

  it('returns nothing for an empty selection', () => {
    expect(buildMenuItems([])).toEqual([]);
  });
});

describe('buildCopyLink', () => {
  it('wraps a note title in wiki-link brackets', () => {
    expect(buildCopyLink(note)).toBe('[[项目计划]]');
  });

  it('returns null for a folder', () => {
    expect(buildCopyLink(folder)).toBeNull();
  });

  it('falls back to 未命名 for a blank title', () => {
    expect(buildCopyLink({ id: 9, title: '   ', nodeType: 'note' })).toBe('[[未命名]]');
  });

  it('sanitises bracket runs so the copied link still round-trips', () => {
    // `[[` / `]]` inside a title would otherwise close / re-open the span.
    expect(buildCopyLink({ id: 1, title: 'A[[B', nodeType: 'note' })).toBe('[[A B]]');
    expect(buildCopyLink({ id: 2, title: 'A]]B', nodeType: 'note' })).toBe('[[A B]]');
    const link = buildCopyLink({ id: 3, title: '[[x]]', nodeType: 'note' });
    expect(link).toBe('[[x]]');
    // The only brackets are the wrapping pair — none survive from the title.
    expect(link?.slice(2, -2)).not.toMatch(/\[\[|\]\]/);
  });

  it('replaces line breaks with spaces instead of splitting the span', () => {
    expect(buildCopyLink({ id: 4, title: 'A\nB', nodeType: 'note' })).toBe('[[A B]]');
    expect(buildCopyLink({ id: 5, title: 'A\r\nB', nodeType: 'note' })).toBe('[[A B]]');
  });

  it('trims and collapses whitespace-only titles to 未命名', () => {
    expect(buildCopyLink({ id: 6, title: '\t\n  ', nodeType: 'note' })).toBe('[[未命名]]');
  });
});

describe('clampMenuPosition', () => {
  const VP = { width: 1024, height: 768 };

  it('leaves a menu that already fits at the cursor', () => {
    expect(clampMenuPosition(40, 60, 180, 200, VP.width, VP.height)).toEqual({
      left: 40,
      top: 60,
    });
  });

  it('pulls the menu back inside the right / bottom edge', () => {
    expect(clampMenuPosition(1000, 700, 180, 200, VP.width, VP.height)).toEqual({
      left: 1024 - 180 - 4,
      top: 768 - 200 - 4,
    });
  });

  it('pins to the margin when the menu is larger than the viewport', () => {
    expect(clampMenuPosition(500, 400, 2000, 2000, VP.width, VP.height)).toEqual({
      left: 4,
      top: 4,
    });
  });

  it('never goes above the top-left margin for negative coordinates', () => {
    expect(clampMenuPosition(-50, -10, 180, 200, VP.width, VP.height)).toEqual({
      left: 4,
      top: 4,
    });
  });
});

describe('keyboard helpers', () => {
  const items: ContextMenuItem[] = [
    { id: 'open', label: '打开' },
    { id: 'rename', label: '重命名', disabled: true },
    { id: 'move', label: '移动' },
  ];

  it('skips disabled rows going down and wraps', () => {
    expect(nextEnabledIndex(items, 0, 1)).toBe(2);
    expect(nextEnabledIndex(items, 2, 1)).toBe(0);
  });

  it('skips disabled rows going up and wraps', () => {
    expect(nextEnabledIndex(items, 2, -1)).toBe(0);
    expect(nextEnabledIndex(items, 0, -1)).toBe(2);
  });

  it('maps keys to menu actions', () => {
    expect(menuKeyAction('ArrowDown')).toBe('next');
    expect(menuKeyAction('ArrowUp')).toBe('prev');
    expect(menuKeyAction('Enter')).toBe('activate');
    expect(menuKeyAction(' ')).toBe('activate');
    expect(menuKeyAction('Escape')).toBe('close');
    expect(menuKeyAction('a')).toBe('none');
  });
});

describe('node projections', () => {
  it('projects a tree entry', () => {
    const entry = {
      depth: 0,
      node: {
        id: 7,
        uid: 'u',
        parent_id: null,
        node_type: 'note',
        title: 'T',
        icon: null,
        sort: 0,
        created_at: '',
        updated_at: '',
        deleted: false,
      },
    };
    expect(menuNodeFromEntry(entry)).toEqual({ id: 7, title: 'T', nodeType: 'note' });
  });

  it('projects a note summary', () => {
    const summary = {
      id: 8,
      uid: 'u',
      parent_id: null,
      title: 'S',
      sort: 0,
      created_at: '',
      updated_at: '',
    };
    expect(menuNodeFromNote(summary)).toEqual({ id: 8, title: 'S', nodeType: 'note' });
  });
});
