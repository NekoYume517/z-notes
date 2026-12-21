import { describe, expect, it } from 'vitest';

import type {
  ListNotesInputDto_Deserialize,
  NodeDto,
  NoteDto,
  NotePageDto,
  NoteSummaryDto,
  TreeEntryDto,
} from '../../ipc/bindings';
import { NotesStore } from '../../stores/notes';
import type { ExplorerApi } from './treeApi';

function node(
  id: number,
  parentId: number | null,
  nodeType: string,
  title: string,
): NodeDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: parentId,
    node_type: nodeType,
    title,
    icon: null,
    sort: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    deleted: false,
  };
}

function entry(id: number, parentId: number | null, nodeType: string, title: string): TreeEntryDto {
  return { node: node(id, parentId, nodeType, title), depth: parentId === null ? 0 : 1 };
}

function summary(id: number, title: string): NoteSummaryDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: null,
    title,
    sort: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-02T00:00:00.000Z',
  };
}

function noteDto(id: number, title: string): NoteDto {
  return { node: node(id, null, 'note', title), blocks: [] };
}

interface Recorder {
  calls: string[];
  pages: ListNotesInputDto_Deserialize[];
  api: ExplorerApi;
}

function makeApi(): Recorder {
  const calls: string[] = [];
  const pages: ListNotesInputDto_Deserialize[] = [];
  const tree: TreeEntryDto[] = [
    entry(1, null, 'folder', 'Folder'),
    entry(2, 1, 'note', 'Note'),
    entry(3, 2, 'note', 'Grandchild'),
  ];

  /** `id` plus every row transitively parented under it. */
  function subtreeIds(id: number): Set<number> {
    const ids = new Set<number>([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const row of tree) {
        const parent = row.node.parent_id;
        if (parent != null && ids.has(parent) && !ids.has(row.node.id)) {
          ids.add(row.node.id);
          grew = true;
        }
      }
    }
    return ids;
  }

  const api: ExplorerApi = {
    async listTree() {
      calls.push('listTree');
      // The backend tree no longer contains a soft-deleted subtree.
      return tree.filter((row) => !row.node.deleted);
    },
    async createNode(_db, parentId, nodeType, title) {
      calls.push('createNode');
      return node(9, parentId, nodeType, title);
    },
    async renameNode(_db, id, title) {
      calls.push('renameNode');
      return node(id, null, 'note', title);
    },
    async moveNode(_db, id, newParentId) {
      calls.push('moveNode');
      return node(id, newParentId, 'folder', 'x');
    },
    async reorderNode(_db, id, newSort) {
      calls.push('reorderNode');
      return node(id, null, 'folder', `sort-${newSort}`);
    },
    async deleteNode(_db, id) {
      calls.push('deleteNode');
      // Mirror the backend: a soft delete removes the node and its whole
      // subtree from the tree listing.
      const gone = subtreeIds(id);
      for (const row of tree) {
        if (gone.has(row.node.id)) {
          row.node.deleted = true;
        }
      }
      return true;
    },
    async createNote(_db, _parentId, title) {
      calls.push('createNote');
      return noteDto(20, title);
    },
    async getNote(_db, id) {
      calls.push('getNote');
      return noteDto(id, 'Loaded');
    },
    async updateNoteTitle(_db, id, title) {
      calls.push('updateNoteTitle');
      return noteDto(id, title);
    },
    async listNotes(_db, page) {
      calls.push('listNotes');
      pages.push(page);
      if (page.cursor == null) {
        const first: NotePageDto = {
          notes: [summary(2, 'Note')],
          next_cursor: { sort_value: 'v2', id: 2 },
          has_more: true,
        };
        return first;
      }
      return {
        notes: [summary(3, 'Second')],
        next_cursor: null,
        has_more: false,
      };
    },
  };

  return { calls, pages, api };
}

