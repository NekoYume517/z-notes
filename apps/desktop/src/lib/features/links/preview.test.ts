// Preview-card helpers (N72): title/id resolution, silent degradation and the
// explicit empty state. These are the DOM-free pieces behind NoteHoverPreview,
// so the failure/empty branches are pinned without mounting a component.

import { describe, expect, it, vi } from 'vitest';

import type { LinksApi } from './linksApi';
import { EMPTY_PREVIEW, loadPreview, previewExcerptLabel } from './preview';

function stub(overrides: Partial<LinksApi> = {}): LinksApi {
  return {
    listBacklinks: async () => [],
    listUnresolvedLinks: async () => [],
    completeLinks: async () => [],
    retargetLinks: async () => 0,
    notePreview: async () => ({ id: 0, title: '', excerpt: '' }),
    preview: async () => null,
    ...overrides,
  };
}

describe('loadPreview', () => {
  it('resolves a [[title]] through api.preview and trims it', async () => {
    const preview = vi.fn(async (_dbPath: string, _title: string) => ({
      id: 3,
      title: '项目计划',
      excerpt: '正文摘要',
    }));
    const api = stub({ preview });
    await expect(
      loadPreview(api, '/vault.db', { kind: 'title', title: '  项目计划  ' }),
    ).resolves.toEqual({ id: 3, title: '项目计划', excerpt: '正文摘要' });
    expect(preview).toHaveBeenCalledWith('/vault.db', '项目计划');
  });

  it('returns null for a blank title without touching the backend', async () => {
    const preview = vi.fn();
    const api = stub({ preview });
    await expect(loadPreview(api, '/vault.db', { kind: 'title', title: '   ' })).resolves.toBeNull();
    expect(preview).not.toHaveBeenCalled();
  });

  it('returns null when the api has no preview capability', async () => {
    const api = stub({ preview: undefined });
    await expect(loadPreview(api, '/vault.db', { kind: 'title', title: 'x' })).resolves.toBeNull();
  });

  it('degrades silently when a title lookup rejects', async () => {
    const api = stub({
      preview: vi.fn(async () => {
        throw new Error('backend down');
      }),
    });
    await expect(loadPreview(api, '/vault.db', { kind: 'title', title: 'x' })).resolves.toBeNull();
  });

  it('resolves a note id through notePreview', async () => {
    const notePreview = vi.fn(async (_dbPath: string, noteId: number) => ({
      id: noteId,
      title: '目标笔记',
      excerpt: '',
    }));
    const api = stub({ notePreview });
    await expect(loadPreview(api, '/vault.db', { kind: 'id', noteId: 7 })).resolves.toEqual({
      id: 7,
      title: '目标笔记',
      excerpt: '',
    });
    expect(notePreview).toHaveBeenCalledWith('/vault.db', 7);
  });

  it('degrades silently when notePreview rejects', async () => {
    const api = stub({
      notePreview: vi.fn(async () => {
        throw new Error('gone');
      }),
    });
    await expect(loadPreview(api, '/vault.db', { kind: 'id', noteId: 7 })).resolves.toBeNull();
  });
});

describe('previewExcerptLabel', () => {
  it('shows an explicit empty state when there is no body', () => {
    expect(previewExcerptLabel({ id: 1, title: 't', excerpt: '   ' })).toBe(EMPTY_PREVIEW);
    expect(previewExcerptLabel(null)).toBe(EMPTY_PREVIEW);
  });

  it('returns the trimmed excerpt text when present', () => {
    expect(previewExcerptLabel({ id: 1, title: 't', excerpt: '  hello  ' })).toBe('hello');
  });
});
