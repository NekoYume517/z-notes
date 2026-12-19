import { reportOperationError, reportStoreError } from './explorerActions';
import type { DragEvent } from 'react';
import type { TreeEntryDto } from '../../ipc/bindings';
import type { NotesStore } from '../../stores/notes';
import { dropNestedIds } from './batch';
import { planBatchDrop, planRootDrop, type DropZone } from './dnd';
import { selectedInOrder, type SelectionState } from './selection';
import { explorerApi } from './treeApi';
import { subtreeDragIds } from './treeLogic';

export interface ExplorerDragHost {
  refresh: () => void;
  getTreeEl: () => HTMLUListElement | null;
  getRootDropEl: () => HTMLDivElement | null;
  getCollapsed: () => Set<number>;
  toggle: (id: number) => void;
  hasChildren: (id: number) => boolean;
  getVisible: () => TreeEntryDto[];
  getVisibleIds: () => number[];
  getBrowseMode: () => 'tree' | 'directory';
  getSelection: () => SelectionState;
  /** Whether the file-manager checkbox multi-select mode is on. */
  getMultiSelect?: () => boolean;
  clearSelection: () => void;
  getStore: () => NotesStore;
  getOnMutate: () => (() => void) | undefined;
}

export interface ExplorerDragController {
  isDragging: () => boolean;
  getDraggingIds: () => number[];
  getDragRoots: () => number[];
  getDragOver: () => { targetId: number | null; zone: DropZone | 'root' } | null;
  getDragBadge: () => number;
  dragTransform: (id: number) => string;
  onDragStart: (entry: TreeEntryDto, event: DragEvent) => void;
  onDragEnd: () => void;
  onTreeDragOver: (event: DragEvent) => void;
  onTreeDragLeave: (event: DragEvent) => void;
  onTreeDrop: (event: DragEvent) => void;
  onRootDragOver: (event: DragEvent) => void;
  onRootDragLeave: (event: DragEvent) => void;
  onRootDrop: (event: DragEvent) => void;
  clearDropTarget: () => void;
  /** Drop completed elsewhere (e.g. on a breadcrumb): forget the drag state. */
  resetDrag: () => void;
  dispose: () => void;
}

/** Drag state machine + drop planning for the explorer tree. */
export function createExplorerDrag(host: ExplorerDragHost): ExplorerDragController {
  const {
    refresh,
    getTreeEl,
    getRootDropEl,
    getCollapsed,
    toggle,
    hasChildren,
    getVisible,
    getVisibleIds,
    getBrowseMode,
    getSelection,
    getMultiSelect,
    clearSelection,
    getStore,
    getOnMutate,
  } = host;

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
    const treeEl = getTreeEl();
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
    const treeEl = getTreeEl();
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
    const tree = getTreeEl();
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
      const collapsed = getCollapsed();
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
    const treeEl = getTreeEl();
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
    const treeEl = getTreeEl();
    if (!treeEl) {
      return null;
    }
    const treeRect = treeEl.getBoundingClientRect();
    const pointerY = clientY - treeRect.top + treeEl.scrollTop;
    let closest: { entry: TreeEntryDto; zone: DropZone; distance: number } | null = null;
    const visible = getVisible();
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
      const collapsed = getCollapsed();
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
    const treeEl = getTreeEl();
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

  function onDragStart(entry: TreeEntryDto, event: DragEvent): void {
    cancelExpand();
    dragGeometry = measureDragRows();
    const row = event.currentTarget as HTMLElement;
    const rect = row.getBoundingClientRect();
    dragGrab = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    dragStart = { x: rect.left, y: rect.top };
    const treeEl = getTreeEl();
    dragScrollStart = treeEl?.scrollTop ?? 0;
    stopAutoScroll();
    dragTargetPoint = { x: 0, y: 0 };
    dragPoint = { x: 0, y: 0 };
    const store = getStore();
    const selection = getSelection();
    const visibleIds = getVisibleIds();
    const multiSelect = getMultiSelect?.() === true;
    // In multi-select mode the selection is always the drag source (starting
    // on an unselected row drags what is already selected); otherwise a
    // dragged selected row carries the whole selection, like before.
    dragRoots = dropNestedIds(
      store.tree,
      multiSelect
        ? selectedInOrder(visibleIds, selection)
        : selection.selected.has(entry.node.id)
          ? selectedInOrder(visibleIds, selection)
          : [entry.node.id],
    );
    // Expand the preview to every visible descendant so the whole subtree
    // follows the pointer; the move itself still applies to the roots only.
    const visible = getVisible();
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
    const browseMode = getBrowseMode();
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
    const collapsed = getCollapsed();
    if (zone === 'into' && collapsed.has(entry.node.id) && hasChildren(entry.node.id)) {
      scheduleExpand(entry.node.id);
    } else {
      cancelExpand();
    }
  }

  function onTreeDragLeave(event: DragEvent): void {
    const treeEl = getTreeEl();
    const rootDropEl = getRootDropEl();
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
      void applyRootDrop(ids).catch(reportOperationError).finally(refresh);
      return;
    }
    void applyDrop(ids, hint.targetId, hint.zone as DropZone).catch(reportOperationError).finally(refresh);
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
    const rootDropEl = getRootDropEl();
    const treeEl = getTreeEl();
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
      void applyRootDrop(ids).catch(reportOperationError).finally(refresh);
    }
  }

  /**
   * Apply a drop on the root tail: move nested rows to the top level first,
   * then renumber the root siblings so the dragged rows end up last.
   */
  async function applyRootDrop(ids: number[]): Promise<void> {
    const store = getStore();
    const onmutate = getOnMutate();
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
          reportStoreError(store);
          return;
        }
      }
    }
    for (const update of plan.sorts) {
      await explorerApi.reorderNode(dbPath, update.id, update.sort);
    }
    await store.refreshTree();
    reportStoreError(store);
    store.revision += 1;
    clearSelection();
    onmutate?.();
  }

  /** Apply a tree drop: move rows first when the parent changes, then renumber. */
  async function applyDrop(ids: number[], targetId: number, zone: DropZone): Promise<void> {
    const store = getStore();
    const onmutate = getOnMutate();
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
          reportStoreError(store);
          return;
        }
      }
    }
    for (const update of plan.sorts) {
      await explorerApi.reorderNode(dbPath, update.id, update.sort);
    }
    await store.refreshTree();
    reportStoreError(store);
    store.revision += 1;
    clearSelection();
    onmutate?.();
  }

  return {
    isDragging: () => dragIds.length > 0,
    getDraggingIds: () => dragIds,
    getDragRoots: () => dragRoots,
    getDragOver: () => dragOver,
    getDragBadge: () => dragBadge,
    dragTransform,
    onDragStart,
    onDragEnd,
    onTreeDragOver,
    onTreeDragLeave,
    onTreeDrop,
    onRootDragOver,
    onRootDragLeave,
    onRootDrop,
    clearDropTarget: () => {
      dragOver = null;
    },
    resetDrag: () => {
      cancelExpand();
      stopAutoScroll();
      cancelDragMotion();
      dragIds = [];
      dragRoots = [];
      dragOver = null;
      dragBadge = 0;
      dragGeometry = new Map();
      dragRelease = new Map();
    },
    dispose: () => {
      cancelExpand();
      cancelDragMotion();
    },
  };
}