describe('NotesStore loading', () => {
  it('loads the tree and first note page for a database', async () => {
    const { api, calls } = makeApi();
    const store = new NotesStore(api);

    await store.setDbPath('/vault/index.db');

    expect(store.dbPath).toBe('/vault/index.db');
    expect(store.tree.map((e) => e.node.id)).toEqual([1, 2, 3]);
    expect(store.notes.map((n) => n.id)).toEqual([2]);
    expect(store.hasMore).toBe(true);
    expect(store.cursor).toEqual({ sort_value: 'v2', id: 2 });
    expect(calls).toContain('listTree');
    expect(calls).toContain('listNotes');
  });

  it('appends the next page and clears the cursor at the end', async () => {
    const { api, pages } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');

    await store.loadMore();

    expect(store.notes.map((n) => n.id)).toEqual([2, 3]);
    expect(store.hasMore).toBe(false);
    expect(store.cursor).toBeNull();
    // The second request echoed the first page's cursor.
    expect(pages[1].cursor).toEqual({ sort_value: 'v2', id: 2 });
  });

  it('reloads from the top when the sort changes', async () => {
    const { api, pages } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');

    await store.setSort('title', false);

    expect(store.sort).toBe('title');
    expect(store.desc).toBe(false);
    const last = pages[pages.length - 1];
    expect(last.sort).toBe('title');
    expect(last.desc).toBe(false);
    expect(last.cursor).toBeNull();
  });
});

describe('folder scope', () => {
  it('includes nested notes outside the loaded page and composes with tags', () => {
    const store = new NotesStore(makeApi().api);
    store.notes = [summary(5, 'Outside')];
    store.tree = [
      entry(1, null, 'folder', 'Projects'),
      entry(2, 1, 'note', 'B'),
      entry(3, 1, 'folder', 'Nested'),
      { ...entry(4, 3, 'note', 'A'), depth: 2 },
      entry(5, null, 'note', 'Outside'),
    ];
    store.folderId = 1;
    store.sort = 'title';
    store.desc = false;
    expect(store.filteredNotes.map(n => n.id)).toEqual([4, 2]);
    store.setFilterNoteIds([2, 5]);
    expect(store.filteredNotes.map(n => n.id)).toEqual([2]);
    store.folderId = null;
    expect(store.filteredNotes.map(n => n.id)).toEqual([5]);
  });
});

