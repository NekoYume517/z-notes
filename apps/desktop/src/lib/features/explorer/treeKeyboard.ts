import type { TreeEntryDto } from '../../ipc/bindings';
import type { NotesStore } from '../../stores/notes';
import { clearSelection, selectAll, selectOnly, type SelectionState } from './selection';

export interface TreeKeyboardHost {
  store: NotesStore;
  getVisible: () => TreeEntryDto[];
  getVisibleIds: () => number[];
  getBrowseMode: () => 'tree' | 'directory';
  getCollapsed: () => Set<number>;
  getDirHistory: () => Array<number | null>;
  getTreeEl: () => HTMLUListElement | null;
  getSelection: () => SelectionState;
  setSelection: (selection: SelectionState) => void;
  hasChildren: (id: number) => boolean;
  toggle: (id: number) => void;
  goBackDirectory: () => void;
  enterDirectory: (id: number) => void;
  startRename: (entry: TreeEntryDto) => void;
  /** File-manager multi-select mode (exists only in directory mode). */
  getMultiSelect?: () => boolean;
  /** Leave multi-select mode (Esc) and clear the selection. */
  exitMultiSelect?: () => void;
}

/** Keyboard navigation, selection and rename shortcuts for the tree `<ul>`. */
export function handleTreeKeydown(event: KeyboardEvent, host: TreeKeyboardHost): void {
  if (event.isComposing) return;
  const visible = host.getVisible();
  const visibleIds = host.getVisibleIds();
  const browseMode = host.getBrowseMode();
  const collapsed = host.getCollapsed();
  const dirHistory = host.getDirHistory();
  const treeEl = host.getTreeEl();
  const { store, hasChildren, toggle, goBackDirectory, enterDirectory, startRename } = host;
  let selection = host.getSelection();
  const multiSelect = host.getMultiSelect?.() === true;
  if (multiSelect && event.key === 'Escape') {
    event.preventDefault();
    host.exitMultiSelect?.();
    return;
  }
  if (multiSelect && event.key === 'F2') {
    return;
  }
  const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (multiSelect && keys.includes(event.key)) {
    // Arrow keys do not replace a multi-selection with a single row.
    event.preventDefault();
    return;
  }
  if (keys.includes(event.key) && visible.length) {
    event.preventDefault();
    const current = (event.target as HTMLElement).closest<HTMLElement>('[data-node]');
    const index = Math.max(
      0,
      visibleIds.indexOf(current ? Number(current.dataset.node) : (store.selectedNodeId ?? -1)),
    );
    const { node } = visible[index];
    let next = index;
    if (event.key === 'ArrowUp') next--;
    if (event.key === 'ArrowDown') next++;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = visible.length - 1;
    if (event.key === 'ArrowLeft') {
      if (browseMode === 'directory') {
        if (dirHistory.length) {
          event.preventDefault();
          goBackDirectory();
          return;
        }
      } else if (node.node_type === 'folder' && hasChildren(node.id) && !collapsed.has(node.id)) {
        toggle(node.id);
      } else if (node.parent_id != null) next = visibleIds.indexOf(node.parent_id);
    }
    if (event.key === 'ArrowRight' && browseMode === 'directory' && node.node_type === 'folder') {
      event.preventDefault();
      enterDirectory(node.id);
      return;
    }
    if (event.key === 'ArrowRight' && browseMode === 'tree' && node.node_type === 'folder' && hasChildren(node.id)) {
      if (collapsed.has(node.id)) toggle(node.id);
      else next++;
    }
    const id = visibleIds[Math.max(0, Math.min(next, visible.length - 1))];
    store.selectNode(id);
    selection = selectOnly(id);
    host.setSelection(selection);
    treeEl?.querySelector<HTMLButtonElement>(`[data-node="${id}"] .label`)?.focus();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
    event.preventDefault();
    selection = selectAll(visibleIds);
    host.setSelection(selection);
    return;
  }
  if (event.key === 'F2') {
    const current = (event.target as HTMLElement).closest<HTMLElement>('[data-node]');
    const fallbackId =
      selection.selected.size === 1 ? [...selection.selected][0] : null;
    const id = current ? Number(current.dataset.node) : (store.selectedNodeId ?? fallbackId);
    const entry = id != null ? store.tree.find((row) => row.node.id === id) : undefined;
    if (entry && visibleIds.includes(entry.node.id)) {
      event.preventDefault();
      startRename(entry);
    }
    return;
  }
  if (event.key === 'Escape') {
    selection = clearSelection();
    host.setSelection(selection);
    store.selectNode(null);
  }
}
