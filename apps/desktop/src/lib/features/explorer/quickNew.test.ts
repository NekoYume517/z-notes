import { describe, expect, it, vi } from 'vitest';

import type { NoteBlockDto_Deserialize, NoteDto, TreeEntryDto } from '../../ipc/bindings';
import {
  findReusableQuickNote,
  isBlankNoteBody,
  quickNoteCandidates,
  QUICK_NOTE_TITLE,
} from './quickNew';

function entry(id: number, parentId: number | null, type: string, title: string, createdAt = '2026-01-01T00:00:00.000Z'): TreeEntryDto {
  return {
    depth: parentId === null ? 0 : 1,
    node: {
      id,
      uid: `uid-${id}`,
      parent_id: parentId,
      node_type: type,
      title,
      icon: null,
      sort: 0,
      created_at: createdAt,
      updated_at: createdAt,
      deleted: false,
    },
  };
}

function block(type: string, content: string): NoteBlockDto_Deserialize {
  return { id: 1, uid: 'b', block_type: type, sort: 0, content, props: '{}' };
}

function note(id: number, blocks: NoteBlockDto_Deserialize[]): NoteDto {
  return { node: entry(id, 1, 'note', QUICK_NOTE_TITLE).node, blocks };
}

const tree: TreeEntryDto[] = [
  entry(1, null, 'folder', '默认'),
  entry(2, 1, 'note', '未命名笔记', '2026-01-01T00:00:00.000Z'),
  entry(3, 1, 'note', '未命名笔记', '2026-01-02T00:00:00.000Z'),
  entry(4, 1, 'note', '已命名', '2026-01-03T00:00:00.000Z'),
  entry(9, null, 'folder', '工作'),
  entry(5, 9, 'note', '未命名笔记', '2026-01-04T00:00:00.000Z'),
];

describe('isBlankNoteBody', () => {
  it('treats an empty paragraph or no blocks as blank', () => {
    expect(isBlankNoteBody([])).toBe(true);
    expect(isBlankNoteBody([block('paragraph', '')])).toBe(true);
    expect(isBlankNoteBody([block('paragraph', '  \n\t ')])).toBe(true);
    expect(isBlankNoteBody([block('paragraph', ''), block('paragraph', '')])).toBe(true);
  });

  it('treats paragraphs with text as written', () => {
    expect(isBlankNoteBody([block('paragraph', '你好')])).toBe(false);
    expect(isBlankNoteBody([block('paragraph', ''), block('paragraph', 'x')])).toBe(false);
  });

  it('never treats non-paragraph content as blank, even with empty text', () => {
    expect(isBlankNoteBody([block('image', '')])).toBe(false);
    expect(isBlankNoteBody([block('table', '')])).toBe(false);
    expect(isBlankNoteBody([block('code', '')])).toBe(false);
    expect(isBlankNoteBody([block('bullet', '')])).toBe(false);
    expect(isBlankNoteBody([block('paragraph', ''), block('attachment', '')])).toBe(false);
  });
});

describe('quickNoteCandidates', () => {
  it('lists only 未命名笔记 in 默认, newest first', () => {
    expect(quickNoteCandidates(tree).map((e) => e.node.id)).toEqual([3, 2]);
  });

  it('returns nothing when the 默认 folder is missing', () => {
    expect(quickNoteCandidates([entry(9, null, 'folder', '工作')])).toEqual([]);
  });

  it('ignores notes in other folders and notes whose title changed', () => {
    const ids = quickNoteCandidates(tree).map((e) => e.node.id);
    expect(ids).not.toContain(4);
    expect(ids).not.toContain(5);
  });
});

describe('findReusableQuickNote', () => {
  it('returns the newest blank quick note without creating anything', async () => {
    const readNote = vi.fn(async (id: number) =>
      id === 3 ? note(3, [block('paragraph', '')]) : note(id, [block('paragraph', '写过的')]),
    );
    const found = await findReusableQuickNote(tree, readNote);
    expect(found?.node.id).toBe(3);
    // The newest candidate is checked first and returned immediately.
    expect(readNote).toHaveBeenCalledTimes(1);
  });

  it('skips candidates that already have content and picks the next blank one', async () => {
    const readNote = vi.fn(async (id: number) =>
      id === 3
        ? note(3, [block('paragraph', '写了一半')])
        : note(id, [block('paragraph', '')]),
    );
    const found = await findReusableQuickNote(tree, readNote);
    expect(found?.node.id).toBe(2);
    expect(readNote).toHaveBeenCalledTimes(2);
  });

  it('returns null when every quick note has content, so a new one is created', async () => {
    const readNote = vi.fn(async (id: number) => note(id, [block('paragraph', '有内容')]));
    expect(await findReusableQuickNote(tree, readNote)).toBeNull();
  });

  it('returns null when there is no candidate at all (no read calls)', async () => {
    const readNote = vi.fn(async (id: number) => note(id, []));
    expect(await findReusableQuickNote([entry(9, null, 'folder', '工作')], readNote)).toBeNull();
    expect(readNote).not.toHaveBeenCalled();
  });

  it('treats a failed read as not reusable and keeps looking', async () => {
    const readNote = vi.fn(async (id: number) => {
      if (id === 3) throw new Error('io');
      return note(id, [block('paragraph', '')]);
    });
    expect((await findReusableQuickNote(tree, readNote))?.node.id).toBe(2);
  });
});
