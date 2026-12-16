import { useState, useLayoutEffect, useReducer, type CSSProperties, type DragEvent, type MouseEvent } from 'react';
import Glyph from '../../design/Glyph';
import ContextMenu from '../../components/ContextMenu';
import InlineRename from '../../components/InlineRename';
import { usePrompt } from '../../components/usePrompt';
import { useStore } from '../../stores/externalStore';
import { parseMoveTarget } from '../../components/promptDialog';
import './ExplorerTree.css';
import type { TreeEntryDto } from '../../ipc/bindings';
import type { NotesStore } from '../../stores/notes';
import { tagsApi } from '../tags/tagsApi';
import { buildBatchMoveOptions, dropNestedIds, noteIdsFrom, selectedEntries } from './batch';
import { buildMenuItems, buildCopyLink, menuNodeFromEntry, type ContextActionId } from './contextMenu';
import { planBatchDrop, planRootDrop, type DropZone } from './dnd';
import {
  applyClick,
  clearSelection,
  createSelection,
  pruneSelection,
  selectAll,
  selectOnly,
  selectedInOrder,
  selectionCount,
  type SelectionState,
} from './selection';
import { explorerApi } from './treeApi';
import { guideColumns, nextFolderTitle, subtreeDragIds, visibleEntries } from './treeLogic';

interface Props {
  store: NotesStore;
  onfolder: (id: number) => void;
  oncreate: (parent: number | null) => void;
  onselectnote?: (noteId: number) => void;
  /** Called after a mutation, so hosts can drop derived caches. */
  onmutate?: () => void;
}

export const BROWSE_MODE_STORAGE_KEY = 'znotes.browseMode';

/** Restore the Browse tab's chosen mode across launches (defaults to tree). */
function readBrowseMode(): 'tree' | 'directory' {
  if (typeof window === 'undefined') return 'tree';
  try {
    return window.localStorage.getItem(BROWSE_MODE_STORAGE_KEY) === 'directory' ? 'directory' : 'tree';
  } catch {
    return 'tree';
  }
}

function writeBrowseMode(mode: 'tree' | 'directory'): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(BROWSE_MODE_STORAGE_KEY, mode);
  } catch {
    // Storage may be unavailable; the in-memory choice still applies.
  }
}

