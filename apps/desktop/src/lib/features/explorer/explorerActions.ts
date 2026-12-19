import { showToast } from '../../components/toast';
import type { MouseEvent } from 'react';
import type { TreeEntryDto } from '../../ipc/bindings';
import type { NotesStore } from '../../stores/notes';
import { tagsApi } from '../tags/tagsApi';
import { buildCopyLink, menuNodeFromEntry, type ContextActionId } from './contextMenu';
import type { ExportScope } from '../export/transferFlow';
import { parseMoveTarget } from '../../components/promptDialog';
import { dropNestedIds, noteIdsFrom, selectedEntries } from './batch';
import { applyClick, clearSelection, selectOnly, selectedInOrder, type SelectionState } from './selection';
import { enterMultiSelection, multiClickSelection } from './multiSelect';
import { nextFolderTitle } from './treeLogic';
import { findDefaultFolder } from './folders';
import type { DeleteConfirmInput } from './deleteConfirm';

export function reportOperationError(reason: unknown): void {
  showToast(reason instanceof Error ? reason.message : String(reason), 'error');
}

// Read only at the end of a failed mutation or a request that resets error.
// Observing this shared field on render would replay shell and sibling errors.
export function reportStoreError(store: NotesStore): void {
  if (store.error) showToast(store.error, 'error');
}

export async function runNoteBatch(store: NotesStore, ids: number[], action: (id: number) => Promise<boolean>): Promise<void> {
  const failures = new Set<string>();
  for (const id of ids) {
    if (!await action(id) && store.error) failures.add(store.error);
  }
  if (failures.size) showToast([...failures].join('、'), 'error');
}

export async function copyNoteLink(link: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(link);
    showToast('链接已复制', 'success');
  } catch {
    showToast('复制失败，请检查剪贴板权限', 'error');
  }
}

export interface ConfirmPoint {
  x: number;
  y: number;
}

export interface ExplorerActionsHost {
  store: NotesStore;
  onfolder: (id: number) => void;
  oncreate: (parent: number | null) => void;
  onselectnote?: (noteId: number) => void;
  onmutate?: () => void;
  refresh: () => void;
  /** Ask for confirmation in a cursor-anchored popover (delete actions). */
  askDeleteConfirm: (input: DeleteConfirmInput, point: ConfirmPoint) => Promise<boolean>;
  askMove: (moving: number[]) => Promise<string | null>;
  askTag: (noteIds: number[]) => Promise<string | null>;
  /**
   * Import into `parentId` (`null` = the vault's default folder). The host
   * opens the in-app folder/files chooser + native picker, runs the backend
   * import, and makes the first imported item visible.
   */
  askImport?: (parentId: number | null) => Promise<void>;
  /** Export a folder subtree / notes / the whole library. */
  runExport?: (scope: ExportScope) => Promise<void>;
  getSelection: () => SelectionState;
  setSelection: (selection: SelectionState) => void;
  getEditingId: () => number | null;
  setEditingId: (editingId: number | null) => void;
  getCollapsed: () => Set<number>;
  toggle: (id: number) => void;
  getVisibleIds: () => number[];
  getBrowseMode: () => 'tree' | 'directory';
  getMenu: () => { x: number; y: number; ids: number[]; blank?: boolean } | null;
  setMenu: (menu: { x: number; y: number; ids: number[]; blank?: boolean } | null) => void;
  getParentId: () => number | null;
  /** Folder currently shown in file-manager mode (`null` at the root). */
  getCurrentDir: () => number | null;
  /** Whether the file-manager checkbox multi-select mode is on. */
  isMultiSelect: () => boolean;
  setMultiSelect: (on: boolean) => void;
  startRename: (entry: TreeEntryDto) => void;
  enterDirectory: (id: number) => void;
}

export interface ExplorerActions {
  selectEntry: (entry: TreeEntryDto, event: MouseEvent) => void;
  newFolderIn: (parent: number | null) => Promise<void>;
  newFolder: () => Promise<void>;
  moveIds: (ids: number[]) => Promise<void>;
  deleteIds: (ids: number[], point?: ConfirmPoint) => Promise<void>;
  tagIds: (ids: number[]) => Promise<void>;
  openMenu: (entry: TreeEntryDto, event: MouseEvent) => void;
  openBlankMenu: (event: MouseEvent) => void;
  handleMenuAction: (action: ContextActionId) => Promise<void>;
}

