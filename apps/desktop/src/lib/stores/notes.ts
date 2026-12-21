// Reactive explorer + note-list store.
//
// Owns the loaded tree, the current note page, selection, and the async
// operations the explorer and note list drive. The IPC surface is injected
// (`ExplorerApi`) so this store is exercised by tests with a fake backend — no
// WebView or real `invoke` required.
//
// Pure transforms (move validation, sibling ordering) live in
// `features/explorer/treeLogic.ts`; this module keeps only the mutable state.

import type {
  ListNotesInputDto_Deserialize,
  NodeDto,
  NoteCursorDto,
  NoteDto,
  NoteSummaryDto,
  TreeEntryDto,
} from '../ipc/bindings';
import {
  explorerApi,
  type ExplorerApi,
} from '../features/explorer/treeApi';
import { createdAtApi, type CreatedAtApi } from '../features/notes/createdAtApi';
import { canMove } from '../features/explorer/treeLogic';

/** The columns the note list can be ordered by. */
export type NoteSortKey = 'updated' | 'title' | 'created';

/** Default page size for the note list. */
export const DEFAULT_PAGE_SIZE = 50;

/**
 * Normalize a tag cross-filter result into the store's filter shape.
 *
 * * `null` / `undefined` / an empty collection means "no filter" (`null`), so
 *   clearing a selection returns the list to its unfiltered state.
 * * A non-empty id collection becomes a membership `Set` for O(1) filtering.
 *
 * Pure and exported so the note-list tests can pin the semantics without a
 * reactive store.
 */
export function normalizeFilterIds(
  ids: Iterable<number> | null | undefined,
): Set<number> | null {
  if (!ids) return null;
  const set = ids instanceof Set ? ids : new Set(ids);
  return set.size === 0 ? null : set;
}

/**
 * Keep only the loaded notes whose id is in the filter set.
 *
 * `null` means no filter, so the same array reference is returned (the caller
 * relies on that to avoid needless re-renders). Only the already-loaded page is
 * filtered; "load more" still appends to `notes` and this is re-evaluated.
 */
