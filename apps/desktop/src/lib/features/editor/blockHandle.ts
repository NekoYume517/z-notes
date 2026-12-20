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
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Selection,
  type Transaction,
} from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';

import { moveBlockTo, topBlockAt, type TopBlock } from './blockOps';
import { isTrailingPlaceholder } from './trailingParagraph';

/** Rendered height of the 22×24 gutter handle (keep in sync with Editor.css). */
export const BLOCK_HANDLE_HEIGHT = 24;

/**
 * Viewport `top` for the gutter handle: vertically centred on the block so
 * multi-line paragraphs/lists/quotes/code blocks get the handle at their
 * middle (single-line blocks land within ~1.5px of the old first-line spot).
 */
export function blockHandleTop(rect: { top: number; height: number }): number {
  return rect.top + Math.max(0, (rect.height - BLOCK_HANDLE_HEIGHT) / 2);
}

/** Horizontal tolerance left of the handle lane (42px handle offset + 12px). */
const GUTTER_HANDLE_ZONE_LEFT = 54;
/** Extend the gutter zone to the reading edge so the reading-width grip is included. */
const GUTTER_HANDLE_ZONE_RIGHT = 2;
/** Vertical slop around block rects so the 12px inter-block gap keeps a handle. */
const GUTTER_HANDLE_Y_SLOP = 12;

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

/** True when `selection` covers the whole top-level block at `pos`. */
function selectionCoversBlock(selection: Selection, doc: EditorState['doc'], pos: number): boolean {
  const node = doc.nodeAt(pos);
  if (!node) return false;
  if (selection instanceof NodeSelection) return selection.from === pos;
  if (!node.isTextblock) return false;
  return selection.from === pos + 1 && selection.to === pos + node.nodeSize - 1;
}

/**
 * Select the whole content of a top-level block: a text selection over every
 * inline node for text blocks, or a node selection for atom/container blocks.
 * Also arms the visual block highlight so the selected block is obvious.
 */