/** Row selection, creation, batch operations and the context menu. */
export function createExplorerActions(host: ExplorerActionsHost): ExplorerActions {
  const {
    store,
    onfolder,
    oncreate,
    onselectnote,
    onmutate,
    refresh,
    askDeleteConfirm,
    askMove,
    askTag,
  } = host;

  function selectEntry(entry: TreeEntryDto, event: MouseEvent): void {
    const mods = { ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey };
    const plain = !mods.ctrl && !mods.meta && !mods.shift;
    let selection = host.getSelection();
    const visibleIds = host.getVisibleIds();
    const browseMode = host.getBrowseMode();
    if (browseMode === 'directory') {
      if (host.isMultiSelect()) {
        // Multi-select mode: clicks toggle rows (Shift extends from the
        // anchor) and never open notes or enter folders.
        selection = multiClickSelection(selection, visibleIds, entry.node.id, mods);
        host.setSelection(selection);
        store.selectNode(entry.node.id);
        return;
      }
      if (!plain) {
        // Ctrl/Cmd/Shift click outside multi-select mode switches straight
        // into it, keeping the current row selected next to the clicked one.
        host.setMultiSelect(true);
        selection = enterMultiSelection(
          selection,
          visibleIds,
          entry.node.id,
          mods,
          store.selectedNodeId,
        );
        host.setSelection(selection);
        store.selectNode(entry.node.id);
        return;
      }
    }
    selection = applyClick(selection, visibleIds, entry.node.id, mods);
    host.setSelection(selection);
    store.selectNode(entry.node.id);
    const collapsed = host.getCollapsed();
    if (plain && entry.node.node_type === 'folder') {
      if (browseMode === 'directory') {
        host.enterDirectory(entry.node.id);
        return;
      }
      if (collapsed.has(entry.node.id)) host.toggle(entry.node.id);
      onfolder(entry.node.id);
    }
    if (plain && entry.node.node_type === 'note' && onselectnote) {
      onselectnote(entry.node.id);
    }
  }

  function openEntry(entry: TreeEntryDto): void {
    if (entry.node.node_type === 'folder' && host.getBrowseMode() === 'directory') {
      host.enterDirectory(entry.node.id);
      return;
    }
    host.setSelection(selectOnly(entry.node.id));
    store.selectNode(entry.node.id);
    if (entry.node.node_type === 'folder') {
      onfolder(entry.node.id);
      if (host.getCollapsed().has(entry.node.id)) {
        host.toggle(entry.node.id);
      }
    } else {
      onselectnote?.(entry.node.id);
    }
  }

  async function newFolderIn(parent: number | null): Promise<void> {
    // File-manager flow: create the folder immediately with a default name
    // and turn its row into the in-place rename input — no dialog.
    const collapsed = host.getCollapsed();
    if (parent != null && collapsed.has(parent)) host.toggle(parent);
    const title = nextFolderTitle(store.tree, parent);
    const folder = await store.createNode(parent, 'folder', title);
    if (!folder) {
      reportStoreError(store);
      return;
    }
    let selection = host.getSelection();
    selection = selectOnly(folder.id);
    host.setSelection(selection);
    let editingId = host.getEditingId();
    editingId = folder.id;
    host.setEditingId(editingId);
    onmutate?.();
    refresh();
  }

  function newFolder(): Promise<void> {
    return newFolderIn(host.getParentId());
  }

  /** Move a batch of rows under `parentId` (`null` = root). */
  async function performMove(ids: number[], parentId: number | null): Promise<void> {
    // Drag ids include visible descendants for the preview; moving a root
    // already carries its subtree, so only the top-most rows are moved.
    for (const id of dropNestedIds(store.tree, ids)) {
      const moved = await store.moveNode(id, parentId);
      if (!moved) {
        reportStoreError(store);
        break;
      }
    }
    onmutate?.();
  }

  /** Move the given rows, asking for a destination folder when more than one. */
  async function moveIds(ids: number[]): Promise<void> {
    const moving = dropNestedIds(store.tree, ids);
    if (moving.length === 0) {
      return;
    }
    const raw = await askMove(moving);
    if (raw === null) {
      return;
    }
    const target = parseMoveTarget(raw);
    if (target === undefined) {
      return;
    }
    await performMove(moving, target);
    host.setSelection(clearSelection());
  }

  /**
   * Soft-delete the given rows (into the vault trash), after confirming in a
   * small popover anchored at `point` (the cursor / button position). The
   * wording depends on what is being deleted: one folder, one note, or a
   * batch of top-level items.
   */
  async function deleteIds(ids: number[], point?: ConfirmPoint): Promise<void> {
    const roots = dropNestedIds(store.tree, ids);
    if (roots.length === 0) {
      return;
    }
    let input: DeleteConfirmInput;
    if (roots.length === 1) {
      const node = store.tree.find((entry) => entry.node.id === roots[0])?.node;
      input =
        node?.node_type === 'folder'
          ? { kind: 'folder', title: node.title }
          : { kind: 'note', title: node?.title };
    } else {
      input = { kind: 'items', count: roots.length };
    }
    const anchor = point ?? { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    const ok = await askDeleteConfirm(input, anchor);
    if (!ok) {
      return;
    }
    await runNoteBatch(store, roots, id => store.deleteNode(id));
    host.setSelection(clearSelection());
    onmutate?.();
  }

  /** Batch-add a tag to every selected note (folders are skipped). */
  async function tagIds(ids: number[]): Promise<void> {
    const noteIds = noteIdsFrom(selectedEntries(store.tree, new Set(ids)));
    if (noteIds.length === 0) {
      return;
    }
    const raw = await askTag(noteIds);
    if (raw === null || raw.trim() === '') {
      return;
    }
    const dbPath = store.dbPath;
    if (!dbPath) {
      return;
    }
    const tag = raw.trim();
    for (const id of noteIds) {
      await tagsApi.assignTag(dbPath, id, tag);
    }
    await store.reloadNotes();
    reportStoreError(store);
    store.revision += 1;
    host.setSelection(clearSelection());
    onmutate?.();
  }

  async function copyLink(entry: TreeEntryDto): Promise<void> {
    const link = buildCopyLink(menuNodeFromEntry(entry));
    if (!link) {
      return;
    }
    await copyNoteLink(link);
  }

  function openMenu(entry: TreeEntryDto, event: MouseEvent): void {
    event.preventDefault();
    let selection = host.getSelection();
    const multi = host.isMultiSelect();
    if (multi) {
      // Multi-select mode: right-click keeps the current selection (even on
      // an unselected row) so the batch menu acts on everything selected;
      // with nothing selected the clicked row is picked first.
      if (selection.selected.size === 0) {
        selection = selectOnly(entry.node.id);
        host.setSelection(selection);
        store.selectNode(entry.node.id);
      }
    } else if (!selection.selected.has(entry.node.id)) {
      selection = selectOnly(entry.node.id);
      host.setSelection(selection);
      store.selectNode(entry.node.id);
    }
    const ids = selectedInOrder(host.getVisibleIds(), selection);
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    host.setMenu({
      x: event.clientX || box.left,
      y: event.clientY || box.bottom,
      ids: ids.length > 0 ? ids : [entry.node.id],
    });
  }

  function openBlankMenu(event: MouseEvent): void {
    event.preventDefault();
    const point = { x: event.clientX || 0, y: event.clientY || 0 };
    if (host.isMultiSelect() && host.getBrowseMode() === 'directory') {
      const selected = selectedInOrder(host.getVisibleIds(), host.getSelection());
      if (selected.length > 0) {
        // Right-click on blank space in multi-select mode: batch menu for the
        // selected rows (move / tag / delete) instead of the create menu.
        host.setMenu({ x: point.x, y: point.y, ids: selected });
        return;
      }
    }
    host.setMenu({
      x: point.x,
      y: point.y,
      ids: [],
      blank: true,
    });
  }

  /**
   * Destination for "new note" from blank space. Tree-mode blank space is the
   * root level, so notes go to the vault's 默认 folder (the backend recreates
   * it when missing); file-manager mode keeps notes in the current folder and
   * at the root likewise falls back to 默认. Never derived from the selected row.
   */
  function blankNoteTarget(): number | null {
    if (host.getBrowseMode() === 'directory') {
      const dir = host.getCurrentDir();
      if (dir !== null) return dir;
    }
    return findDefaultFolder(store.tree)?.id ?? null;
  }

  /** Blank-space "new folder": current folder in file-manager mode, root in tree mode. */
  function blankFolderTarget(): number | null {
    return host.getBrowseMode() === 'directory' ? host.getCurrentDir() : null;
  }

  /**
   * Blank-space import target: the current folder in file-manager mode (when
   * inside one), otherwise the vault's 默认 folder (`null` lets the host/backend
   * resolve 默认). Never derived from the selected row.
   */
  function blankImportTarget(): number | null {
    const folder = blankFolderTarget();
    return folder ?? findDefaultFolder(store.tree)?.id ?? null;
  }

  /** Blank-space "export current folder": only when directory mode is inside a folder. */
  function blankExportFolderTarget(): number | null {
    return host.getBrowseMode() === 'directory' ? host.getCurrentDir() : null;
  }

  async function handleMenuAction(action: ContextActionId): Promise<void> {
    const menu = host.getMenu();
    const ids = menu?.ids ?? [];
    const blank = menu?.blank === true;
    // Remember where the menu opened before closing it: the delete popover
    // appears next to the cursor instead of in the middle of the screen.
    const anchor = menu ? { x: menu.x, y: menu.y } : undefined;
    host.setMenu(null);
    if (blank) {
      if (action === 'new-note') {
        oncreate(blankNoteTarget());
        refresh();
      } else if (action === 'new-folder') {
        await newFolderIn(blankFolderTarget());
      } else if (action === 'import') {
        await host.askImport?.(blankImportTarget());
      } else if (action === 'export-library') {
        await host.runExport?.({ kind: 'library' });
      } else if (action === 'export-folder') {
        if (blankExportFolderTarget() !== null) {
          await host.runExport?.({ kind: 'folder', nodeId: blankExportFolderTarget()! });
        }
      }
      return;
    }
    if (ids.length === 0) {
      return;
    }
    const entry = store.tree.find((row) => row.node.id === ids[0]);
    if (!entry) {
      return;
    }
    if (action === 'import') {
      // Folder rows import into themselves; a note row imports next to it.
      const target =
        entry.node.node_type === 'folder'
          ? entry.node.id
          : (entry.node.parent_id ?? host.getParentId());
      await host.askImport?.(target);
      return;
    }
    if (action === 'export') {
      if (ids.length > 1) {
        const roots = dropNestedIds(store.tree, ids);
        await host.runExport?.({ kind: 'nodes', nodeIds: roots });
      } else if (entry.node.node_type === 'folder') {
        await host.runExport?.({ kind: 'folder', nodeId: entry.node.id });
      } else {
        await host.runExport?.({ kind: 'note-file', nodeId: entry.node.id, title: entry.node.title });
      }
      return;
    }
    const newTarget =
      entry.node.node_type === 'folder'
        ? entry.node.id
        : (entry.node.parent_id ?? host.getParentId());
    switch (action) {
      case 'open':
        openEntry(entry);
        break;
      case 'rename':
        host.startRename(entry);
        break;
      case 'new-note':
        if (entry.node.node_type === 'folder') {
          const collapsed = host.getCollapsed();
          if (collapsed.has(entry.node.id)) host.toggle(entry.node.id);
        }
        oncreate(newTarget);
        refresh();
        break;
      case 'new-folder':
        await newFolderIn(newTarget);
        break;
      case 'move':
        await moveIds(ids);
        break;
      case 'delete':
        await deleteIds(ids, anchor);
        break;
      case 'copy-link':
        await copyLink(entry);
        break;
      case 'tag':
        await tagIds(ids);
        break;
    }
  }

  return {
    selectEntry,
    newFolderIn,
    newFolder,
    moveIds,
    deleteIds,
    tagIds,
    openMenu,
    openBlankMenu,
    handleMenuAction,
  };
}