export function filterNotes(
  notes: NoteSummaryDto[],
  filter: Set<number> | null,
): NoteSummaryDto[] {
  if (!filter) return notes;
  return notes.filter((note) => filter.has(note.id));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

import { ExternalStore } from './externalStore';

export class NotesStore extends ExternalStore {
  /** The vault index database this store operates on. */
  dbPath: string | null = null;
  /** Flattened depth-first tree, exactly as the backend returns it. */
  tree: TreeEntryDto[] = [];
  /** Loaded note summaries (one or more pages). */
  notes: NoteSummaryDto[] = [];
  /** The fully loaded note currently open in the editor. */
  activeNote: NoteDto | null = null;
  /** Tree row selected in the explorer. */
  selectedNodeId: number | null = null;
  /** Node just created (note or folder); the explorer reveals + scrolls to it. */
  revealNodeId: number | null = null;
  /** Bumped on every creation so re-revealing the same id still fires. */
  revealToken = 0;
  /** Note selected in the list. */
  selectedNoteId: number | null = null;
  /**
   * Tag cross-filter applied to the loaded note page (N75 rework).
   *
   * `null` means "no filter". A non-null set is the exact id allow-list the
   * tags panel returned; the note list renders only matching loaded rows. Kept
   * as a `Set` for cheap membership tests and so clearing is a single `null`
   * assignment (never an empty set that would show "0 matches" forever).
   */
  filterNoteIds: Set<number> | null = null;

  folderId: number | null = null;

  get folder() {
    if (this.folderId === null) return null;
    return this.tree.find(({ node }) => node.id === this.folderId && node.node_type === 'folder')?.node ?? null;
  }

  // The index is depth-first, so the subtree ends at the next peer or ancestor.
  // Use the complete index here, including children outside the loaded page.
  get folderNotes(): NoteSummaryDto[] | null {
    const folder = this.folder;
    if (!folder) return null;
    const start = this.tree.findIndex(({ node }) => node.id === folder.id);
    const depth = this.tree[start].depth;
    const rows: NoteSummaryDto[] = [];
    for (let i = start + 1; i < this.tree.length && this.tree[i].depth > depth; i++) {
      const { node } = this.tree[i];
      if (!node.deleted && node.node_type === 'note') rows.push(node);
    }
    const key = this.sort === 'title' ? 'title' : this.sort === 'created' ? 'created_at' : 'updated_at';
    const direction = this.desc ? -1 : 1;
    const collator = new Intl.Collator('zh-CN', { numeric: true });
    return rows.sort((a, b) => direction * (collator.compare(a[key], b[key]) || a.id - b.id));
  }

  sort: NoteSortKey = 'updated';
  desc = true;
  limit = DEFAULT_PAGE_SIZE;
  cursor: NoteCursorDto | null = null;
  hasMore = false;
  loadingTree = false;
  loadingNotes = false;
  error: string | null = null;
  /**
   * Monotonic counter bumped by every mutating operation that can change the
   * tree, titles or note set. Hosts use it to invalidate derived caches (the
   * backlink graph, for example) without subscribing to each mutation.
   */
  revision = 0;

  #api: ExplorerApi;
  #createdAtApi: CreatedAtApi;

  constructor(api: ExplorerApi = explorerApi, createdAt: CreatedAtApi = createdAtApi) {
    super();
    this.observe([
      'dbPath', 'tree', 'notes', 'activeNote', 'selectedNodeId', 'selectedNoteId',
      'revealNodeId', 'revealToken',
      'filterNoteIds', 'folderId', 'sort', 'desc', 'limit', 'cursor', 'hasMore',
      'loadingTree', 'loadingNotes', 'error', 'revision',
    ]);
    this.#api = api;
    this.#createdAtApi = createdAt;
  }

  /** The selected row in `notes`, if any. */
  get selectedNote(): NoteSummaryDto | null {
    return this.notes.find((note) => note.id === this.selectedNoteId) ?? null;
  }

  /** Whether a tag filter is currently narrowing the loaded page. */
  get filterActive(): boolean {
    return this.filterNoteIds !== null;
  }

  /**
   * The loaded notes after applying the tag filter.
   *
   * Returns `notes` unchanged when no filter is set, so the list keeps its
   * single source of truth; only the already-loaded page is filtered, and
   * `loadMore` continues to append pages underneath.
   */
  get filteredNotes(): NoteSummaryDto[] {
    return filterNotes(this.folderNotes ?? this.notes, this.filterNoteIds);
  }

  /**
   * Set (or clear) the tag filter that narrows the loaded note page.
   *
   * Passing `null`, `undefined` or an empty collection clears the filter back
   * to "no filter" so the badge disappears; any non-empty id list becomes the
   * allow-list. Normalization lives in {@link normalizeFilterIds}.
   */
  setFilterNoteIds(ids: Iterable<number> | null | undefined): void {
    this.filterNoteIds = normalizeFilterIds(ids);
  }

  /**
   * Point the store at a database and load its tree and first note page.
   *
   * Switching vaults drops the tag cross-filter first: the allow-list holds
   * ids from the previous vault, so keeping it would narrow the new vault's
   * list to rows that can never match (an "empty" list next to a working
   * editor).
   */
  async setDbPath(dbPath: string): Promise<void> {
    this.openRequest++;
    this.folderId = null;
    this.setFilterNoteIds(null);
    this.dbPath = dbPath;
    await Promise.all([this.refreshTree(), this.reloadNotes()]);
  }

  /** Reload the whole tree. */
  async refreshTree(): Promise<void> {
    const dbPath = this.dbPath;
    if (!dbPath) {
      return;
    }
    this.loadingTree = true;
    this.error = null;
    try {
      const tree = await this.#api.listTree(dbPath);
      if (dbPath !== this.dbPath) return;
      this.tree = tree;
      if (!this.folder) this.folderId = null;
    } catch (error) {
      this.error = errorMessage(error);
    } finally {
      this.loadingTree = false;
    }
  }

  private pageRequest = 0;
  private openRequest = 0;

  private async loadPage(reset: boolean): Promise<void> {
    const dbPath = this.dbPath;
    if (!dbPath) {
      return;
    }
    const request = ++this.pageRequest;
    if (reset) {
      this.notes = [];
      this.cursor = null;
      this.hasMore = false;
    }
    this.loadingNotes = true;
    this.error = null;
    try {
      const page: ListNotesInputDto_Deserialize = {
        sort: this.sort,
        desc: this.desc,
        limit: this.limit,
        cursor: this.cursor,
      };
      const result = await this.#api.listNotes(dbPath, page);
      if (request !== this.pageRequest) return;
      this.notes = reset ? result.notes : [...this.notes, ...result.notes];
      this.cursor = result.next_cursor ?? null;
      this.hasMore = result.has_more;
    } catch (error) {
      if (request === this.pageRequest) this.error = errorMessage(error);
    } finally {
      if (request === this.pageRequest) this.loadingNotes = false;
    }
  }

  /** Reload the first note page. */
  async reloadNotes(): Promise<void> {
    await this.loadPage(true);
  }

  /** Append the next note page, if there is one. */
  async loadMore(): Promise<void> {
    if (!this.hasMore || this.loadingNotes) {
      return;
    }
    await this.loadPage(false);
  }

  /** Change the list ordering and reload from the top. */
  async setSort(sort: NoteSortKey, desc: boolean): Promise<void> {
    this.sort = sort;
    this.desc = desc;
    await this.reloadNotes();
  }

  selectNode(id: number | null): void {
    this.selectedNodeId = id;
  }

  /** Ask the explorer to highlight and scroll to `id` (reveal token bump). */
  reveal(id: number): void {
    this.revealNodeId = id;
    this.revealToken += 1;
    this.selectedNodeId = id;
  }

  /** Read one note (its node + blocks) without changing the open session. */
  async readNote(id: number): Promise<NoteDto | null> {
    if (!this.dbPath) return null;
    try {
      return await this.#api.getNote(this.dbPath, id);
    } catch {
      return null;
    }
  }

  /** Mark a note row as selected (the host then loads it with `openNote`). */
  selectNote(id: number | null): void {
    this.selectedNoteId = id;
  }

  /** Load a note into the editor and mark it selected. */
  async openNote(id: number): Promise<NoteDto | null> {
    const dbPath = this.#requirePath();
    const request = ++this.openRequest;
    this.selectedNoteId = id;
    try {
      const note = await this.#api.getNote(dbPath, id);
      if (request !== this.openRequest) return null;
      this.activeNote = note;
      return note;
    } catch (error) {
      if (request === this.openRequest) this.error = errorMessage(error);
      return null;
    }
  }

  /**
   * Update the open note's revision stamp after a realtime remote edit without
   * refetching the note from the backend (and without touching the tree/list
   * so a peer's keystroke does not re-render the explorer).
   */
  applyRemoteMeta(id: number, updatedAt: string): void {
    if (!updatedAt) return;
    if (
      this.activeNote &&
      this.activeNote.node.id === id &&
      this.activeNote.node.updated_at !== updatedAt
    ) {
      this.activeNote = {
        ...this.activeNote,
        node: { ...this.activeNote.node, updated_at: updatedAt },
      };
    }
  }

  /** Create a node (folder or page) and select it. */
  async createNode(
    parentId: number | null,
    nodeType: string,
    title: string,
  ): Promise<NodeDto | null> {
    const dbPath = this.#requirePath();
    try {
      const node = await this.#api.createNode(dbPath, parentId, nodeType, title);
      await this.refreshTree();
      this.selectedNodeId = node.id;
      this.revealNodeId = node.id;
      this.revealToken += 1;
      this.revision += 1;
      return node;
    } catch (error) {
      this.error = errorMessage(error);
      return null;
    }
  }

  /** Create a default-editor note, refresh both panes, and open it. */
  async createNote(
    parentId: number | null,
    title: string,
    { activate = true }: { activate?: boolean } = {},
  ): Promise<NoteDto | null> {
    const dbPath = this.#requirePath();
    try {
      const note = await this.#api.createNote(dbPath, parentId, title);
      await Promise.all([this.refreshTree(), this.reloadNotes()]);
      this.revealNodeId = note.node.id;
      this.revealToken += 1;
      // A shell with an open editor must flush that session before switching.
      if (activate) {
        this.selectedNoteId = note.node.id;
        this.activeNote = note;
      }
      this.revision += 1;
      return note;
    } catch (error) {
      this.error = errorMessage(error);
      return null;
    }
  }

  /** Rename a tree node (or a note's node). */
  async renameNode(id: number, title: string): Promise<void> {
    const dbPath = this.#requirePath();
    try {
      const node = await this.#api.renameNode(dbPath, id, title);
      await this.refreshTree();
      if (this.activeNote && this.activeNote.node.id === id) {
        this.activeNote = { ...this.activeNote, node };
      }
      this.patchSummaryTitle(id, title);
      this.revision += 1;
    } catch (error) {
      this.error = errorMessage(error);
    }
  }

  /** Move a node, rejecting self/descendant/root-note moves before hitting the backend. */
  async moveNode(id: number, newParentId: number | null): Promise<boolean> {
    const check = canMove(this.tree, id, newParentId);
    if (!check.ok) {
      this.error =
        check.reason === 'not-folder'
          ? '只能移动到文件夹中'
          : check.reason === 'self'
            ? '不能把节点移动到自身'
            : check.reason === 'root-note'
              ? '根目录不能放置笔记，请选择文件夹'
              : '不能把节点移动到它的子节点';
      return false;
    }
    const dbPath = this.#requirePath();
    try {
      const moved = await this.#api.moveNode(dbPath, id, newParentId);
      await this.refreshTree();
      if (this.activeNote && this.activeNote.node.id === id) {
        this.activeNote = { ...this.activeNote, node: moved };
      }
      this.revision += 1;
      return true;
    } catch (error) {
      this.error = errorMessage(error);
      return false;
    }
  }

  /**
   * Delete a node and its subtree.
   *
   * The backend routes this through the vault trash (`delete_node` is a soft
   * delete into `.znotes/trash`), so nothing is destroyed and the item can be
   * restored from the trash view. Both panes are reloaded, which drops the row
   * from the tree and the note list; selection that pointed into the deleted
   * subtree is cleared.
   */
  async deleteNode(id: number): Promise<boolean> {
    const dbPath = this.#requirePath();
    try {
      const trashed = await this.#api.deleteNode(dbPath, id);
      await Promise.all([this.refreshTree(), this.reloadNotes()]);
      if (this.selectedNodeId === id) {
        this.selectedNodeId = null;
      }
      if (this.selectedNoteId === id) {
        this.selectedNoteId = null;
        this.activeNote = null;
      }
      this.dropSelectionOutsideTree(id);
      if (trashed) {
        this.revision += 1;
      }
      return trashed;
    } catch (error) {
      this.error = errorMessage(error);
      return false;
    }
  }

  /**
   * Clear selection / the open note once a deleted node is gone from the
   * refreshed tree (it may have been an ancestor of the selected row).
   *
   * A failed `refreshTree` leaves the previous tree in place, which still
   * contains `deletedId`; the check below then keeps the current selection,
   * and the direct `=== deletedId` checks above have already handled the
   * clicked row.
   */
  private dropSelectionOutsideTree(deletedId: number): void {
    const present = new Set(this.tree.map((entry) => entry.node.id));
    if (present.has(deletedId)) {
      return;
    }
    if (this.selectedNodeId !== null && !present.has(this.selectedNodeId)) {
      this.selectedNodeId = null;
    }
    if (this.selectedNoteId !== null && !present.has(this.selectedNoteId)) {
      this.selectedNoteId = null;
      this.activeNote = null;
    }
  }

  /** Update a note's title, keeping the list and open note in sync. */
  async updateNoteTitle(id: number, title: string): Promise<void> {
    const dbPath = this.#requirePath();
    try {
      const note = await this.#api.updateNoteTitle(dbPath, id, title);
      this.activeNote = note;
      this.patchSummaryTitle(id, note.node.title);
      await this.refreshTree();
      this.revision += 1;
    } catch (error) {
      this.error = errorMessage(error);
    }
  }

  /**
   * Apply the new `updated_at` a successful save returned.
   *
   * The list summary is loaded page by page and must not be refetched on every
   * keystroke save: refetching would reset pagination and scroll position. We
   * patch just the saved row, re-apply the `updated` ordering in memory, and
   * bump `revision` so derived caches (the backlink graph) still invalidate.
   */
  patchSavedNote(id: number, updatedAt: string): void {
    let changed = false;
    this.notes = this.notes.map((note) => {
      if (note.id !== id || note.updated_at === updatedAt) return note;
      changed = true;
      return { ...note, updated_at: updatedAt };
    });
    if (!changed) return;
    this.tree = this.tree.map((entry) =>
      entry.node.id === id && entry.node.updated_at !== updatedAt
        ? { ...entry, node: { ...entry.node, updated_at: updatedAt } }
        : entry,
    );
    if (this.sort === 'updated') {
      const direction = this.desc ? -1 : 1;
      this.notes = [...this.notes].sort(
        (a, b) => direction * a.updated_at.localeCompare(b.updated_at),
      );
    }
    if (this.activeNote && this.activeNote.node.id === id) {
      this.activeNote = {
        ...this.activeNote,
        node: { ...this.activeNote.node, updated_at: updatedAt },
      };
    }
    this.revision += 1;
  }

  /**
   * Correct a node's creation timestamp and keep every cached view in sync.
   *
   * The backend validates and normalises the UTC ISO timestamp; on success the
   * returned row replaces the node in the open note, the tree (which backs
   * folder scopes) and the loaded note summaries. When the list is ordered by
   * creation time the first page is refetched so the new position is correct.
   * A rejected write leaves all cached state untouched and stores the error.
   */
  async setCreatedAt(id: number, createdAt: string): Promise<boolean> {
    const dbPath = this.#requirePath();
    try {
      const node = await this.#createdAtApi.setNodeCreatedAt(dbPath, id, createdAt);
      if (this.activeNote && this.activeNote.node.id === id) {
        this.activeNote = { ...this.activeNote, node };
      }
      this.tree = this.tree.map((entry) =>
        entry.node.id === id ? { ...entry, node } : entry,
      );
      this.patchSummaryCreatedAt(id, node.created_at);
      if (this.sort === 'created') {
        await this.reloadNotes();
      }
      this.revision += 1;
      return true;
    } catch (error) {
      this.error = errorMessage(error);
      return false;
    }
  }

  private patchSummaryTitle(id: number, title: string): void {
    this.notes = this.notes.map((note) =>
      note.id === id ? { ...note, title } : note,
    );
  }

  private patchSummaryCreatedAt(id: number, createdAt: string): void {
    this.notes = this.notes.map((note) =>
      note.id === id ? { ...note, created_at: createdAt } : note,
    );
  }

  #requirePath(): string {
    if (!this.dbPath) {
      throw new Error('没有选择数据库');
    }
    return this.dbPath;
  }
}

/** Construct a `NotesStore`, optionally over a fake API for tests. */
export function createNotesStore(api?: ExplorerApi): NotesStore {
  return new NotesStore(api);
}