export function blockSelectionTransaction(state: EditorState, pos: number): Transaction | null {
  const block = topBlockAt(state.doc, pos);
  if (!block) return null;
  const tr = state.tr;
  setSelectedBlock(tr, pos);
  const selection: Selection = block.node.isTextblock
    ? TextSelection.create(state.doc, pos + 1, pos + block.node.nodeSize - 1)
    : NodeSelection.create(state.doc, pos);
  tr.setSelection(selection);
  return tr;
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
        if (
          tr.selectionSet &&
          !selectionCoversBlock(newState.selection, newState.doc, mapped.pos)
        ) {
          return { selectedPos: null };
        }
        return { selectedPos: mapped.pos };
      }
      if (tr.selectionSet) {
        if (!selectionCoversBlock(newState.selection, newState.doc, prev.selectedPos)) {
          return { selectedPos: null };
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

export interface BlockDragState {
  pos: number | null;
  dx: number;
  dy: number;
}

const EMPTY_BLOCK_DRAG: BlockDragState = { pos: null, dx: 0, dy: 0 };

export const BLOCK_DRAG_KEY = new PluginKey<BlockDragState>('znotes-block-drag');

type BlockDragMeta =
  | { kind: 'set'; pos: number; dx: number; dy: number }
  | { kind: 'clear' };

/** Move the lifted drag decoration to a new block offset (meta only). */
export function setBlockDrag(
  tr: Transaction,
  pos: number,
  dx: number,
  dy: number,
): Transaction {
  return tr.setMeta(BLOCK_DRAG_KEY, { kind: 'set', pos, dx, dy } satisfies BlockDragMeta);
}

/** Drop the lifted drag decoration (meta only). */
export function clearBlockDrag(tr: Transaction): Transaction {
  return tr.setMeta(BLOCK_DRAG_KEY, { kind: 'clear' } satisfies BlockDragMeta);
}

/** Live drag state, if a block is lifted. */
export function blockDragState(state: EditorState): BlockDragState | null {
  const value = BLOCK_DRAG_KEY.getState(state);
  return value && value.pos !== null ? value : null;
}

/**
 * Dragged blocks are lifted with a node decoration (class + transform) instead
 * of imperative DOM writes: ProseMirror's DOM observer would otherwise treat
 * the class/style mutation as a foreign DOM change and redraw the node away.
 */
export const blockDragPlugin = new Plugin<BlockDragState>({
  key: BLOCK_DRAG_KEY,
  state: {
    init: () => EMPTY_BLOCK_DRAG,
    apply(tr, prev, _oldState, newState) {
      const meta = tr.getMeta(BLOCK_DRAG_KEY) as BlockDragMeta | undefined;
      if (meta) {
        if (meta.kind === 'clear') return EMPTY_BLOCK_DRAG;
        return { pos: meta.pos, dx: meta.dx, dy: meta.dy };
      }
      if (prev.pos === null) return prev;
      if (tr.docChanged) {
        const mapped = tr.mapping.mapResult(prev.pos, 1);
        if (mapped.deleted || !newState.doc.nodeAt(mapped.pos)) return EMPTY_BLOCK_DRAG;
        return { ...prev, pos: mapped.pos };
      }
      return prev;
    },
  },
  props: {
    decorations(state) {
      const drag = BLOCK_DRAG_KEY.getState(state);
      if (!drag || drag.pos === null) return null;
      const node = state.doc.nodeAt(drag.pos);
      if (!node) return null;
      return DecorationSet.create(state.doc, [
        Decoration.node(drag.pos, drag.pos + node.nodeSize, {
          class: 'znote-block-dragging',
          style: `transform: translate(${drag.dx}px, ${drag.dy}px)`,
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

/** One drop candidate: a top-level block plus its current viewport rectangle. */
export interface DropCandidate {
  block: TopBlock;
  top: number;
  bottom: number;
  left: number;
  width: number;
}

/** The chosen drop boundary, including the coordinates of its indicator line. */
export interface DropResolution {
  block: TopBlock;
  before: boolean;
  lineTop: number;
  lineLeft: number;
  lineWidth: number;
}

/**
 * Resolve where a dragged block should land from the pointer's vertical
 * position against the remaining blocks' rectangles.
 *
 * It deliberately ignores the pointer's x coordinate (and never calls
 * `posAtCoords`): users grab the handle in the left gutter, outside the
 * editable surface, where ProseMirror cannot map coordinates back to a block.
 * The first candidate whose vertical midpoint is below the pointer receives a
 * "before" drop; past every midpoint the last block receives an "after" drop.
 */
export function resolveDropTarget(
  candidates: readonly DropCandidate[],
  pointerY: number,
): DropResolution | null {
  if (candidates.length === 0) return null;
  let chosen = candidates[candidates.length - 1];
  let before = false;
  for (const candidate of candidates) {
    const mid = candidate.top + (candidate.bottom - candidate.top) / 2;
    if (pointerY < mid) {
      chosen = candidate;
      before = true;
      break;
    }
  }
  return {
    block: chosen.block,
    before,
    lineTop: before ? chosen.top : chosen.bottom,
    lineLeft: chosen.left,
    lineWidth: chosen.width,
  };
}

/** True when dropping at this boundary would leave the block where it is. */
function isNoopDrop(source: TopBlock, resolved: DropResolution): boolean {
  return resolved.before
    ? resolved.block.index === source.index + 1
    : resolved.block.index === source.index - 1;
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
    candidates?: DropCandidate[];
    candidatesScrollTop?: number;
  } | null = null;
  let dropTarget: { block: TopBlock; before: boolean } | null = null;

  /** Lift/update the dragged block through a decoration so it follows the pointer. */
  function moveLift(pos: number, dx: number, dy: number): void {
    view.dispatch(setBlockDrag(view.state.tr, pos, dx, dy));
  }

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

  /** Emit / refresh the visible handle snapshot for a hovered block. */
  function showHover(block: TopBlock, rect: DOMRect): void {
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

  /** All top-level blocks with their current viewport rects (document order). */
  function topLevelEntries(): Array<{ block: TopBlock; rect: DOMRect }> {
    const doc = view.state.doc;
    const out: Array<{ block: TopBlock; rect: DOMRect }> = [];
    let offset = 0;
    for (let index = 0; index < doc.childCount; index += 1) {
      const node = doc.child(index);
      const block: TopBlock = {
        pos: offset,
        end: offset + node.nodeSize,
        index,
        node,
      };
      offset += node.nodeSize;
      const rect = blockRect(view, block.pos);
      if (rect) out.push({ block, rect });
    }
    return out;
  }

  /** Resolve a top-level block from the pointer y alone (gutter hover / drop). */
  function entryAtY(
    entries: ReadonlyArray<{ block: TopBlock; rect: DOMRect }>,
    y: number,
    slop: number,
  ): { block: TopBlock; rect: DOMRect } | null {
    let chosen: { block: TopBlock; rect: DOMRect } | null = null;
    let best = Number.POSITIVE_INFINITY;
    for (const entry of entries) {
      const rect = entry.rect;
      if (y >= rect.top && y <= rect.bottom) return entry;
      const distance = y < rect.top ? rect.top - y : y - rect.bottom;
      if (distance < best) {
        best = distance;
        chosen = entry;
      }
    }
    return chosen && best <= slop ? chosen : null;
  }

  function updateHoverAt(x: number, y: number): boolean {
    if (options.isDisabled?.()) {
      hovering = null;
      emit(EMPTY_SNAPSHOT);
      return true;
    }
    if (drag?.dragging) return true;
    let coords: { pos: number } | null = null;
    try {
      coords = view.posAtCoords({ left: x, top: y });
    } catch {
      coords = null;
    }
    if (!coords) return false;
    const block = topBlockAt(view.state.doc, coords.pos);
    if (!block) return false;
    const rect = blockRect(view, block.pos);
    if (!rect) return false;
    showHover(block, rect);
    return true;
  }

  /**
   * Hover in the left gutter / handle lane: the pointer is beside the block
   * rather than over its text, so resolve the block from its viewport rect
   * (x in the handle lane around `BLOCK_HANDLE_LEFT_OFFSET`, y inside or near
   * the block's vertical range). Multi-line blocks respond over their whole
   * height so the centred handle is reachable from either side.
   */
  function updateGutterHover(x: number, y: number): boolean {
    if (options.isDisabled?.()) return false;
    if (drag?.dragging) return true;
    // Resolve the block at pointer y through ProseMirror's coordinate lookup
    // instead of measuring every top-level block on each pointermove (1000+
    // paragraph notes made the old full scan O(n) per event). Fall back to the
    // full scan only when layout/coordinate lookup is unavailable (tests or
    // detached views).
    let resolved: { block: TopBlock; rect: DOMRect } | null = null;
    const surfaceRect =
      typeof view.dom.getBoundingClientRect === 'function'
        ? view.dom.getBoundingClientRect()
        : null;
    if (surfaceRect && surfaceRect.height > 0) {
      let coords: { pos: number } | null = null;
      try {
        coords = view.posAtCoords({
          left: surfaceRect.left + Math.min(16, Math.max(4, surfaceRect.width * 0.25)),
          top: y,
        });
      } catch {
        coords = null;
      }
      if (coords) {
        const block = topBlockAt(view.state.doc, coords.pos);
        const rect = block ? blockRect(view, block.pos) : null;
        if (block && rect) {
          const inBand =
            x >= rect.left - GUTTER_HANDLE_ZONE_LEFT && x <= rect.left + GUTTER_HANDLE_ZONE_RIGHT;
          const dy = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
          if (inBand && dy <= GUTTER_HANDLE_Y_SLOP) resolved = { block, rect };
        }
      }
    }
    if (!resolved) {
      const entries = topLevelEntries();
      const band = entries.filter(
        ({ rect }) =>
          x >= rect.left - GUTTER_HANDLE_ZONE_LEFT && x <= rect.left + GUTTER_HANDLE_ZONE_RIGHT,
      );
      resolved = entryAtY(band, y, GUTTER_HANDLE_Y_SLOP);
    }
    if (!resolved) return false;
    showHover(resolved.block, resolved.rect);
    return true;
  }

  /** Controls above / floating over the editor must not pop a block handle. */
  const NON_BLOCK_HOVER_SELECTOR = [
    '.editor-header',
    '.editor-title-row',
    '.editor-meta-row',
    '.save-banner',
    '.znote-large-doc',
    '.collab-reconnect',
    '.znote-find-bar',
    '.znote-context-menu',
    '.znote-block-menu',
    '.znote-align-popover',
    '.znote-toolbar-wrap',
    '.znote-link-menu',
    '.znote-tag-menu',
    '.znote-slash-menu',
    '.znote-floating',
    '.comment-marker',
  ].join(', ');

  function onHostPointerMove(event: PointerEvent): void {
    if (drag) return;
    lastPointer = { x: event.clientX, y: event.clientY };
    if (options.isDisabled?.()) {
      updateHoverAt(event.clientX, event.clientY);
      return;
    }
    if (menuOpen) return;
    const target = event.target instanceof Node ? event.target : null;
    const inSurface = target !== null && (target === view.dom || view.dom.contains(target));
    if (inSurface) {
      if (!updateHoverAt(event.clientX, event.clientY)) scheduleHide();
      return;
    }
    if (
      target instanceof Element &&
      target.closest(NON_BLOCK_HOVER_SELECTOR) !== null
    ) {
      scheduleHide();
      return;
    }
    if (updateGutterHover(event.clientX, event.clientY)) return;
    scheduleHide();
  }

  function onHostPointerLeave(): void {
    if (drag?.dragging) return;
    lastPointer = null;
    scheduleHide();
  }

  function reposition(): void {
    if (drag?.dragging) {
      // Drop target geometry also changes with scrolling; recompute via the
      // last pointer position.
      if (lastPointer) updateDropTarget(lastPointer.y);
      return;
    }
    if (hovering && !menuOpen) {
      const rect = blockRect(view, hovering.pos);
      if (rect) {
        showHover(hovering, rect);
      } else {
        hovering = null;
        emit(EMPTY_SNAPSHOT);
      }
    } else if (lastPointer && hovering === null) {
      if (
        !updateHoverAt(lastPointer.x, lastPointer.y) &&
        !updateGutterHover(lastPointer.x, lastPointer.y)
      ) {
        scheduleHide();
      }
    }
  }

  /** Collect every top-level block except the dragged one and the trailing
   *  placeholder blank line (dropping at the bottom must land before that
   *  invariant blank, after the last real content block). */
  function dropCandidates(excludePos: number): DropCandidate[] {
    const candidates: DropCandidate[] = [];
    for (const { block, rect } of topLevelEntries()) {
      if (block.pos === excludePos) continue;
      if (isTrailingPlaceholder(block.node)) continue;
      candidates.push({
        block,
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        width: rect.width,
      });
    }
    return candidates;
  }

  function currentScrollTop(): number {
    const scroller = view.dom.closest<HTMLElement>('.editor-scroll');
    if (scroller) return scroller.scrollTop || 0;
    return typeof window.scrollY === 'number' ? window.scrollY : 0;
  }

  function updateDropTarget(y: number): void {
    if (!drag) return;
    // Measure all drop candidates once per drag; scrolling shifts their
    // viewport rects uniformly, so subsequent moves only adjust by the scroll
    // delta instead of re-reading every block rect.
    if (!drag.candidates) {
      drag.candidates = dropCandidates(drag.block.pos);
      drag.candidatesScrollTop = currentScrollTop();
    }
    const delta = currentScrollTop() - (drag.candidatesScrollTop ?? 0);
    const resolved = resolveDropTarget(drag.candidates, y + delta);
    if (!resolved || isNoopDrop(drag.block, resolved)) {
      dropTarget = null;
      emit({
        ...snapshot,
        dragging: true,
        dropTop: null,
      });
      return;
    }
    const lineTop = resolved.lineTop - delta;
    dropTarget = { block: resolved.block, before: resolved.before };
    emit({
      ...EMPTY_SNAPSHOT,
      visible: false,
      dragging: true,
      blockPos: drag.block.pos,
      dropTop: lineTop,
      dropLeft: resolved.lineLeft,
      dropWidth: resolved.lineWidth,
    });
  }

  function finishDrag(commit: boolean): void {
    const active = drag;
    if (!active) return;
    drag = null;
    window.removeEventListener('pointermove', onWindowPointerMove, true);
    window.removeEventListener('pointerup', onWindowPointerUp, true);
    window.removeEventListener('pointercancel', onWindowPointerCancel, true);
    window.removeEventListener('keydown', onDragKeyDown, true);
    try {
      const button = document.querySelector<HTMLElement>('.znote-block-handle');
      if (button?.hasPointerCapture?.(active.pointerId)) {
        button.releasePointerCapture(active.pointerId);
      }
    } catch {
      // Capture may already be released.
    }
    overHandle = false;
    if (!active.dragging) {
      // Simple click on the handle: select the whole block.
      const tr = blockSelectionTransaction(view.state, active.block.pos);
      if (tr) {
        view.dispatch(tr);
        view.focus?.();
      }
      return;
    }
    // Restore the lifted block before moving the node so it never carries the
    // drag transform into its new position.
    const target = dropTarget;
    dropTarget = null;
    hovering = null;
    if (commit && target) {
      const tr = moveBlockTo(view.state, active.block.pos, target.block.pos, target.before);
      if (tr) {
        clearBlockDrag(tr);
        // Never scrollIntoView here: a selection outside the dragged block
        // (e.g. a caret left at the top before scrolling down to drag) stays
        // put, and `scrollIntoView` would yank the viewport back to it.
        view.dispatch(tr);
      } else {
        view.dispatch(clearBlockDrag(view.state.tr));
      }
    } else {
      view.dispatch(clearBlockDrag(view.state.tr));
    }
    emit(EMPTY_SNAPSHOT);
  }

  function onDragKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !drag?.dragging) return;
    event.preventDefault();
    event.stopPropagation();
    finishDrag(false);
  }

  function onWindowPointerMove(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointerId) return;
    lastPointer = { x: event.clientX, y: event.clientY };
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.dragging && Math.hypot(dx, dy) < 4) return;
    if (!drag.dragging) {
      drag.dragging = true;
      overHandle = false;
      clearHideTimer();
      window.addEventListener('keydown', onDragKeyDown, true);
    }
    moveLift(drag.block.pos, dx, dy);
    updateDropTarget(event.clientY);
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

  let scrollFrame: number | null = null;

  function processScroll(): void {
    scrollFrame = null;
    if (drag) {
      if (lastPointer) updateDropTarget(lastPointer.y);
      return;
    }
    if (menuOpen) return;
    if (hovering) {
      const rect = blockRect(view, hovering.pos);
      if (rect) showHover(hovering, rect);
    }
  }

  function onScroll(): void {
    if (typeof requestAnimationFrame !== 'function') {
      processScroll();
      return;
    }
    // High-frequency scrollbar drags fire many scroll events per frame;
    // coalesce geometry work into one layout read per animation frame.
    if (scrollFrame !== null) return;
    scrollFrame = requestAnimationFrame(processScroll);
  }

  function onResize(): void {
    reposition();
  }

  // Listen on the wider editor split/column so the left gutter (outside the
  // editable surface) still reveals the handle beside the block. The handle
  // lane lives in the pane padding while `.znote-surface` only covers the
  // reading column; events on the reading-width grip bubble here too.
  const hoverHost =
    (view.dom.closest('.editor-split') as HTMLElement | null) ??
    (view.dom.closest('.editor-column') as HTMLElement | null) ??
    view.dom;
  hoverHost.addEventListener('pointermove', onHostPointerMove);
  hoverHost.addEventListener('pointerleave', onHostPointerLeave);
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
      if (scrollFrame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollFrame);
      }
      scrollFrame = null;
      clearHideTimer();
      if (drag?.dragging) {
        try {
          view.dispatch(clearBlockDrag(view.state.tr));
        } catch {
          // The view may already be torn down.
        }
      }
      drag = null;
      dropTarget = null;
      hoverHost.removeEventListener('pointermove', onHostPointerMove);
      hoverHost.removeEventListener('pointerleave', onHostPointerLeave);
      scrollHost.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onWindowPointerMove, true);
      window.removeEventListener('pointerup', onWindowPointerUp, true);
      window.removeEventListener('pointercancel', onWindowPointerCancel, true);
      window.removeEventListener('keydown', onDragKeyDown, true);
    },
  };
}
