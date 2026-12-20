import { memo, useState, useLayoutEffect, useReducer, type PointerEvent as ReactPointerEvent } from 'react';
import ContextMenu from '../../components/ContextMenu';
import { usePrompt } from '../../components/usePrompt';
import { useStore } from '../../stores/externalStore';
import './ExplorerTree.css';
import type { TreeEntryDto } from '../../ipc/bindings';
import type { NotesStore } from '../../stores/notes';
import { buildBatchMoveTree, dropNestedIds } from './batch';
import { readBrowseMode, writeBrowseMode } from './browseMode';
import { buildMenuItems, buildBlankMenuItems, menuNodeFromEntry } from './contextMenu';
import { buildDeleteConfirm } from './deleteConfirm';
import type { ExportScope } from '../export/transferFlow';
import { MARQUEE_THRESHOLD, marqueeSelection, rectBetween, rectsIntersect } from './multiSelect';
import ExplorerEmpty from './ExplorerEmpty';
import ExplorerHeader from './ExplorerHeader';
import ExplorerRootDrop from './ExplorerRootDrop';
import ExplorerRow from './ExplorerRow';
import { createExplorerActions, reportOperationError, reportStoreError } from './explorerActions';
import { createExplorerDrag } from './explorerDrag';
import {
  clearSelection,
  createSelection,
  pruneSelection,
  selectAll as selectAllSelection,
  selectOnly,
  selectedInOrder,
  selectionCount,
  type SelectionState,
} from './selection';
import { handleTreeKeydown, type TreeKeyboardHost } from './treeKeyboard';
import { childFolderCrumbs } from './folders';
import { presenceByRow, type RowPresence } from './presenceMap';
import type { NotePresencePeer } from '../collab/notePresence';
import { guideColumns, visibleEntries } from './treeLogic';

export { BROWSE_MODE_STORAGE_KEY } from './browseMode';

interface Props {
  store: NotesStore;
  onfolder: (id: number) => void;
  oncreate: (parent: number | null) => void;
  onselectnote?: (noteId: number) => void;
  /** Called after a mutation, so hosts can drop derived caches. */
  onmutate?: () => void;
  /** Import into a folder (`null` = the vault's default folder). */
  onimport?: (parentId: number | null) => void | Promise<void>;
  /** Export a folder subtree / notes / the whole library. */
  onexport?: (scope: ExportScope) => void | Promise<void>;
  /** Other devices of the same account viewing notes (account-wide presence). */
  presence?: readonly NotePresencePeer[];
}