describe('NotesStore mutations', () => {
  it('ignores an older note response that arrives after a second selection', async () => {
    const { api } = makeApi();
    let finish!: (note: NoteDto) => void;
    api.getNote = async (_, id) => id === 1
      ? new Promise<NoteDto>(resolve => { finish = resolve; })
      : noteDto(2, 'Newer');
    const store = new NotesStore(api);
    await store.setDbPath('db');
    const first = store.openNote(1);
    await store.openNote(2);
    finish(noteDto(1, 'Older'));
    expect(await first).toBeNull();
    expect(store.activeNote?.node.id).toBe(2);
    expect(store.selectedNoteId).toBe(2);
  });

  it('can create without replacing the session awaiting a save decision', async () => {
    const { api } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    await store.openNote(1);
    const created = await store.createNote(null, 'Next', { activate: false });
    expect(created?.node.id).toBe(20);
    expect(store.activeNote?.node.id).toBe(1);
  });

  it('creates a note, refreshes both panes, and selects it', async () => {
    const { api, calls } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    calls.length = 0;

    const created = await store.createNote(null, 'Fresh');

    expect(created?.node.id).toBe(20);
    expect(store.selectedNoteId).toBe(20);
    expect(store.activeNote?.node.id).toBe(20);
    expect(store.revealNodeId).toBe(20);
    expect(store.revealToken).toBe(1);
    expect(calls).toEqual(expect.arrayContaining(['createNote', 'listTree', 'listNotes']));
  });

  it('marks the created folder for reveal and bumps the token each time', async () => {
    const { api } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    const first = await store.createNode(null, 'folder', '新建文件夹');
    expect(first?.id).toBe(9);
    expect(store.selectedNodeId).toBe(9);
    expect(store.revealNodeId).toBe(9);
    expect(store.revealToken).toBe(1);
    await store.createNode(null, 'folder', '新建文件夹');
    expect(store.revealToken).toBe(2);
  });

  it('rejects a move into a descendant without calling the backend', async () => {
    const { api, calls } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    calls.length = 0;

    const moved = await store.moveNode(1, 3);

    expect(moved).toBe(false);
    expect(store.error).toBeTruthy();
    expect(calls).not.toContain('moveNode');
  });

  it('allows a valid move and refreshes the tree', async () => {
    const { api, calls } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    calls.length = 0;

    const moved = await store.moveNode(1, null);

    expect(moved).toBe(true);
    expect(calls).toContain('moveNode');
    expect(calls).toContain('listTree');
  });

  it('rejects moving a note to the root level without calling the backend', async () => {
    const { api, calls } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    calls.length = 0;

    const moved = await store.moveNode(2, null);

    expect(moved).toBe(false);
    expect(store.error).toBe('根目录不能放置笔记，请选择文件夹');
    expect(calls).not.toContain('moveNode');
  });

  it('updates the open note parent when it is moved', async () => {
    const { api } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    store.tree = [...store.tree, entry(4, null, 'folder', '目标文件夹')];
    await store.openNote(2);

    const moved = await store.moveNode(2, 4);

    expect(moved).toBe(true);
    expect(store.activeNote?.node.parent_id).toBe(4);
  });

  it('patches a saved note summary and re-applies the updated ordering', async () => {
    const { api } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    await store.openNote(2);
    store.notes = [
      { ...summary(2, 'Note'), updated_at: '2024-01-02T00:00:00.000Z' },
      { ...summary(5, 'Other'), updated_at: '2024-01-03T00:00:00.000Z' },
    ];
    store.sort = 'updated';
    store.desc = true;
    const before = store.revision;

    store.patchSavedNote(2, '2024-01-04T00:00:00.000Z');

    expect(store.notes.map((note) => note.id)).toEqual([2, 5]);
    expect(store.notes[0].updated_at).toBe('2024-01-04T00:00:00.000Z');
    expect(store.activeNote?.node.updated_at).toBe('2024-01-04T00:00:00.000Z');
    expect(store.revision).toBe(before + 1);
  });

  it('does not bump revision when the stamp is unchanged', async () => {
    const { api } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    const stamp = store.notes[0].updated_at;
    const before = store.revision;

    store.patchSavedNote(store.notes[0].id, stamp);

    expect(store.revision).toBe(before);
  });

  it('applyRemoteMeta updates the open note stamp without refetching', async () => {
    const { api, calls } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    await store.openNote(2);
    calls.length = 0;
    const before = store.revision;
    const opened = store.activeNote;

    store.applyRemoteMeta(2, '2026-05-06T07:08:09.000Z');

    expect(calls).toEqual([]);
    expect(store.activeNote?.node.id).toBe(2);
    expect(store.activeNote?.node.updated_at).toBe('2026-05-06T07:08:09.000Z');
    expect(store.activeNote).not.toBe(opened);
    expect(store.revision).toBe(before);
    // Another note's stamp is untouched.
    store.applyRemoteMeta(3, '2030-01-01T00:00:00.000Z');
    expect(store.activeNote?.node.updated_at).toBe('2026-05-06T07:08:09.000Z');
    // Empty stamps are ignored.
    store.applyRemoteMeta(2, '');
    expect(store.activeNote?.node.updated_at).toBe('2026-05-06T07:08:09.000Z');
  });

  it('clears selection when the selected note is deleted', async () => {
    const { api } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    await store.openNote(2);
    expect(store.selectedNoteId).toBe(2);

    await store.deleteNode(2);

    expect(store.selectedNoteId).toBeNull();
    expect(store.activeNote).toBeNull();
  });

  it('clears selection when an ancestor of the selection is deleted', async () => {
    const { api } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    // Select the deepest row (folder 1 → note 2 → note 3) and open it.
    store.selectNode(3);
    await store.openNote(3);
    expect(store.selectedNodeId).toBe(3);
    expect(store.selectedNoteId).toBe(3);

    // Deleting the root folder trashes the entire subtree.
    await store.deleteNode(1);

    expect(store.tree).toEqual([]);
    expect(store.selectedNodeId).toBeNull();
    expect(store.selectedNoteId).toBeNull();
    expect(store.activeNote).toBeNull();
  });

  it('keeps a selection that is outside the deleted subtree', async () => {
    const { api } = makeApi();
    const store = new NotesStore(api);
    await store.setDbPath('db');
    store.selectNode(1);
    await store.openNote(1);

    await store.deleteNode(2);

    expect(store.selectedNodeId).toBe(1);
    expect(store.selectedNoteId).toBe(1);
    expect(store.activeNote?.node.id).toBe(1);
  });
});

