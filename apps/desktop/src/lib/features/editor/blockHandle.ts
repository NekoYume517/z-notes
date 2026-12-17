/**
 * Block selection decoration + gutter handle controller.
 *
 * The controller tracks the pointer over the editing surface, exposes the
 * top-level block under it (for the React-rendered gutter handle), and turns
 * pointer drags on the handle into a `moveBlockTo` transaction with a drop
 * indicator line. It never mutates the document directly except through the
 * transaction helper, so undo works like any other edit.
 */
import {
  Plugin,
  PluginKey,
  type EditorState,
  type Transaction,
} from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';

import { moveBlockTo, topBlockAt, type TopBlock } from './blockOps';

export const BLOCK_SELECTION_KEY = new PluginKey<{ selectedPos: number | null }>(
  'znotes-block-selection',
);

type BlockSelectionMeta = { kind: 'set'; pos: number } | { kind: 'clear' };

/** Select a top-level block visually (meta only, no document change). */
export function setSelectedBlock(tr: Transaction, pos: number): Transaction {
  return tr.setMeta(BLOCK_SELECTION_KEY, { kind: 'set', pos } satisfies BlockSelectionMeta);
}

/** Clear the visual block selection (meta only). */
export function clearSelectedBlock(tr: Transaction): Transaction {
  return tr.setMeta(BLOCK_SELECTION_KEY, { kind: 'clear' } satisfies BlockSelectionMeta);
}

/** Currently selected top-level block position, if any. */
export function selectedBlockPos(state: EditorState): number | null {
  return BLOCK_SELECTION_KEY.getState(state)?.selectedPos ?? null;
}

export const blockSelectionPlugin = new Plugin<{ selectedPos: number | null }>({
  key: BLOCK_SELECTION_KEY,
  state: {
    init: () => ({ selectedPos: null }),
    apply(tr, prev, _oldState, newState) {
      const meta = tr.getMeta(BLOCK_SELECTION_KEY) as BlockSelectionMeta | undefined;
      if (meta) {
        return { selectedPos: meta.kind === 'set' ? meta.pos : null };
      }
      if (prev.selectedPos === null) return prev;
      if (tr.docChanged) {
        const mapped = tr.mapping.mapResult(prev.selectedPos, 1);
        if (mapped.deleted) return { selectedPos: null };
        const node = newState.doc.nodeAt(mapped.pos);
        if (!node) return { selectedPos: null };
        return { selectedPos: mapped.pos };
      }
      if (tr.selectionSet) {
        const node = newState.doc.nodeAt(prev.selectedPos);
        if (!node) return { selectedPos: null };
        const from = newState.selection.from;
        const to = newState.selection.to;
        if (from < prev.selectedPos || to > prev.selectedPos + node.nodeSize) {
          // The user clicked / moved the caret outside the selected block.
          if (!newState.selection.empty || from < prev.selectedPos + 1 || from > prev.selectedPos + node.nodeSize - 1) {
            return { selectedPos: null };
          }
        }
      }
      return prev;
    },
  },
  props: {
    decorations(state) {
      const selectedPos = BLOCK_SELECTION_KEY.getState(state)?.selectedPos ?? null;
      if (selectedPos === null) return null;
      const node = state.doc.nodeAt(selectedPos);
      if (!node) return null;
      return DecorationSet.create(state.doc, [
        Decoration.node(selectedPos, selectedPos + node.nodeSize, {
          class: 'znote-block-selected',
        }),
      ]);
    },
  },
});

export interface BlockHandleSnapshot {
  visible: boolean;
  /** Viewport rectangle of the block the handle belongs to. */
  left: number;
  top: number;
  width: number;
  height: number;
  blockPos: number;
  /** Block height (for aligning the handle near the first line). */
  dragging: boolean;
  /** Drop indicator line while dragging. */
  dropTop: number | null;
  dropLeft: number;
  dropWidth: number;
}

const EMPTY_SNAPSHOT: BlockHandleSnapshot = {
  visible: false,
  left: 0,
  top: 0,
  width: 0,
  height: 0,
  blockPos: 0,
  dragging: false,
  dropTop: null,
  dropLeft: 0,
  dropWidth: 0,
};

export interface BlockHandleOptions {
  onChange: (snapshot: BlockHandleSnapshot) => void;
  onOpenMenu: (blockPos: number, anchor: DOMRect) => void;
  /** Readonly share: handle is disabled and hidden. */
  isDisabled?: () => boolean;
}

export interface BlockHandleController {
  snapshot(): BlockHandleSnapshot;
  handlePointerDown(event: PointerEvent, button: HTMLElement): void;
  pointerEnterHandle(): void;
  pointerLeaveHandle(): void;
  setMenuOpen(open: boolean): void;
  /** Recompute geometry after a scroll/resize while the pointer is inside. */
  reposition(): void;
  destroy(): void;
}