function createTree(refresh: () => void) {
  let treeEl: HTMLUListElement | null = null;
  let rootDropEl: HTMLDivElement | null = null;
  let collapsed = new Set<number>();
  let selection: SelectionState = createSelection();
  let dragIds: number[] = [];
  let dragRoots: number[] = [];
  let dragOver: { targetId: number | null; zone: DropZone | 'root' } | null = null;
  let dragGeometry = new Map<number, { top: number; height: number }>();
  let dragPoint = { x: 0, y: 0 };
  let dragTargetPoint = { x: 0, y: 0 };
  let dragGrab = { x: 0, y: 0 };
  let dragStart = { x: 0, y: 0 };
  let dragMotionFrame: number | null = null;
  let dragScrollStart = 0;
  let autoScrollFrame: number | null = null;
  let autoScrollVelocity = 0;
  let lastDragClientY = 0;
  let dragRelease = new Map<number, { x: number; y: number }>();
  let dragBadge = 0;
  let expandTimer: ReturnType<typeof setTimeout> | null = null;
  let menu: { x: number; y: number; ids: number[] } | null = null;
  /** Row currently being renamed in place (null when not editing). */
  let editingId: number | null = null;
  /** Browse tab middle pane has two persistent modes, remembered across launches. */
  let browseMode: 'tree' | 'directory' = readBrowseMode();
  let currentDir: number | null = null;
  let dirHistory: Array<number | null> = [];
  let visible: TreeEntryDto[] = [];
  let visibleIds: number[] = [];
  let parentIds = new Set<number>();
  let parentId: number | null = null;
  let positions = new Map<string, number>();
  function animateRows() {
    const next = new Map<string, number>();
    for (const row of treeEl?.querySelectorAll<HTMLElement>('[data-node]') ?? []) {
      const key = row.dataset.node!;
      const top = row.offsetTop;
      const old = positions.get(key);
      if (
        old != null &&
        old !== top &&
        !dragIds.length &&
        row.animate &&
        !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      ) {
        row.animate([{ translate: '0 ' + (old - top) + 'px' }, { translate: '0 0' }], {
          duration: 180,
          easing: 'ease-out',
        });
      }
      next.set(key, top);
    }
    positions = next;
  }
  function cancelExpand(): void {
    if (expandTimer !== null) {
      clearTimeout(expandTimer);
      expandTimer = null;
    }
  }

  function stepDragMotion(): void {
    // Follow the pointer exactly on the next frame. The previous easing made
    // the row lag behind the cursor, which is the main source of "heavy drag".
    dragPoint = { ...dragTargetPoint };
    dragMotionFrame = null;
    refresh();
  }

  /** Recompute the ghost's translate for a pointer position. */
  function setDragTarget(clientY: number): void {
    lastDragClientY = clientY;
    // Scrolling moves the row's layout slot; the translate must grow by the
    // same amount or the ghost drifts away from the pointer.
    const scrollDelta = (treeEl?.scrollTop ?? 0) - dragScrollStart;
    dragTargetPoint = {
      x: dragTargetPoint.x,
      y: clientY - dragGrab.y - dragStart.y + scrollDelta,
    };
  }

  function updateDragPoint(event: DragEvent): void {
    setDragTarget(event.clientY);
    dragTargetPoint.x = event.clientX - dragGrab.x - dragStart.x;
    updateAutoScroll(event.clientY);
    if (dragMotionFrame === null) {
      dragMotionFrame = requestAnimationFrame(stepDragMotion);
    }
  }

  function stopAutoScroll(): void {
    if (autoScrollFrame !== null) {
      cancelAnimationFrame(autoScrollFrame);
      autoScrollFrame = null;
    }
    autoScrollVelocity = 0;
  }

  /** Edge auto-scroll: speed grows from 0 to 16px/frame near the edges. */
  function updateAutoScroll(clientY: number): void {
    const rect = treeEl?.getBoundingClientRect();
    if (!rect) {
      return;
    }
    const edge = 44;
    const maxVelocity = 16;
    const fromTop = clientY - rect.top;
    const fromBottom = rect.bottom - clientY;
    let velocity = 0;
    if (fromTop < edge) {
      velocity = -Math.ceil((1 - Math.max(0, fromTop) / edge) * maxVelocity);
    } else if (fromBottom < edge) {
      velocity = Math.ceil((1 - Math.max(0, fromBottom) / edge) * maxVelocity);
    }
    autoScrollVelocity = velocity;
    if (velocity !== 0 && autoScrollFrame === null) {
      autoScrollFrame = requestAnimationFrame(autoScrollStep);
    } else if (velocity === 0 && autoScrollFrame !== null) {
      cancelAnimationFrame(autoScrollFrame);
      autoScrollFrame = null;
    }
  }

  function autoScrollStep(): void {
    const tree = treeEl;
    if (!tree || autoScrollVelocity === 0) {
      autoScrollFrame = null;
      return;
    }
    const before = tree.scrollTop;
    tree.scrollTop = before + autoScrollVelocity;
    if (tree.scrollTop === before) {
      // Reached either end; stop spinning until the pointer moves again.
      autoScrollFrame = null;
      autoScrollVelocity = 0;
      return;
    }
    setDragTarget(lastDragClientY);
    if (dragMotionFrame === null) {
      dragMotionFrame = requestAnimationFrame(stepDragMotion);
    }
    if (isBelowLastRow(lastDragClientY)) {
      dragOver = { targetId: null, zone: 'root' };
      cancelExpand();
    } else {
      const hit = hitTestAt(lastDragClientY);
      dragOver = hit ? { targetId: hit.entry.node.id, zone: hit.zone } : null;
      if (hit && hit.zone === 'into' && collapsed.has(hit.entry.node.id) && hasChildren(hit.entry.node.id)) {
        scheduleExpand(hit.entry.node.id);
      } else {
        cancelExpand();
      }
    }
    refresh();
    autoScrollFrame = requestAnimationFrame(autoScrollStep);
  }

  function cancelDragMotion(): void {
    if (dragMotionFrame !== null) {
      cancelAnimationFrame(dragMotionFrame);
      dragMotionFrame = null;
    }
  }

  function beginDragRelease(): void {
    if (dragIds.length === 0) {
      return;
    }
    const point = { ...dragPoint };
    dragRelease = new Map(dragIds.map((id) => [id, point]));
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        dragRelease = new Map();
        refresh();
      });
    });
  }

  /**
   * True when the pointer is below the bottom of the last visible row. The
   * blank tail of the tree acts as the root drop zone (append at root level),
   * while a pointer inside any row — including the dragged one — never does.
   */
  function isBelowLastRow(clientY: number): boolean {
    if (!treeEl || dragGeometry.size === 0) {
      return false;
    }
    let lastBottom = 0;
    for (const slot of dragGeometry.values()) {
      lastBottom = Math.max(lastBottom, slot.top + slot.height);
    }
    const treeRect = treeEl.getBoundingClientRect();
    const pointerY = clientY - treeRect.top + treeEl.scrollTop;
    return pointerY > lastBottom;
  }

  function hitTestDrag(event: DragEvent): { entry: TreeEntryDto; zone: DropZone } | null {
    return hitTestAt(event.clientY);
  }

  function hitTestAt(clientY: number): { entry: TreeEntryDto; zone: DropZone } | null {
    if (!treeEl) {
      return null;
    }
    const treeRect = treeEl.getBoundingClientRect();
    const pointerY = clientY - treeRect.top + treeEl.scrollTop;
    let closest: { entry: TreeEntryDto; zone: DropZone; distance: number } | null = null;
    for (const entry of visible) {
      if (dragIds.includes(entry.node.id)) {
        continue;
      }
      const slot = dragGeometry.get(entry.node.id);
      if (!slot) {
        continue;
      }
      const localY = pointerY - slot.top;
      const zone: DropZone =
        entry.node.node_type === 'folder' && localY > slot.height * 0.25 && localY < slot.height * 0.75
          ? 'into'
          : localY < slot.height / 2
            ? 'before'
            : 'after';
      const distance = localY < 0 ? -localY : localY > slot.height ? localY - slot.height : 0;
      if (!closest || distance < closest.distance) {
        closest = { entry, zone, distance };
      }
      if (dragOver?.targetId === entry.node.id && localY >= 0 && localY <= slot.height) {
        closest = { entry, zone, distance: -1 };
      }
    }
    return closest ? { entry: closest.entry, zone: closest.zone } : null;
  }

  /** Hovering a collapsed folder with a dragged row opens it, like Explorer. */
  function scheduleExpand(id: number): void {
    if (expandTimer !== null) {
      return;
    }
    expandTimer = setTimeout(() => {
      expandTimer = null;
      if (dragOver?.targetId === id && dragOver.zone === 'into' && collapsed.has(id)) {
        toggle(id);
        refresh();
        requestAnimationFrame(() => {
          if (dragOver?.targetId === id && dragOver.zone === 'into') {
            dragGeometry = measureDragRows();
            refresh();
          }
        });
      }
    }, 600);
  }
  function dragTransform(id: number): string {
    const release = dragRelease.get(id);
    if (release) {
      return `translate(${release.x}px, ${release.y}px)`;
    }
    if (dragIds.includes(id)) {
      return `translate(${dragPoint.x}px, ${dragPoint.y}px)`;
    }
    return '';
  }

  function measureDragRows(): Map<number, { top: number; height: number }> {
    const rows = new Map<number, { top: number; height: number }>();
    for (const element of treeEl?.querySelectorAll<HTMLElement>('[data-node]') ?? []) {
      const id = Number(element.dataset.node);
      const top = element.offsetTop;
      const height = element.offsetHeight;
      if (Number.isFinite(id)) {
        rows.set(id, { top, height });
      }
    }
    return rows;
  }

  function hasChildren(id: number): boolean {
    return parentIds.has(id);
  }

  function toggle(id: number): void {
    const next = new Set(collapsed);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    collapsed = next;
  }

  function render(
    { store, onfolder, oncreate, onselectnote, onmutate }: Props,
    { askPrompt, askConfirm, dialog }: ReturnType<typeof usePrompt>,
  ) {
    if (browseMode === 'directory') {
      if (currentDir !== null) {
        const current = store.tree.find(({ node }) => node.id === currentDir)?.node;
        if (!current || current.node_type !== 'folder' || current.deleted) {
          currentDir = null;
          dirHistory = [];
        }
      }
      visible = store.tree
        .filter(({ node }) => (node.parent_id ?? null) === currentDir && !node.deleted)
        .map((entry) => ({ ...entry, depth: 0 }));
    } else {
      visible = visibleEntries(store.tree, collapsed);
    }
    visibleIds = visible.map((entry) => entry.node.id);
    if (editingId !== null && !visibleIds.includes(editingId)) {
      editingId = null;
    }
    selection = pruneSelection(selection, visibleIds);
    const selectedVisible = selectedInOrder(visibleIds, selection);
    const guides = guideColumns(visible);
    parentIds = new Set(store.tree.map((e) => e.node.parent_id).filter((id): id is number => id !== null));
    const selected = store.tree.find((e) => e.node.id === store.selectedNodeId)?.node;
    parentId = browseMode === 'directory'
      ? currentDir
      : selected?.node_type === 'folder'
        ? selected.id
        : (selected?.parent_id ?? null);
    const menuNodes = menu
      ? store.tree.filter((e) => menu!.ids.includes(e.node.id)).map(menuNodeFromEntry)
      : [];
    const menuItems = buildMenuItems(menuNodes);
    const isDragging = dragIds.length > 0;
    function rowSelected(id: number): boolean {
      return selection.selected.size > 1 ? selection.selected.has(id) : store.selectedNodeId === id;
    }

    function titleOf(id: number): string {
      return store.tree.find((entry) => entry.node.id === id)?.node.title ?? '未命名';
    }

    /** Put keyboard focus back on the row after an inline rename ends. */
    function focusRowSoon(id: number): void {
      const focus = () => {
        // A newer inline rename (for example a freshly created folder) may
        // have started before this frame; never steal its focus.
        if (editingId !== null) {
          return;
        }
        treeEl
          ?.querySelector<HTMLButtonElement>(`[data-node="${id}"] .label`)
          ?.focus();
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(focus);
      } else {
        setTimeout(focus, 0);
      }
    }

    /** Turn a row's label into the in-place rename input. */
    function startRename(entry: TreeEntryDto): void {
      editingId = entry.node.id;
      refresh();
    }

    function cancelRename(id: number): void {
      editingId = null;
      refresh();
      focusRowSoon(id);
    }

    function commitRename(id: number, title: string): void {
      editingId = null;
      refresh();
      focusRowSoon(id);
      void (async () => {
        try {
          await store.renameNode(id, title);
          onmutate?.();
        } catch (reason) {
          store.error = reason instanceof Error ? reason.message : String(reason);
        } finally {
          refresh();
        }
      })();
    }

    function directoryPathLabel(id: number | null): string {
      if (id === null) return '根目录';
      const byId = new Map(store.tree.map(({ node }) => [node.id, node]));
      const titles: string[] = [];
      let current: number | null = id;
      const seen = new Set<number>();
      while (current !== null && !seen.has(current)) {
        seen.add(current);
        const node = byId.get(current);
        if (!node) break;
        titles.unshift(node.title || '未命名');
        current = node.parent_id ?? null;
      }
      return ['根目录', ...titles].join(' / ');
    }

    function enterDirectory(id: number): void {
      dirHistory = [...dirHistory, currentDir];
      currentDir = id;
      selection = clearSelection();
      editingId = null;
      menu = null;
      store.selectNode(id);
      onfolder(id);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function goBackDirectory(): void {
      if (dirHistory.length === 0) return;
      const previous = dirHistory[dirHistory.length - 1];
      dirHistory = dirHistory.slice(0, -1);
      currentDir = previous;
      selection = clearSelection();
      editingId = null;
      menu = null;
      store.selectNode(previous);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function setBrowseMode(next: 'tree' | 'directory'): void {
      if (browseMode === next) return;
      browseMode = next;
      writeBrowseMode(next);
      selection = clearSelection();
      editingId = null;
      menu = null;
      dragOver = null;
      refresh();
    }

    function selectEntry(entry: TreeEntryDto, event: MouseEvent): void {
      const mods = { ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey };
      const plain = !mods.ctrl && !mods.meta && !mods.shift;
      selection = applyClick(selection, visibleIds, entry.node.id, mods);
      store.selectNode(entry.node.id);
      if (plain && entry.node.node_type === 'folder') {
        if (browseMode === 'directory') {
          enterDirectory(entry.node.id);
          return;
        }
        if (collapsed.has(entry.node.id)) toggle(entry.node.id);
        onfolder(entry.node.id);
      }
      if (plain && entry.node.node_type === 'note' && onselectnote) {
        onselectnote(entry.node.id);
      }
    }

    function openEntry(entry: TreeEntryDto): void {
      if (entry.node.node_type === 'folder' && browseMode === 'directory') {
        enterDirectory(entry.node.id);
        return;
      }
      selection = selectOnly(entry.node.id);
      store.selectNode(entry.node.id);
      if (entry.node.node_type === 'folder') {
        onfolder(entry.node.id);
        if (collapsed.has(entry.node.id)) {
          toggle(entry.node.id);
        }
      } else {
        onselectnote?.(entry.node.id);
      }
    }

    function handleTreeKeydown(event: KeyboardEvent): void {
      if (event.isComposing) return;
      const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];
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
        treeEl?.querySelector<HTMLButtonElement>(`[data-node="${id}"] .label`)?.focus();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        selection = selectAll(visibleIds);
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
        store.selectNode(null);
      }
    }
    async function newFolderIn(parent: number | null): Promise<void> {
      // File-manager flow: create the folder immediately with a default name
      // and turn its row into the in-place rename input — no dialog.
      if (parent != null && collapsed.has(parent)) toggle(parent);
      const title = nextFolderTitle(store.tree, parent);
      const folder = await store.createNode(parent, 'folder', title);
      if (!folder) {
        return;
      }
      selection = selectOnly(folder.id);
      editingId = folder.id;
      onmutate?.();
      refresh();
    }

    function newFolder(): Promise<void> {
      return newFolderIn(parentId);
    }

    /** Move a batch of rows under `parentId` (`null` = root). */
    async function performMove(ids: number[], parentId: number | null): Promise<void> {
      // Drag ids include visible descendants for the preview; moving a root
      // already carries its subtree, so only the top-most rows are moved.
      for (const id of dropNestedIds(store.tree, ids)) {
        const moved = await store.moveNode(id, parentId);
        if (!moved) {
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
      const raw = await askPrompt({
        title: moving.length === 1 ? `移动「${titleOf(moving[0])}」` : `移动选中的 ${moving.length} 项`,
        label: '目标文件夹',
        confirmLabel: '移动',
        options: buildBatchMoveOptions(store.tree, moving),
      });
      if (raw === null) {
        return;
      }
      const target = parseMoveTarget(raw);
      if (target === undefined) {
        return;
      }
      await performMove(moving, target);
      selection = clearSelection();
    }

    /** Soft-delete the given rows (into the vault trash), after confirming. */
    async function deleteIds(ids: number[]): Promise<void> {
      const roots = dropNestedIds(store.tree, ids);
      if (roots.length === 0) {
        return;
      }
      const message =
        roots.length === 1
          ? `删除「${titleOf(roots[0])}」及其所有子节点？它们会移入回收站。`
          : `删除选中的 ${roots.length} 项？它们会移入回收站。`;
      const ok = await askConfirm(message, '删除');
      if (!ok) {
        return;
      }
      for (const id of roots) {
        await store.deleteNode(id);
      }
      selection = clearSelection();
      onmutate?.();
    }

    /** Batch-add a tag to every selected note (folders are skipped). */
    async function tagIds(ids: number[]): Promise<void> {
      const noteIds = noteIdsFrom(selectedEntries(store.tree, new Set(ids)));
      if (noteIds.length === 0) {
        return;
      }
      const raw = await askPrompt({
        title: `给 ${noteIds.length} 条笔记加标签`,
        label: '标签',
        confirmLabel: '添加',
        placeholder: '例如 项目/计划',
      });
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
      store.revision += 1;
      selection = clearSelection();
      onmutate?.();
    }

    async function copyLink(entry: TreeEntryDto): Promise<void> {
      const link = buildCopyLink(menuNodeFromEntry(entry));
      if (!link) {
        return;
      }
      try {
        await navigator.clipboard.writeText(link);
      } catch {
        // Clipboard access can be denied; the menu action simply does nothing.
      }
    }

    function openMenu(entry: TreeEntryDto, event: MouseEvent): void {
      event.preventDefault();
      if (!selection.selected.has(entry.node.id)) {
        selection = selectOnly(entry.node.id);
        store.selectNode(entry.node.id);
      }
      const ids = selectedInOrder(visibleIds, selection);
      const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
      menu = {
        x: event.clientX || box.left,
        y: event.clientY || box.bottom,
        ids: ids.length > 0 ? ids : [entry.node.id],
      };
    }

    async function handleMenuAction(action: ContextActionId): Promise<void> {
      const ids = menu?.ids ?? [];
      menu = null;
      if (ids.length === 0) {
        return;
      }
      const entry = store.tree.find((row) => row.node.id === ids[0]);
      if (!entry) {
        return;
      }
      switch (action) {
        case 'open':
          openEntry(entry);
          break;
        case 'rename':
          startRename(entry);
          break;
        case 'new-note':
          if (entry.node.node_type === 'folder') {
            if (collapsed.has(entry.node.id)) toggle(entry.node.id);
            oncreate(entry.node.id);
            refresh();
          }
          break;
        case 'new-folder':
          if (entry.node.node_type === 'folder') {
            await newFolderIn(entry.node.id);
          }
          break;
        case 'move':
          await moveIds(ids);
          break;
        case 'delete':
          await deleteIds(ids);
          break;
        case 'copy-link':
          await copyLink(entry);
          break;
        case 'tag':
          await tagIds(ids);
          break;
      }
    }
    function onDragStart(entry: TreeEntryDto, event: DragEvent): void {
      cancelExpand();
      dragGeometry = measureDragRows();
      const row = event.currentTarget as HTMLElement;
      const rect = row.getBoundingClientRect();
      dragGrab = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      dragStart = { x: rect.left, y: rect.top };
      dragScrollStart = treeEl?.scrollTop ?? 0;
      stopAutoScroll();
      dragTargetPoint = { x: 0, y: 0 };
      dragPoint = { x: 0, y: 0 };
      dragRoots = dropNestedIds(
        store.tree,
        selection.selected.has(entry.node.id) ? selectedInOrder(visibleIds, selection) : [entry.node.id],
      );
      // Expand the preview to every visible descendant so the whole subtree
      // follows the pointer; the move itself still applies to the roots only.
      dragIds = subtreeDragIds(visible, dragRoots);
      dragBadge = dragIds.length;
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', dragIds.join(','));
        const dragImage = document.createElement('canvas');
        dragImage.width = 1;
        dragImage.height = 1;
        event.dataTransfer.setDragImage(dragImage, 0, 0);
      }
    }

    function onDragEnd(): void {
      cancelExpand();
      stopAutoScroll();
      beginDragRelease();
      cancelDragMotion();
      dragIds = [];
      dragRoots = [];
      dragOver = null;
      dragBadge = 0;
      dragGeometry = new Map();
    }

    function onTreeDragOver(event: DragEvent): void {
      if (dragIds.length === 0) {
        return;
      }
      updateDragPoint(event);
      if (browseMode === 'tree' && isBelowLastRow(event.clientY)) {
        // The blank tail below the last row drops at the end of the root.
        event.preventDefault();
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = 'move';
        }
        cancelExpand();
        dragOver = { targetId: null, zone: 'root' };
        return;
      }
      const hit = hitTestDrag(event);
      if (!hit || dragIds.includes(hit.entry.node.id)) {
        cancelExpand();
        dragOver = null;
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'move';
      }
      const { entry, zone } = hit;
      if (dragOver?.targetId === entry.node.id && dragOver.zone === zone) {
        return;
      }
      dragOver = { targetId: entry.node.id, zone };
      if (zone === 'into' && collapsed.has(entry.node.id) && hasChildren(entry.node.id)) {
        scheduleExpand(entry.node.id);
      } else {
        cancelExpand();
      }
    }

    function onTreeDragLeave(event: DragEvent): void {
      const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (!treeEl || (related && treeEl.contains(related))) {
        return;
      }
      if (related && rootDropEl?.contains(related)) {
        return;
      }
      stopAutoScroll();
      if (dragOver) {
        dragOver = null;
      }
    }

    function onTreeDrop(event: DragEvent): void {
      event.preventDefault();
      event.stopPropagation();
      cancelExpand();
      stopAutoScroll();
      beginDragRelease();
      cancelDragMotion();
      const hint = dragOver;
      const ids = [...dragIds];
      dragIds = [];
      dragRoots = [];
      dragOver = null;
      if (ids.length === 0 || !hint) {
        return;
      }
      if (hint.targetId === null) {
        // Root tail: move to the top level AND sort to the very end of the
        // root siblings (works even when the rows already live at the root).
        void applyRootDrop(ids).finally(refresh);
        return;
      }
      void applyDrop(ids, hint.targetId, hint.zone as DropZone).finally(refresh);
    }

    function onRootDragOver(event: DragEvent): void {
      if (dragIds.length === 0) {
        return;
      }
      updateDragPoint(event);
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'move';
      }
      cancelExpand();
      dragOver = { targetId: null, zone: 'root' };
    }

    function onRootDragLeave(event: DragEvent): void {
      const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (related && (rootDropEl?.contains(related) || treeEl?.contains(related))) {
        return;
      }
      if (dragOver?.targetId === null) {
        dragOver = null;
      }
    }

    function onRootDrop(event: DragEvent): void {
      event.preventDefault();
      cancelExpand();
      stopAutoScroll();
      beginDragRelease();
      cancelDragMotion();
      const ids = [...dragIds];
      dragIds = [];
      dragRoots = [];
      dragOver = null;
      if (ids.length > 0) {
        void applyRootDrop(ids).finally(refresh);
      }
    }

    /**
     * Apply a drop on the root tail: move nested rows to the top level first,
     * then renumber the root siblings so the dragged rows end up last.
     */
    async function applyRootDrop(ids: number[]): Promise<void> {
      const roots = dropNestedIds(store.tree, ids);
      const plan = planRootDrop(store.tree, roots);
      if (!plan.ok) {
        return;
      }
      const dbPath = store.dbPath;
      if (!dbPath) {
        return;
      }
      if (plan.movesParent) {
        for (const id of roots) {
          const entry = store.tree.find((row) => row.node.id === id);
          if (entry && (entry.node.parent_id ?? null) === null) continue;
          const moved = await store.moveNode(id, null);
          if (!moved) {
            return;
          }
        }
      }
      for (const update of plan.sorts) {
        await explorerApi.reorderNode(dbPath, update.id, update.sort);
      }
      await store.refreshTree();
      store.revision += 1;
      selection = clearSelection();
      onmutate?.();
    }

    /** Apply a tree drop: move rows first when the parent changes, then renumber. */
    async function applyDrop(ids: number[], targetId: number, zone: DropZone): Promise<void> {
      const roots = dropNestedIds(store.tree, ids);
      const plan = planBatchDrop(store.tree, roots, { targetId, zone });
      if (!plan.ok) {
        return;
      }
      const dbPath = store.dbPath;
      if (!dbPath) {
        return;
      }
      if (plan.movesParent) {
        for (const id of roots) {
          const moved = await store.moveNode(id, plan.parentId);
          if (!moved) {
            return;
          }
        }
      }
      for (const update of plan.sorts) {
        await explorerApi.reorderNode(dbPath, update.id, update.sort);
      }
      await store.refreshTree();
      store.revision += 1;
      selection = clearSelection();
      onmutate?.();
    }
    function run(task: Promise<void>) {
      refresh();
      void task.finally(refresh);
    }
    return (
      <>
        <div className="explorer">
          <div className="toolbar">
            {browseMode === 'directory' ? (
              <button
                type="button"
                className="dir-back"
                aria-label="返回上一个目录"
                title="返回上一个目录"
                disabled={dirHistory.length === 0}
                onClick={() => {
                  goBackDirectory();
                  refresh();
                }}
              >
                <Glyph name="chevron-left" size={15} />
                <span>返回上一个目录</span>
              </button>
            ) : (
              <strong className="explorer-title">全部目录</strong>
            )}
            <button title="新建文件夹" aria-label="新建文件夹" onClick={() => run(newFolder())}>
              <Glyph name="folder" />
            </button>
            <button
              title="新建笔记"
              aria-label="新建笔记"
              onClick={() => {
                const target = browseMode === 'directory' ? currentDir : parentId;
                if (browseMode === 'tree' && target != null && collapsed.has(target)) toggle(target);
                oncreate(target);
                refresh();
              }}
            >
              <Glyph name="plus" />
            </button>
          </div>
          <div className="browse-subhead">
            <div className="browse-mode-switch" role="group" aria-label="浏览模式">
              <button
                type="button"
                aria-pressed={browseMode === 'tree'}
                className={browseMode === 'tree' ? 'active' : ''}
                onClick={() => {
                  setBrowseMode('tree');
                  refresh();
                }}
              >
                目录树
              </button>
              <button
                type="button"
                aria-pressed={browseMode === 'directory'}
                className={browseMode === 'directory' ? 'active' : ''}
                onClick={() => {
                  setBrowseMode('directory');
                  refresh();
                }}
              >
                文件管理
              </button>
            </div>
            {browseMode === 'directory' && (
              <span className="dir-path" title={directoryPathLabel(currentDir)}>
                {directoryPathLabel(currentDir)}
              </span>
            )}
          </div>
          {selectionCount(selection) >= 2 && (
            <div className="batch-bar" role="toolbar" aria-label="批量操作">
              <span className="batch-count">已选 {selectionCount(selection)} 项</span>
              <button onClick={() => run(moveIds(selectedVisible))}>移动</button>
              <button onClick={() => run(tagIds(selectedVisible))}>加标签</button>
              <button className="danger" onClick={() => run(deleteIds(selectedVisible))}>
                删除
              </button>
            </div>
          )}
          {store.error && (
            <p className="error" role="alert">
              {store.error}
            </p>
          )}
          {!visible.length && !store.loadingTree && (
            <div className="browse-empty">
              <p>{browseMode === 'directory' ? '这个目录还没有文件夹或笔记' : '还没有文件夹或笔记'}</p>
              <div className="browse-empty-actions">
                <button className="folder-empty" onClick={() => run(newFolder())}>
                  <Glyph name="plus" size={15} />
                  新建文件夹
                </button>
                <button
                  className="folder-empty"
                  onClick={() => {
                    oncreate(browseMode === 'directory' ? currentDir : parentId);
                    refresh();
                  }}
                >
                  <Glyph name="plus" size={15} />
                  新建笔记
                </button>
              </div>
            </div>
          )}
          <ul
            className="tree"
            ref={(el) => {
              treeEl = el;
            }}
            role="tree"
            aria-label={browseMode === 'directory' ? '当前目录内容' : '全部目录树'}
            aria-multiselectable="true"
            tabIndex={0}
            onKeyDown={(e) => {
              handleTreeKeydown(e.nativeEvent);
              refresh();
            }}
            onDragOver={(e) => {
              onTreeDragOver(e);
              refresh();
            }}
            onDrop={(e) => {
              onTreeDrop(e);
              refresh();
            }}
            onDragLeave={(e) => {
              onTreeDragLeave(e);
              refresh();
            }}
          >
            {visible.map((entry) => {
              const { node, depth } = entry;
              const folder = node.node_type === 'folder';
              const dragging = dragIds.includes(node.id);
              const expanded = !collapsed.has(node.id);
              const chosen = rowSelected(entry.node.id);
              const editing = editingId === node.id;
              const context = (event: MouseEvent) => {
                openMenu(entry, event);
                refresh();
              };
              return (
                <li
                  key={node.id}
                  role="treeitem"
                  data-node={node.id}
                  aria-level={depth + 1}
                  aria-expanded={folder && browseMode === 'tree' ? expanded : undefined}
                  aria-selected={chosen}
                  draggable={!editing}
                  className={[
                    'row',
                    chosen && 'selected',
                    editing && 'editing',
                    dragging && 'dragging',
                    dragOver?.targetId === node.id && 'drop-' + dragOver.zone,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  style={{
                    paddingLeft: depth * 18,
                    '--indent': `${depth * 18}px`,
                    transform: dragTransform(entry.node.id),
                  } as CSSProperties}
                  onContextMenu={(e) => {
                    if ((e.target as HTMLElement).closest('input')) {
                      return;
                    }
                    context(e);
                  }}
                  onDoubleClick={(e) => {
                    if (editing) {
                      return;
                    }
                    if ((e.target as HTMLElement).closest('.actions, .toggle, input')) {
                      return;
                    }
                    if (browseMode === 'directory') {
                      e.preventDefault();
                      if (folder) enterDirectory(node.id);
                      else onselectnote?.(node.id);
                      return;
                    }
                    e.preventDefault();
                    startRename(entry);
                  }}
                  onDragStart={(e) => {
                    if (editing) {
                      e.preventDefault();
                      return;
                    }
                    onDragStart(entry, e);
                    refresh();
                  }}
                  onDragEnd={() => {
                    onDragEnd();
                    refresh();
                  }}
                >
                  {dragging && dragRoots.includes(node.id) && (
                    <span className="drag-badge" aria-hidden="true">
                      {dragBadge}
                    </span>
                  )}
                  {depth > 0 && (
                    <span className="guides" aria-hidden="true">
                      {guides.get(node.id)?.map((g) => (
                        <span key={g.x} className="guide" style={{ left: g.x }} />
                      ))}
                      <span className="elbow" style={{ left: (depth - 1) * 18 + 9 }} />
                    </span>
                  )}
                  {browseMode === 'directory' ? (
                    <span className="toggle-spacer" aria-hidden="true" />
                  ) : folder && hasChildren(node.id) ? (
                    <button
                      className="toggle"
                      aria-expanded={expanded}
                      aria-label={expanded ? '折叠' : '展开'}
                      onClick={() => {
                        toggle(node.id);
                        refresh();
                      }}
                    >
                      <Glyph name="chevron-right" size={12} />
                    </button>
                  ) : (
                    <span className="toggle-spacer" />
                  )}
                  {editing ? (
                    <div className={'label editing' + (chosen ? ' selected' : '')}>
                      <span className="icon" aria-hidden="true">
                        <Glyph name={folder ? 'folder' : 'file'} size={16} />
                      </span>
                      <InlineRename
                        key={node.id}
                        initialValue={node.title || '未命名'}
                        ariaLabel={`重命名${folder ? '文件夹' : '笔记'}「${node.title || '未命名'}」`}
                        onCommit={(title) => commitRename(node.id, title)}
                        onCancel={() => cancelRename(node.id)}
                      />
                    </div>
                  ) : (
                    <button
                      className={'label' + (chosen ? ' selected' : '')}
                      onClick={(e) => {
                        selectEntry(entry, e);
                        refresh();
                      }}
                    >
                      <span className="icon" aria-hidden="true">
                        <Glyph name={folder ? 'folder' : 'file'} size={16} />
                      </span>
                      <span className="title">{node.title || '未命名'}</span>
                    </button>
                  )}
                  <span className="actions">
                    {folder && (
                      <>
                        <button
                          title="在此文件夹新建文件夹"
                          aria-label={`在「${node.title || '未命名'}」中新建文件夹`}
                          onClick={(event) => {
                            event.stopPropagation();
                            run(newFolderIn(node.id));
                          }}
                        >
                          <Glyph name="folder-add" size={16} />
                        </button>
                        <button
                          title="在此文件夹新建笔记"
                          aria-label={`在「${node.title || '未命名'}」中新建笔记`}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (collapsed.has(node.id)) toggle(node.id);
                            oncreate(node.id);
                            refresh();
                          }}
                        >
                          <Glyph name="file-add" size={16} />
                        </button>
                      </>
                    )}
                    <button
                      aria-label={'更多操作：' + (node.title || '未命名')}
                      aria-haspopup="menu"
                      onClick={context}
                    >
                      <Glyph name="more" size={18} />
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
          <div
            className={'root-drop' + (dragOver?.zone === 'root' ? ' active' : '')}
            hidden={!isDragging || browseMode === 'directory'}
            ref={(el) => {
              rootDropEl = el;
            }}
            role="presentation"
            onDragOver={(e) => {
              onRootDragOver(e);
              refresh();
            }}
            onDragLeave={(e) => {
              onRootDragLeave(e);
              refresh();
            }}
            onDrop={(e) => {
              onRootDrop(e);
              refresh();
            }}
          >
            拖到这里移到顶层末尾
          </div>
        </div>
        {dialog}
        {menu && (
          <ContextMenu
            x={menu.x}
            y={menu.y}
            items={menuItems}
            onaction={(id) => run(handleMenuAction(id))}
            onclose={() => {
              menu = null;
              refresh();
            }}
          />
        )}
      </>
    );
  }
  return {
    render,
    animateRows,
    dispose: () => {
      cancelExpand();
      cancelDragMotion();
    },
  };
}
export default function ExplorerTree(props: Props) {
  useStore(props.store);
  const prompt = usePrompt();
  const [, refresh] = useReducer((n) => n + 1, 0);
  const [tree] = useState(() => createTree(refresh));
  useLayoutEffect(tree.animateRows);
  useLayoutEffect(() => tree.dispose, [tree]);
  return tree.render(props, prompt);
}