function createTree(refresh: () => void) {
  let treeEl: HTMLUListElement | null = null;
  let rootDropEl: HTMLDivElement | null = null;
  let collapsed = new Set<number>();
  let selection: SelectionState = createSelection();
  let menu: { x: number; y: number; ids: number[]; blank?: boolean } | null = null;
  /** Row currently being renamed in place (null when not editing). */
  let editingId: number | null = null;
  /** Browse tab middle pane has two persistent modes, remembered across launches. */
  let browseMode: 'tree' | 'directory' = readBrowseMode();
  let currentDir: number | null = null;
  let dirHistory: Array<number | null> = [];
  let dirForward: Array<number | null> = [];
  /** Direction of a pending directory enter/back transition (played after render). */
  let pendingDirMotion: 'forward' | 'backward' | null = null;
  /** Last creation the tree revealed (highlights, expands and scrolls to it). */
  let handledRevealToken = -1;
  /** Newly created row waiting to be scrolled into view after render. */
  let pendingScrollId: number | null = null;
  /** File-manager-only checkbox multi-select mode. */
  let multiSelect = false;
  /** Live marquee rectangle (client coordinates) while dragging blank space. */
  let marquee: { left: number; top: number; width: number; height: number } | null = null;
  /** Tear-down for the active marquee pointer session. */
  let stopMarquee: (() => void) | null = null;
  let visible: TreeEntryDto[] = [];
  let visibleIds: number[] = [];
  let parentIds = new Set<number>();
  let parentId: number | null = null;
  let positions = new Map<string, number>();
  let currentStore: NotesStore | null = null;
  let currentOnMutate: (() => void) | undefined;
  /** Presence marker per visible row from the last render (for move origins). */
  let lastPresenceRows = new Map<number, RowPresence>();
  /**
   * Marker rectangles captured just before a folder is opened / expanded, so
   * the post-render markers can glide from the folder row to their new rows.
   */
  let pendingPresenceOrigins: Map<number, { rect: DOMRect; clientIds: number[] }> | null =
    null;
  /** Running presence-marker flight animations, keyed by marker element. */
  const presenceAnimations = new Map<HTMLElement, { cancel?: () => void }>();

  function capturePresenceOrigins(): void {
    if (!treeEl || lastPresenceRows.size === 0) return;
    const origins = new Map<number, { rect: DOMRect; clientIds: number[] }>();
    for (const marker of treeEl.querySelectorAll<HTMLElement>('[data-presence-marker]')) {
      const rowId = Number(marker.dataset.presenceMarker);
      if (!Number.isFinite(rowId)) continue;
      const presence = lastPresenceRows.get(rowId);
      if (!presence) continue;
      origins.set(rowId, {
        rect: marker.getBoundingClientRect(),
        clientIds: presence.peers.map((peer) => peer.clientId),
      });
    }
    if (origins.size > 0) pendingPresenceOrigins = origins;
  }

  function hasChildren(id: number): boolean {
    return parentIds.has(id);
  }

  function toggle(id: number): void {
    const expanding = collapsed.has(id);
    if (expanding) capturePresenceOrigins();
    const next = new Set(collapsed);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    collapsed = next;
  }

  const drag = createExplorerDrag({
    refresh,
    getTreeEl: () => treeEl,
    getRootDropEl: () => rootDropEl,
    getCollapsed: () => collapsed,
    toggle,
    hasChildren,
    getVisible: () => visible,
    getVisibleIds: () => visibleIds,
    getBrowseMode: () => browseMode,
    getSelection: () => selection,
    getMultiSelect: () => browseMode === 'directory' && multiSelect,
    clearSelection: () => {
      selection = clearSelection();
    },
    getStore: () => currentStore as NotesStore,
    getOnMutate: () => currentOnMutate,
  });
  const {
    dragTransform,
    onDragStart,
    onDragEnd,
    onTreeDragOver,
    onTreeDragLeave,
    onTreeDrop,
    onRootDragOver,
    onRootDragLeave,
    onRootDrop,
  } = drag;

  /** Expand every collapsed ancestor of `start` so its row becomes visible. */
  function expandAncestors(start: number | null): void {
    if (start === null) return;
    const byId = new Map((currentStore?.tree ?? []).map(({ node }) => [node.id, node]));
    let next: Set<number> | null = null;
    const seen = new Set<number>();
    let current: number | null = start;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      if (collapsed.has(current)) {
        next = next ?? new Set(collapsed);
        next.delete(current);
      }
      current = byId.get(current)?.parent_id ?? null;
    }
    if (next) collapsed = next;
  }

  function animateRows() {
    // Presence markers that moved off an opened / expanded folder row glide to
    // their new note or subfolder rows (one flight per new marker, matching the
    // peer ids that used to sit on the folder). Plan the flights before any
    // row FLIP / directory slide starts so the target rect is the resting
    // layout position. Reduced motion jumps directly.
    const origins = pendingPresenceOrigins;
    pendingPresenceOrigins = null;
    const presenceFlights: Array<{ marker: HTMLElement; dx: number; dy: number }> = [];
    for (const [element, animation] of [...presenceAnimations]) {
      if (!element.isConnected) {
        animation.cancel?.();
        presenceAnimations.delete(element);
      }
    }
    if (
      origins &&
      origins.size > 0 &&
      treeEl &&
      !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      for (const marker of treeEl.querySelectorAll<HTMLElement>('[data-presence-marker]')) {
        const rowId = Number(marker.dataset.presenceMarker);
        if (!Number.isFinite(rowId) || origins.has(rowId)) continue;
        const presence = lastPresenceRows.get(rowId);
        if (!presence) continue;
        const ids = new Set(presence.peers.map((peer) => peer.clientId));
        let source: { rect: DOMRect } | null = null;
        for (const [originId, origin] of origins) {
          if (originId === rowId) continue;
          if (origin.clientIds.some((id) => ids.has(id))) {
            source = origin;
            break;
          }
        }
        if (!source) continue;
        const target = marker.getBoundingClientRect();
        const from = source.rect;
        if (
          !(from.width > 0 && from.height > 0) ||
          !(target.width > 0 && target.height > 0) ||
          typeof marker.animate !== 'function'
        ) {
          continue;
        }
        const dx = from.left + from.width / 2 - (target.left + target.width / 2);
        const dy = from.top + from.height / 2 - (target.top + target.height / 2);
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
        presenceFlights.push({ marker, dx, dy });
      }
    }
    const next = new Map<string, number>();
    for (const row of treeEl?.querySelectorAll<HTMLElement>('[data-node]') ?? []) {
      const key = row.dataset.node!;
      const top = row.offsetTop;
      const old = positions.get(key);
      if (
        old != null &&
        old !== top &&
        !drag.isDragging() &&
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
    const direction = pendingDirMotion;
    if (direction && treeEl) {
      pendingDirMotion = null;
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (!reduce && typeof treeEl.animate === 'function') {
        const treeOffset = direction === 'forward' ? '16px 0' : '-16px 0';
        treeEl.animate(
          [
            { opacity: 0, translate: treeOffset },
            { opacity: 1, translate: '0 0' },
          ],
          { duration: 220, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' },
        );
      }
    }
    for (const { marker, dx, dy } of presenceFlights) {
      presenceAnimations.get(marker)?.cancel?.();
      try {
        const animation = marker.animate(
          [
            { transform: `translate(${dx}px, ${dy}px)` },
            { transform: 'translate(0px, 0px)' },
          ],
          { duration: 220, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' },
        ) as unknown as { cancel?: () => void };
        presenceAnimations.set(marker, animation);
      } catch {
        // Animation unavailable: the marker simply appears in place.
      }
    }
    // Smoothly bring a freshly created row into view (after a directory switch
    // or ancestor expansion has rendered it). While the browse tab is hidden,
    // keep the request pending so it scrolls once the tab is shown again.
    if (pendingScrollId !== null && treeEl && !treeEl.closest('[hidden]')) {
      const id = pendingScrollId;
      pendingScrollId = null;
      const row = treeEl.querySelector<HTMLElement>(`[data-node="${id}"]`);
      if (row) {
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        if (typeof row.scrollIntoView === 'function') {
          row.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
        } else if (typeof treeEl.scrollTo === 'function') {
          const top = row.offsetTop - treeEl.clientHeight / 2 + row.offsetHeight / 2;
          treeEl.scrollTo({ top: Math.max(0, top), behavior: reduce ? 'auto' : 'smooth' });
        }
      }
    }
  }

  function render(
    { store, onfolder, oncreate, onselectnote, onmutate, onimport, onexport, presence: presencePeers = [] }: Props,
    { askPrompt, askConfirmAt, dialog }: ReturnType<typeof usePrompt>,
  ) {
    currentStore = store;
    currentOnMutate = onmutate;
    // A node was just created (note or folder): highlight it with the normal
    // selected-row pill, expand its ancestors in tree mode, or switch the
    // file-manager listing to the folder that owns it; then scroll to it.
    if (store.revealToken !== handledRevealToken && store.revealNodeId !== null) {
      handledRevealToken = store.revealToken;
      const revealEntry = store.tree.find(({ node }) => node.id === store.revealNodeId);
      if (revealEntry) {
        pendingScrollId = revealEntry.node.id;
        multiSelect = false;
        if (browseMode === 'tree') {
          expandAncestors(revealEntry.node.parent_id ?? null);
          selection = selectOnly(revealEntry.node.id);
        } else {
          const owner = revealEntry.node.parent_id ?? null;
          if (owner !== currentDir) {
            dirHistory = [...dirHistory, currentDir];
            dirForward = [];
            currentDir = owner;
            selection = selectOnly(revealEntry.node.id);
            editingId = null;
            menu = null;
            positions = new Map();
            pendingDirMotion = 'forward';
          } else {
            selection = selectOnly(revealEntry.node.id);
          }
        }
      }
    }
    if (browseMode === 'directory') {
      if (currentDir !== null) {
        const current = store.tree.find(({ node }) => node.id === currentDir)?.node;
        if (!current || current.node_type !== 'folder' || current.deleted) {
          currentDir = null;
          dirHistory = [];
          dirForward = [];
          pendingDirMotion = null;
        }
      }
      visible = store.tree
        .filter(({ node }) => (node.parent_id ?? null) === currentDir && !node.deleted)
        .map((entry) => ({ ...entry, depth: 0 }));
    } else {
      visible = visibleEntries(store.tree, collapsed);
    }
    visibleIds = visible.map((entry) => entry.node.id);
    const presenceRows = presenceByRow(store.tree, presencePeers, {
      browseMode,
      collapsed,
      currentDir,
    });
    lastPresenceRows = presenceRows;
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
    const menuNodes = menu && !menu.blank
      ? store.tree.filter((e) => menu!.ids.includes(e.node.id)).map(menuNodeFromEntry)
      : [];
    const menuItems = menu?.blank
      ? buildBlankMenuItems({ currentFolder: browseMode === 'directory' && currentDir !== null })
      : buildMenuItems(menuNodes);
    const dragIds = drag.getDraggingIds();
    const dragRoots = drag.getDragRoots();
    const dragOver = drag.getDragOver();
    const dragBadge = drag.getDragBadge();
    const isDragging = dragIds.length > 0;
    function rowSelected(id: number): boolean {
      if (browseMode === 'directory' && multiSelect) {
        return selection.selected.has(id);
      }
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
          reportStoreError(store);
          onmutate?.();
        } catch (reason) {
          reportOperationError(reason);
        } finally {
          refresh();
        }
      })();
    }

    function directoryCrumbs(id: number | null): Array<{ id: number | null; title: string }> {
      const crumbs: Array<{ id: number | null; title: string }> = [
        { id: null, title: '主目录' },
      ];
      if (id === null) return crumbs;
      const byId = new Map(store.tree.map(({ node }) => [node.id, node]));
      const chain: Array<{ id: number; title: string }> = [];
      let current: number | null = id;
      const seen = new Set<number>();
      while (current !== null && !seen.has(current)) {
        seen.add(current);
        const node = byId.get(current);
        if (!node) break;
        chain.unshift({ id: node.id, title: node.title || '未命名' });
        current = node.parent_id ?? null;
      }
      return [...crumbs, ...chain];
    }

    function renameCurrentFolder(title: string): void {
      if (currentDir === null) return;
      const id = currentDir;
      run(store.renameNode(id, title).then(() => {
        reportStoreError(store);
        onmutate?.();
      }));
    }

    function resetDirectorySelection(): void {
      stopMarquee?.();
      stopMarquee = null;
      marquee = null;
      multiSelect = false;
      selection = clearSelection();
      editingId = null;
      menu = null;
      positions = new Map();
      pendingDirMotion = null;
    }

    function enterDirectory(id: number): void {
      capturePresenceOrigins();
      dirHistory = [...dirHistory, currentDir];
      dirForward = [];
      currentDir = id;
      resetDirectorySelection();
      pendingDirMotion = 'forward';
      store.selectNode(id);
      onfolder(id);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function goBackDirectory(): void {
      if (dirHistory.length === 0) return;
      capturePresenceOrigins();
      const previous = dirHistory[dirHistory.length - 1];
      dirHistory = dirHistory.slice(0, -1);
      dirForward = [...dirForward, currentDir];
      currentDir = previous;
      resetDirectorySelection();
      pendingDirMotion = 'backward';
      store.selectNode(previous);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function goForwardDirectory(): void {
      if (dirForward.length === 0) return;
      capturePresenceOrigins();
      const next = dirForward[dirForward.length - 1];
      dirForward = dirForward.slice(0, -1);
      dirHistory = [...dirHistory, currentDir];
      currentDir = next;
      resetDirectorySelection();
      pendingDirMotion = 'forward';
      store.selectNode(next);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function goUpDirectory(): void {
      if (currentDir === null) return;
      capturePresenceOrigins();
      const current = store.tree.find(({ node }) => node.id === currentDir)?.node;
      const parent = current?.parent_id ?? null;
      dirHistory = [...dirHistory, currentDir];
      dirForward = [];
      currentDir = parent;
      resetDirectorySelection();
      pendingDirMotion = 'backward';
      store.selectNode(parent);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function navigateToDirectory(target: number | null): void {
      if (target === currentDir) return;
      capturePresenceOrigins();
      dirHistory = [...dirHistory, currentDir];
      dirForward = [];
      currentDir = target;
      resetDirectorySelection();
      pendingDirMotion = 'backward';
      store.selectNode(target);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function setBrowseMode(next: 'tree' | 'directory'): void {
      if (browseMode === next) return;
      browseMode = next;
      writeBrowseMode(next);
      stopMarquee?.();
      stopMarquee = null;
      marquee = null;
      multiSelect = false;
      selection = clearSelection();
      editingId = null;
      menu = null;
      drag.clearDropTarget();
      refresh();
    }

    function toggleMultiSelect(): void {
      if (browseMode !== 'directory') return;
      multiSelect = !multiSelect;
      selection = clearSelection();
      editingId = null;
      menu = null;
      refresh();
    }

    function exitMultiSelect(): void {
      multiSelect = false;
      selection = clearSelection();
      editingId = null;
      menu = null;
      store.selectNode(null);
      refresh();
    }

    /**
     * Start a marquee selection on blank space inside the listing (directory
     * mode, whether or not multi-select mode is on). Dragging across rows
     * selects them; as soon as at least one row is selected the listing
     * switches into multi-select mode (checkboxes + bottom batch bar). In
     * multi-select mode intersecting rows join the selection that existed
     * when the drag began; outside it the drag starts from an empty baseline.
     * A press without movement exits multi-select mode in directory mode.
     */
    function startMarquee(event: ReactPointerEvent<HTMLUListElement>): void {
      if (browseMode !== 'directory' || event.button !== 0) return;
      const target = event.target as HTMLElement;
      if (target.closest('.row, button, input, .actions')) return;
      if (!treeEl) return;
      event.preventDefault();
      stopMarquee?.();
      refresh();
      const tree = treeEl;
      const startX = event.clientX;
      const startY = event.clientY;
      // In multi-select mode a new marquee builds on the existing selection;
      // outside it the drag starts from an empty baseline (never carries the
      // previously opened row over).
      const baseline = multiSelect ? selection : clearSelection();
      let moved = false;
      let cancelled = false;
      let frame: number | null = null;
      let latest: { x: number; y: number } | null = null;

      function hitIds(rect: { left: number; top: number; right: number; bottom: number }): number[] {
        const ids: number[] = [];
        for (const row of tree.querySelectorAll<HTMLElement>('[data-node]')) {
          const box = row.getBoundingClientRect();
          if (
            rectsIntersect(rect, {
              left: box.left,
              top: box.top,
              right: box.right,
              bottom: box.bottom,
            })
          ) {
            const id = Number(row.dataset.node);
            if (Number.isFinite(id)) ids.push(id);
          }
        }
        return ids;
      }

      function apply(): void {
        frame = null;
        if (!latest || cancelled) return;
        const rect = rectBetween(startX, startY, latest.x, latest.y);
        marquee = {
          left: rect.left,
          top: rect.top,
          width: rect.right - rect.left,
          height: rect.bottom - rect.top,
        };
        const hits = hitIds(rect);
        const next = marqueeSelection(baseline, hits);
        if (!multiSelect && next.selected.size > 0) {
          // The marquee caught something: enter multi-select mode right away
          // so the checkboxes slide in and the bottom batch bar appears while
          // the drag is still going.
          multiSelect = true;
          editingId = null;
          menu = null;
        }
        selection = next;
        refresh();
      }

      function onMove(e: PointerEvent): void {
        if (cancelled) return;
        latest = { x: e.clientX, y: e.clientY };
        if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) < MARQUEE_THRESHOLD) {
          return;
        }
        moved = true;
        if (frame === null) frame = requestAnimationFrame(apply);
      }

      function cleanup(): void {
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onCancel, true);
        window.removeEventListener('keydown', onKey, true);
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        stopMarquee = null;
        marquee = null;
      }

      function onUp(): void {
        if (cancelled) return;
        cancelled = true;
        if (moved) {
          // Flush the final pointer position so the last hit set wins.
          if (latest) {
            const rect = rectBetween(startX, startY, latest.x, latest.y);
            const next = marqueeSelection(baseline, hitIds(rect));
            if (!multiSelect && next.selected.size > 0) {
              multiSelect = true;
              editingId = null;
              menu = null;
            }
            selection = next;
          }
        } else if (multiSelect) {
          // A plain click on blank space leaves multi-select mode entirely.
          multiSelect = false;
          selection = clearSelection();
          editingId = null;
          menu = null;
          store.selectNode(null);
        }
        cleanup();
        refresh();
      }

      function onCancel(): void {
        cancelled = true;
        cleanup();
        refresh();
      }

      function onKey(e: KeyboardEvent): void {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        cancelled = true;
        cleanup();
        refresh();
      }

      stopMarquee = () => {
        cancelled = true;
        cleanup();
      };
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onCancel, true);
      window.addEventListener('keydown', onKey, true);
    }

    const keyboardHost: TreeKeyboardHost = {
      store,
      getVisible: () => visible,
      getVisibleIds: () => visibleIds,
      getBrowseMode: () => browseMode,
      getCollapsed: () => collapsed,
      getDirHistory: () => dirHistory,
      getTreeEl: () => treeEl,
      getSelection: () => selection,
      setSelection: (next) => {
        selection = next;
      },
      hasChildren,
      toggle,
      goBackDirectory,
      enterDirectory,
      startRename,
      getMultiSelect: () => browseMode === 'directory' && multiSelect,
      exitMultiSelect,
    };
    const {
      selectEntry,
      newFolderIn,
      newFolder,
      moveIds,
      deleteIds,
      tagIds,
      openMenu,
      openBlankMenu,
      handleMenuAction,
    } = createExplorerActions({
      store,
      onfolder,
      oncreate,
      onselectnote,
      onmutate,
      refresh,
      askDeleteConfirm: (input, point) => {
        const copy = buildDeleteConfirm(input);
        return askConfirmAt(copy.heading, { x: point.x, y: point.y, detail: copy.detail });
      },
      askMove: (moving) =>
        askPrompt({
          title: moving.length === 1 ? `移动「${titleOf(moving[0])}」` : `移动选中的 ${moving.length} 项`,
          label: '目标文件夹',
          confirmLabel: '移动',
          tree: buildBatchMoveTree(store.tree, moving),
        }),
      askTag: (noteIds) =>
        askPrompt({
          title: `给 ${noteIds.length} 条笔记加标签`,
          label: '标签',
          confirmLabel: '添加',
          placeholder: '例如 项目/计划',
        }),
      askImport: async (parentId) => {
        if (onimport) await onimport(parentId);
      },
      runExport: async (scope) => {
        if (onexport) await onexport(scope);
      },
      getSelection: () => selection,
      setSelection: (next) => {
        selection = next;
      },
      getEditingId: () => editingId,
      setEditingId: (next) => {
        editingId = next;
      },
      getCollapsed: () => collapsed,
      toggle,
      getVisibleIds: () => visibleIds,
      getBrowseMode: () => browseMode,
      getMenu: () => menu,
      setMenu: (next) => {
        menu = next;
      },
      getParentId: () => parentId,
      getCurrentDir: () => currentDir,
      isMultiSelect: () => browseMode === 'directory' && multiSelect,
      setMultiSelect: (on) => {
        multiSelect = on;
      },
      startRename,
      enterDirectory,
    });

    /**
     * Move the dragged rows into `target` (an ancestor crumb; `null` = root).
     * Notes cannot live at the root: such a move is rejected by the store and
     * its error message is shown, while folders may move to the root.
     */
    async function applyCrumbDrop(target: number | null, draggedIds: number[]): Promise<void> {
      const roots = dropNestedIds(store.tree, draggedIds);
      if (roots.length === 0) return;
      let moved = false;
      for (const id of roots) {
        const ok = await store.moveNode(id, target);
        if (!ok) {
          // One rejected row (e.g. a note dropped on 主目录) stops the rest;
          // capture the error before refreshing any earlier successful moves.
          reportStoreError(store);
          break;
        }
        moved = true;
      }
      if (moved) {
        selection = clearSelection();
        multiSelect = false;
        onmutate?.();
        await store.refreshTree();
        reportStoreError(store);
      }
      refresh();
    }

    function run(task: Promise<void>) {
      refresh();
      void task.catch(reportOperationError).finally(refresh);
    }
    return (
      <>
        <div
          className="explorer"
          onContextMenu={(event) => {
            const target = event.target as HTMLElement;
            if (target.closest('.row, input, button')) {
              return;
            }
            openBlankMenu(event);
            refresh();
          }}
        >
          <ExplorerHeader
            browseMode={browseMode}
            canGoBack={dirHistory.length > 0}
            canGoForward={dirForward.length > 0}
            canGoUp={currentDir !== null}
            crumbs={browseMode === 'directory' ? directoryCrumbs(currentDir) : []}
            onBack={() => {
              goBackDirectory();
              refresh();
            }}
            onForward={() => {
              goForwardDirectory();
              refresh();
            }}
            onUp={() => {
              goUpDirectory();
              refresh();
            }}
            onNavigate={(id) => {
              navigateToDirectory(id);
            }}
            childFolders={(parent) => childFolderCrumbs(store.tree, parent)}
            onRenameCurrent={renameCurrentFolder}
            onNewFolder={() => run(newFolder())}
            onNewNote={() => {
              const target = browseMode === 'directory' ? currentDir : parentId;
              if (browseMode === 'tree' && target != null && collapsed.has(target)) toggle(target);
              oncreate(target);
              refresh();
            }}
            onModeChange={(next) => {
              pendingDirMotion = null;
              setBrowseMode(next);
              refresh();
            }}
            multiSelect={browseMode === 'directory' && multiSelect}
            onToggleMultiSelect={toggleMultiSelect}
            onDropCrumb={(target) => {
              if (browseMode !== 'directory' || target === currentDir) {
                refresh();
                return;
              }
              const dragged = drag.getDraggingIds();
              if (dragged.length > 0) {
                // Drop onto a breadcrumb: move the dragged rows (the whole
                // multi-selection when the drag started on a selected row).
                // Clear the drag state here too, since the drop happened
                // outside the tree list.
                drag.resetDrag();
                run(applyCrumbDrop(target, dragged));
              }
              refresh();
            }}
          />
          {browseMode === 'directory' && (
            <div className="file-columns" aria-hidden="true">
              <span className="col-name">名称</span>
              <span className="cell-created">创建时间</span>
              <span className="cell-updated">修改时间</span>
              <span className="col-actions" />
            </div>
          )}
          {!visible.length && !store.loadingTree && (
            <ExplorerEmpty
              browseMode={browseMode}
              onNewFolder={() => run(newFolder())}
              onNewNote={() => {
                oncreate(browseMode === 'directory' ? currentDir : parentId);
                refresh();
              }}
            />
          )}
          <ul
            className={
              'tree' +
              (browseMode === 'directory' && multiSelect ? ' multi-select' : '') +
              (marquee ? ' marqueeing' : '')
            }
            ref={(el) => {
              treeEl = el;
            }}
            role="tree"
            aria-label={browseMode === 'directory' ? '当前目录内容' : '全部目录树'}
            aria-multiselectable="true"
            tabIndex={0}
            onPointerDown={startMarquee}
            onKeyDown={(e) => {
              handleTreeKeydown(e.nativeEvent, keyboardHost);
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
              const { node } = entry;
              const dragging = dragIds.includes(node.id);
              const expanded = !collapsed.has(node.id);
              const chosen = rowSelected(entry.node.id);
              const editing = editingId === node.id;
              return (
                <ExplorerRow
                  key={node.id}
                  entry={entry}
                  browseMode={browseMode}
                  multiSelect={browseMode === 'directory' && multiSelect}
                  chosen={chosen}
                  editing={editing}
                  dragging={dragging}
                  expanded={expanded}
                  showBadge={dragging && dragRoots.includes(node.id)}
                  dragBadge={dragBadge}
                  dropZone={dragOver?.targetId === node.id ? dragOver.zone : null}
                  guides={guides.get(node.id)}
                  dragTransform={dragTransform}
                  hasChildren={hasChildren}
                  onSelect={(rowEntry, event) => {
                    selectEntry(rowEntry, event);
                    refresh();
                  }}
                  startRename={startRename}
                  commitRename={commitRename}
                  cancelRename={cancelRename}
                  onMenu={(entry, event) => {
                    openMenu(entry, event);
                    refresh();
                  }}
                  onToggle={(id) => {
                    toggle(id);
                    refresh();
                  }}
                  newFolderIn={newFolderIn}
                  run={run}
                  onCreateNoteInFolder={(id) => {
                    if (collapsed.has(id)) toggle(id);
                    oncreate(id);
                    refresh();
                  }}
                  onselectnote={onselectnote}
                  enterDirectory={enterDirectory}
                  onDragStart={(rowEntry, event) => {
                    onDragStart(rowEntry, event);
                    refresh();
                  }}
                  onDragEnd={() => {
                    onDragEnd();
                    refresh();
                  }}
                  presence={presenceRows.get(node.id) ?? null}
                />
              );
            })}
          </ul>
          <ExplorerRootDrop
            active={dragOver?.zone === 'root'}
            hidden={
              !isDragging ||
              browseMode === 'directory' ||
              dragRoots.some(
                (id) => store.tree.find((row) => row.node.id === id)?.node.node_type === 'note',
              )
            }
            dropRef={(el) => {
              rootDropEl = el;
            }}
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
          />
          {marquee && (
            <div
              className="marquee-box"
              aria-hidden="true"
              style={{
                left: marquee.left,
                top: marquee.top,
                width: marquee.width,
                height: marquee.height,
              }}
            />
          )}
          {(selectionCount(selection) >= 2 ||
            (browseMode === 'directory' && multiSelect && selectionCount(selection) >= 0)) && (
            <div className="batch-bar" role="toolbar" aria-label="批量操作">
              <span className="batch-count">已选 {selectionCount(selection)} 项</span>
              {browseMode === 'directory' && multiSelect && (
                <>
                  <button onClick={() => { selection = selectAllSelection(visibleIds); refresh(); }}>全选</button>
                  <button onClick={exitMultiSelect}>退出多选</button>
                </>
              )}
              <button
                disabled={selectionCount(selection) === 0}
                onClick={() => run(moveIds(selectedVisible))}
              >
                移动
              </button>
              <button
                disabled={selectionCount(selection) === 0}
                onClick={() => run(tagIds(selectedVisible))}
              >
                加标签
              </button>
              <button
                className="danger"
                disabled={selectionCount(selection) === 0}
                onClick={(event) => {
                  const box = event.currentTarget.getBoundingClientRect();
                  run(
                    deleteIds(selectedVisible, {
                      x: event.clientX || box.left + box.width / 2,
                      y: event.clientY || box.bottom,
                    }),
                  );
                }}
              >
                删除
              </button>
            </div>
          )}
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
      stopMarquee?.();
      stopMarquee = null;
      for (const animation of presenceAnimations.values()) animation.cancel?.();
      presenceAnimations.clear();
      pendingPresenceOrigins = null;
      drag.dispose();
    },
  };
}
function ExplorerTree(props: Props) {
  useStore(props.store);
  const prompt = usePrompt();
  const [, refresh] = useReducer((n) => n + 1, 0);
  const [tree] = useState(() => createTree(refresh));
  useLayoutEffect(tree.animateRows);
  useLayoutEffect(() => tree.dispose, [tree]);
  return tree.render(props, prompt);
}

// Memoized so unrelated shell publishes (typing saves, presence roster,
// AI panel toggles...) do not re-render a large explorer tree. Callers must
// pass stable callbacks and a `presence` array that only changes when the
// roster really changes.
export default memo(ExplorerTree);