function blockRect(view: EditorView, pos: number): DOMRect | null {
  try {
    const dom = view.nodeDOM(pos);
    if (dom instanceof HTMLElement) {
      const rect = dom.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) return rect;
    }
  } catch {
    // Mapping can fail mid-update; treat as no layout.
  }
  return null;
}

export function createBlockHandleController(
  view: EditorView,
  options: BlockHandleOptions,
): BlockHandleController {
  let snapshot: BlockHandleSnapshot = EMPTY_SNAPSHOT;
  let hovering: TopBlock | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let overHandle = false;
  let menuOpen = false;
  let lastPointer: { x: number; y: number } | null = null;
  let destroyFlag = false;

  let drag: {
    block: TopBlock;
    pointerId: number;
    startX: number;
    startY: number;
    dragging: boolean;
    anchor: DOMRect;
  } | null = null;
  let dropTarget: { block: TopBlock; before: boolean } | null = null;

  function emit(next: BlockHandleSnapshot): void {
    if (
      snapshot.visible === next.visible &&
      snapshot.left === next.left &&
      snapshot.top === next.top &&
      snapshot.width === next.width &&
      snapshot.height === next.height &&
      snapshot.blockPos === next.blockPos &&
      snapshot.dragging === next.dragging &&
      snapshot.dropTop === next.dropTop &&
      snapshot.dropLeft === next.dropLeft &&
      snapshot.dropWidth === next.dropWidth
    ) {
      return;
    }
    snapshot = next;
    if (!destroyFlag) options.onChange(snapshot);
  }

  function clearHideTimer(): void {
    if (hideTimer !== undefined) {
      clearTimeout(hideTimer);
      hideTimer = undefined;
    }
  }

  function scheduleHide(): void {
    if (menuOpen || drag?.dragging || overHandle) return;
    if (hideTimer !== undefined) return;
    hideTimer = setTimeout(() => {
      hideTimer = undefined;
      if (menuOpen || drag?.dragging || overHandle) return;
      hovering = null;
      emit(EMPTY_SNAPSHOT);
    }, 140);
  }

  function updateHoverAt(x: number, y: number): void {
    if (options.isDisabled?.()) {
      hovering = null;
      emit(EMPTY_SNAPSHOT);
      return;
    }
    if (drag?.dragging) return;
    let coords: { pos: number } | null = null;
    try {
      coords = view.posAtCoords({ left: x, top: y });
    } catch {
      coords = null;
    }
    if (!coords) {
      scheduleHide();
      return;
    }
    const block = topBlockAt(view.state.doc, coords.pos);
    if (!block) {
      scheduleHide();
      return;
    }
    const rect = blockRect(view, block.pos);
    if (!rect) {
      scheduleHide();
      return;
    }
    clearHideTimer();
    hovering = block;
    emit({
      ...EMPTY_SNAPSHOT,
      visible: true,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      blockPos: block.pos,
    });
  }

  function onSurfacePointerMove(event: PointerEvent): void {
    if (drag) return;
    lastPointer = { x: event.clientX, y: event.clientY };
    updateHoverAt(event.clientX, event.clientY);
  }

  function onSurfacePointerLeave(): void {
    if (drag?.dragging) return;
    lastPointer = null;
    scheduleHide();
  }

  function reposition(): void {
    if (drag?.dragging) {
      // Drop target geometry also changes with scrolling; recompute via the
      // last pointer position.
      if (lastPointer) updateDropTarget(lastPointer.x, lastPointer.y);
      return;
    }
    if (hovering && !menuOpen) {
      const rect = blockRect(view, hovering.pos);
      if (rect) {
        emit({
          ...EMPTY_SNAPSHOT,
          visible: true,
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          blockPos: hovering.pos,
        });
      } else {
        hovering = null;
        emit(EMPTY_SNAPSHOT);
      }
    } else if (lastPointer && hovering === null) {
      updateHoverAt(lastPointer.x, lastPointer.y);
    }
  }

  function updateDropTarget(x: number, y: number): void {
    if (!drag) return;
    let coords: { pos: number } | null = null;
    try {
      coords = view.posAtCoords({ left: x, top: y });
    } catch {
      coords = null;
    }
    if (!coords) {
      dropTarget = null;
      emit({
        ...snapshot,
        dragging: true,
        dropTop: null,
      });
      return;
    }
    const target = topBlockAt(view.state.doc, coords.pos);
    if (!target || target.pos === drag.block.pos) {
      dropTarget = null;
      emit({ ...snapshot, dragging: true, dropTop: null });
      return;
    }
    const rect = blockRect(view, target.pos);
    if (!rect) {
      dropTarget = null;
      emit({ ...snapshot, dragging: true, dropTop: null });
      return;
    }
    const before = y < rect.top + rect.height / 2;
    dropTarget = { block: target, before };
    emit({
      ...EMPTY_SNAPSHOT,
      visible: false,
      dragging: true,
      blockPos: drag.block.pos,
      dropTop: before ? rect.top : rect.bottom,
      dropLeft: rect.left,
      dropWidth: rect.width,
    });
  }

  function finishDrag(commit: boolean): void {
    const active = drag;
    if (!active) return;
    drag = null;
    window.removeEventListener('pointermove', onWindowPointerMove, true);
    window.removeEventListener('pointerup', onWindowPointerUp, true);
    window.removeEventListener('pointercancel', onWindowPointerCancel, true);
    try {
      const button = document.querySelector<HTMLElement>('.znote-block-handle');
      if (button?.hasPointerCapture?.(active.pointerId)) {
        button.releasePointerCapture(active.pointerId);
      }
    } catch {
      // Capture may already be released.
    }
    if (!active.dragging) {
      // Simple click on the handle: select the block and open the menu.
      const tr = view.state.tr;
      setSelectedBlock(tr, active.block.pos);
      view.dispatch(tr);
      options.onOpenMenu(active.block.pos, active.anchor);
      return;
    }
    const target = dropTarget;
    dropTarget = null;
    if (commit && target) {
      const tr = moveBlockTo(view.state, active.block.pos, target.block.pos, target.before);
      if (tr) view.dispatch(tr.scrollIntoView());
    }
    emit(EMPTY_SNAPSHOT);
  }

  function onWindowPointerMove(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointerId) return;
    lastPointer = { x: event.clientX, y: event.clientY };
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.dragging && Math.hypot(dx, dy) < 4) return;
    if (!drag.dragging) {
      drag.dragging = true;
      clearHideTimer();
    }
    updateDropTarget(event.clientX, event.clientY);
  }

  function onWindowPointerUp(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointerId) return;
    finishDrag(true);
  }

  function onWindowPointerCancel(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointerId) return;
    finishDrag(false);
  }

  function handlePointerDown(event: PointerEvent, button: HTMLElement): void {
    if (event.button !== 0) return;
    if (options.isDisabled?.()) return;
    if (!hovering) return;
    event.preventDefault();
    event.stopPropagation();
    hideMouseLeaveTimer();
    const anchor = button.getBoundingClientRect();
    drag = {
      block: hovering,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
      anchor,
    };
    dropTarget = null;
    try {
      button.setPointerCapture(event.pointerId);
    } catch {
      // Best-effort pointer capture.
    }
    window.addEventListener('pointermove', onWindowPointerMove, true);
    window.addEventListener('pointerup', onWindowPointerUp, true);
    window.addEventListener('pointercancel', onWindowPointerCancel, true);
  }

  function hideMouseLeaveTimer(): void {
    clearHideTimer();
  }

  function pointerEnterHandle(): void {
    overHandle = true;
    clearHideTimer();
  }

  function pointerLeaveHandle(): void {
    overHandle = false;
    if (!drag) scheduleHide();
  }

  function setMenuOpen(open: boolean): void {
    menuOpen = open;
    if (open) clearHideTimer();
    else if (!overHandle) scheduleHide();
  }

  function onScroll(): void {
    if (drag) {
      if (lastPointer) updateDropTarget(lastPointer.x, lastPointer.y);
      return;
    }
    if (menuOpen) return;
    if (hovering) {
      const rect = blockRect(view, hovering.pos);
      if (rect) {
        emit({
          ...EMPTY_SNAPSHOT,
          visible: true,
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          blockPos: hovering.pos,
        });
      }
    }
  }

  function onResize(): void {
    reposition();
  }

  view.dom.addEventListener('pointermove', onSurfacePointerMove);
  view.dom.addEventListener('pointerleave', onSurfacePointerLeave);
  const scrollHost = (view.dom.closest('.editor-scroll') as HTMLElement | null) ?? window;
  scrollHost.addEventListener('scroll', onScroll, { passive: true } as AddEventListenerOptions);
  window.addEventListener('resize', onResize);

  return {
    snapshot: () => snapshot,
    handlePointerDown,
    pointerEnterHandle,
    pointerLeaveHandle,
    setMenuOpen,
    reposition,
    destroy() {
      destroyFlag = true;
      clearHideTimer();
      drag = null;
      dropTarget = null;
      view.dom.removeEventListener('pointermove', onSurfacePointerMove);
      view.dom.removeEventListener('pointerleave', onSurfacePointerLeave);
      scrollHost.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onWindowPointerMove, true);
      window.removeEventListener('pointerup', onWindowPointerUp, true);
      window.removeEventListener('pointercancel', onWindowPointerCancel, true);
    },
  };
}