describe('NotesStore.setCreatedAt', () => {
  it('patches the open note, tree row and summary with the normalised timestamp', async () => {
    const { api, calls } = makeApi();
    const createCalls: Array<[string, number, string]> = [];
    const createdAt = {
      async setNodeCreatedAt(dbPath: string, id: number, iso: string) {
        createCalls.push([dbPath, id, iso]);
        return {
          ...node(id, 1, 'note', 'Note'),
          created_at: '2023-05-06T07:08:09.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        };
      },
    };
    const store = new NotesStore(api, createdAt);
    await store.setDbPath('db');
    await store.openNote(2);
    const before = store.revision;
    calls.length = 0;

    const ok = await store.setCreatedAt(2, '2023-05-06T07:08:09Z');

    expect(ok).toBe(true);
    expect(createCalls).toEqual([['db', 2, '2023-05-06T07:08:09Z']]);
    expect(store.activeNote?.node.created_at).toBe('2023-05-06T07:08:09.000Z');
    expect(store.activeNote?.node.title).toBe('Note');
    expect(store.activeNote?.node.updated_at).toBe('2024-01-01T00:00:00.000Z');
    expect(store.tree.find((entry) => entry.node.id === 2)?.node.created_at).toBe(
      '2023-05-06T07:08:09.000Z',
    );
    expect(store.notes[0].created_at).toBe('2023-05-06T07:08:09.000Z');
    expect(store.revision).toBe(before + 1);
    expect(calls).not.toContain('listNotes');
  });

  it('leaves another open note alone while still updating the tree and summaries', async () => {
    const { api } = makeApi();
    const createdAt = {
      async setNodeCreatedAt() {
        return {
          ...node(3, 2, 'note', 'Grandchild'),
          created_at: '2022-02-03T04:05:06.007Z',
        };
      },
    };
    const store = new NotesStore(api, createdAt);
    await store.setDbPath('db');
    await store.openNote(2);

    expect(await store.setCreatedAt(3, '2022-02-03T04:05:06.007Z')).toBe(true);
    expect(store.activeNote?.node.id).toBe(2);
    expect(store.activeNote?.node.created_at).toBe('2024-01-01T00:00:00.000Z');
    expect(store.tree.find((entry) => entry.node.id === 3)?.node.created_at).toBe(
      '2022-02-03T04:05:06.007Z',
    );
  });

  it('reloads the notes page when ordered by creation time', async () => {
    const { api, calls } = makeApi();
    const createdAt = {
      async setNodeCreatedAt(_db: string, id: number) {
        return {
          ...node(id, 1, 'note', 'Note'),
          created_at: '2020-01-01T00:00:00.000Z',
        };
      },
    };
    const store = new NotesStore(api, createdAt);
    await store.setDbPath('db');
    store.sort = 'created';
    store.desc = false;
    calls.length = 0;

    expect(await store.setCreatedAt(2, '2020-01-01T00:00:00Z')).toBe(true);
    expect(calls).toContain('listNotes');
  });

  it('keeps state unchanged and stores the error when the backend rejects', async () => {
    const { api } = makeApi();
    const createdAt = {
      async setNodeCreatedAt() {
        throw new Error('invalid created_at timestamp: bad');
      },
    };
    const store = new NotesStore(api, createdAt);
    await store.setDbPath('db');
    await store.openNote(2);
    const beforeTree = store.tree;
    const beforeNotes = store.notes;
    const beforeActive = store.activeNote;
    const beforeRevision = store.revision;

    const ok = await store.setCreatedAt(2, 'bad');

    expect(ok).toBe(false);
    expect(store.error).toBe('invalid created_at timestamp: bad');
    expect(store.activeNote).toBe(beforeActive);
    expect(store.activeNote?.node.created_at).toBe('2024-01-01T00:00:00.000Z');
    expect(store.tree).toBe(beforeTree);
    expect(store.notes).toBe(beforeNotes);
    expect(store.revision).toBe(beforeRevision);
  });
});
