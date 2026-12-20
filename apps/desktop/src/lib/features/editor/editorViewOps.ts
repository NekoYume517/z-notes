/**
 * Editor view operations exposed through the session commands, plus pure
 * helpers for keeping URL hover cards anchored across document updates.
 */
import { TextSelection, type EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { editorSchema } from './schema';
import { externalLinkRuns, type ExternalLinkHit } from './externalLink';
import { alignEditorElementInView, revealBlockAtPos } from './blockReveal';
import { clampSelection, decodeCursor, type EditorSelection } from '../collab/cursorAnchor';
import type { Presence } from '../collab/collabModel';

export function scrollToPosition(v: EditorView | null, pos: number): void {
  if (!v) return;
  const clamped = Math.max(0, Math.min(v.state.doc.content.size, pos));
  const selection = TextSelection.near(v.state.doc.resolve(clamped));
  // Outline / link jumps can land in blocks whose content-visibility is
  // currently skipped; reveal the destination so scrolling uses real layout.
  const targetBlock = revealBlockAtPos(v, clamped, 3200);
  v.dispatch(v.state.tr.setSelection(selection).scrollIntoView());
  v.focus();
  // content-visibility can leave the one-shot scroll short when far-off
  // blocks change from intrinsic to real height; refine across frames.
  const scroller = (v.dom as HTMLElement).closest?.<HTMLElement>('.editor-scroll') ?? null;
  if (targetBlock && scroller) {
    void alignEditorElementInView(scroller, targetBlock, { desiredOffset: 8 });
  }
}

/**
 * Returns the scrollable element whose scrollbar was hit by a pointer inside
 * the editor, or null. Scrollbars live inside the contenteditable root, so a
 * pointerdown on one would otherwise focus the editor, restore the caret and
 * scroll the page back to it (making a tall table's horizontal scrollbar
 * impossible to drag when the page is scrolled down).
 */
export function editorScrollbarHost(
  editorDom: HTMLElement | null | undefined,
  target: EventTarget | null,
  clientX: number,
  clientY: number,
): HTMLElement | null {
  if (!editorDom || !(target instanceof Element)) return null;
  const win = editorDom.ownerDocument?.defaultView;
  let el: Element | null = target;
  while (el && el !== editorDom) {
    if (el instanceof HTMLElement) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const style = win?.getComputedStyle(el) ?? null;
        const overflowX = style?.overflowX ?? '';
        const overflowY = style?.overflowY ?? '';
        const canScrollX =
          /(auto|scroll)/.test(overflowX) || el.classList.contains('znote-table-scroll');
        const canScrollY = /(auto|scroll)/.test(overflowY);
        if (canScrollX || canScrollY) {
          const contentLeft = rect.left + el.clientLeft;
          const contentTop = rect.top + el.clientTop;
          const contentRight = contentLeft + el.clientWidth;
          const contentBottom = contentTop + el.clientHeight;
          const withinRect =
            clientX >= rect.left &&
            clientX <= rect.right &&
            clientY >= rect.top &&
            clientY <= rect.bottom;
          if (withinRect) {
            const inHorizontalBar =
              canScrollX &&
              clientY >= contentBottom &&
              clientY <= rect.bottom &&
              clientX >= rect.left &&
              clientX <= rect.right;
            const inVerticalBar =
              canScrollY &&
              clientX >= contentRight &&
              clientX <= rect.right &&
              clientY >= rect.top &&
              clientY <= rect.bottom;
            if (inHorizontalBar || inVerticalBar) return el;
            // Overlay scrollbars do not shrink clientWidth/clientHeight; the
            // scrollbar is still the only interactive strip at the edge when
            // the pointer targets the scroll host itself.
            const overflowsX = canScrollX && el.scrollWidth > el.clientWidth + 1;
            const overflowsY = canScrollY && el.scrollHeight > el.clientHeight + 1;
            if (
              target === el &&
              ((overflowsX && clientY >= rect.bottom - 20) ||
                (overflowsY && clientX >= rect.right - 20))
            ) {
              return el;
            }
          }
        }
      }
    }
    el = el.parentElement;
  }
  return null;
}

/** Replace the selection (or the caret) with `text` linked to `href`. */
export function insertLinkIntoView(v: EditorView | null, href: string, text: string): void {
  if (!v) return;
  const { from, to } = v.state.selection;
  // Keep the selected text (and its inline marks) when the user accepted the
  // prefilled display text; otherwise the edit replaces the selection.
  const replace = from === to || text !== v.state.doc.textBetween(from, to, ' ');
  const tr = replace ? v.state.tr.insertText(text, from, to) : v.state.tr;
  const end = replace ? from + text.length : to;
  tr.addMark(from, end, editorSchema.marks.link.create({ href }));
  tr.setSelection(TextSelection.create(tr.doc, from, end));
  v.dispatch(tr);
  v.focus();
}

/** Viewport point for a document position, relative to the editor root. */
export function pointAtPosition(
  v: EditorView | null,
  rootEl: HTMLElement | undefined,
  pos: number,
): { left: number; top: number } | null {
  if (!v) return null;
  try {
    const clamped = Math.max(0, Math.min(v.state.doc.content.size, Math.trunc(pos)));
    const coords = v.coordsAtPos(clamped);
    const rect = rootEl?.getBoundingClientRect();
    return { left: coords.left - (rect?.left ?? 0), top: coords.top - (rect?.top ?? 0) };
  } catch {
    return null;
  }
}

/** Where a collaborator's caret currently sits, or `null` if unresolvable. */
export function remotePointFor(
  v: EditorView | null,
  rootEl: HTMLElement | undefined,
  presence: Presence,
): { left: number; top: number } | null {
  if (!v || !presence.cursor) return null;
  const decoded = decodeCursor(presence.cursor);
  if (!decoded) return null;
  return pointAtPosition(v, rootEl, clampSelection(decoded, v.state.doc.content.size).head);
}

/** One line-box of a selection highlight, relative to `.znote-editor`. */
export interface RemoteSelectionRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Alias for local-selection overlay rects (same shape/units as remote ones). */
export type SelectionRect = RemoteSelectionRect;

/** Everything the overlay draws for one collaborator, in root coordinates. */
export interface RemoteCursorGeometry {
  caret: { left: number; top: number; height: number };
  /** Line-by-line highlight rects for a non-empty remote selection. */
  selection: RemoteSelectionRect[];
}

function clampPos(value: number, docSize: number): number {
  return Math.max(0, Math.min(docSize, Math.trunc(value)));
}

const SHOW_TEXT = 4; // NodeFilter.SHOW_TEXT (jsdom may not expose NodeFilter globally)

/** Tight per-text-node measurement caps for very large selections. */
const MAX_SELECTION_TEXT_PARTS = 240;
const MAX_SELECTION_CHARS = 12_000;
const MAX_SELECTION_DOC_SPAN = 6_000;
const MAX_SELECTION_RECTS = 500;
/** Extra room above/below the scroll viewport whose rects are painted. */
const SELECTION_VIEWPORT_MARGIN = 200;

interface TextRange {
  node: Text;
  start: number;
  end: number;
}

/** Whether a text node intersects `range`, without expensive DOM-order walks. */
function textNodeIntersectsRange(range: Range, node: Text): boolean {
  if (typeof range.intersectsNode === 'function') {
    try {
      return range.intersectsNode(node);
    } catch {
      // Fall through to the point-comparison path below.
    }
  }
  try {
    if (typeof range.comparePoint === 'function') {
      // comparePoint: -1 before the range, 0 inside, 1 after.
      const startCmp = range.comparePoint(node, 0);
      const endCmp = range.comparePoint(node, node.data.length);
      return startCmp <= 0 && endCmp >= 0;
    }
  } catch {
    // Fall through: no reliable DOM Range helpers.
  }
  return false;
}

function collectTextRanges(
  doc: Document,
  range: Range,
  limits: { maxParts: number; maxChars: number } = {
    maxParts: MAX_SELECTION_TEXT_PARTS,
    maxChars: MAX_SELECTION_CHARS,
  },
): { parts: TextRange[]; truncated: boolean } {
  const rootNode = range.commonAncestorContainer;
  const root = rootNode.nodeType === 3 ? (rootNode.parentNode as Node | null) : rootNode;
  if (!root || typeof doc.createTreeWalker !== 'function') return { parts: [], truncated: false };
  const out: TextRange[] = [];
  let chars = 0;
  let truncated = false;

  const visit = (walker: TreeWalker, stopAfterEnd: boolean): boolean => {
    let current = walker.nextNode() as Text | null;
    while (current) {
      const length = current.data.length;
      const intersects = length > 0 && textNodeIntersectsRange(range, current);
      if (intersects) {
        const start = current === range.startContainer ? range.startOffset : 0;
        const end = current === range.endContainer ? range.endOffset : length;
        if (end > start) {
          out.push({ node: current, start, end });
          chars += end - start;
          if (out.length >= limits.maxParts || chars >= limits.maxChars) {
            truncated = true;
            return false;
          }
        }
      } else if (stopAfterEnd && out.length > 0) {
        // Stop as soon as the walk passes the selection end instead of
        // traversing every remaining text node in a large document.
        try {
          if (typeof range.comparePoint === 'function' && range.comparePoint(current, 0) === 1) {
            return false;
          }
        } catch {
          // Ignore and continue.
        }
      }
      current = walker.nextNode() as Text | null;
    }
    return true;
  };

  const container = root as Element;
  // When the selection spans multiple top-level blocks, `commonAncestor` is
  // the whole `.znote-surface`; walk only the blocks between the selection's
  // start and end blocks instead of all text in the note.
  if (
    typeof container.classList?.contains === 'function' &&
    container.classList.contains('znote-surface') &&
    typeof doc.createTreeWalker === 'function'
  ) {
    const blockFor = (node: Node): Element | null => {
      let el: Element | null = node.nodeType === 1 ? (node as Element) : node.parentElement;
      while (el && el.parentElement !== container) el = el.parentElement;
      return el;
    };
    let block = blockFor(range.startContainer) ?? container.firstElementChild;
    const endBlock = blockFor(range.endContainer) ?? container.lastElementChild;
    while (block) {
      const walker = doc.createTreeWalker(block, SHOW_TEXT);
      if (!visit(walker, block === endBlock)) break;
      if (block === endBlock) break;
      block = block.nextElementSibling;
    }
    return { parts: out, truncated };
  }

  const walker = doc.createTreeWalker(root, SHOW_TEXT);
  visit(walker, true);
  return { parts: out, truncated };
}

interface VisibleBand {
  top: number;
  bottom: number;
}

function selectionVisibleBand(
  rootEl: HTMLElement | undefined,
  originTop: number,
): VisibleBand | null {
  const scroller = rootEl?.closest<HTMLElement>('.editor-scroll');
  if (!scroller || typeof scroller.getBoundingClientRect !== 'function') return null;
  const scrollerRect = scroller.getBoundingClientRect();
  if (!(scrollerRect.height > 0)) return null;
  return {
    top: scrollerRect.top - originTop - SELECTION_VIEWPORT_MARGIN,
    bottom: scrollerRect.bottom - originTop + SELECTION_VIEWPORT_MARGIN,
  };
}

/**
 * O(blocks) fallback for very large selections (e.g. Ctrl+A or a drag across
 * hundreds of blocks): one simplified rectangle per visible selected
 * top-level block instead of walking/measuring every text node in the note.
 */
function simplifiedBlockSelectionRects(
  v: EditorView,
  rootEl: HTMLElement | undefined,
  originLeft: number,
  originTop: number,
  from: number,
  to: number,
  band: VisibleBand | null,
): SelectionRect[] {
  const out: SelectionRect[] = [];
  const doc = v.state.doc;
  // Narrow the selected span to the blocks actually visible in the scroll
  // viewport first, so Ctrl+A / huge drags read a handful of rects instead of
  // forcing geometry for every selected block.
  let visibleFrom = from;
  let visibleTo = to;
  const scroller = rootEl?.closest<HTMLElement>('.editor-scroll');
  if (scroller && typeof scroller.getBoundingClientRect === 'function') {
    try {
      const scRect = scroller.getBoundingClientRect();
      if (scRect.height > 0 && typeof v.posAtCoords === 'function') {
        const probeX = scRect.left + scRect.width * 0.5;
        const topHit = v.posAtCoords({ left: probeX, top: scRect.top + 8 });
        const bottomHit = v.posAtCoords({ left: probeX, top: scRect.bottom - 8 });
        if (topHit && bottomHit) {
          const low = Math.min(topHit.pos, bottomHit.pos);
          const high = Math.max(topHit.pos, bottomHit.pos);
          visibleFrom = Math.max(from, low - 2);
          visibleTo = Math.min(to, high + 2);
        }
      }
    } catch {
      // Fall back to the full selected span.
    }
  }
  let pos = 0;
  for (let index = 0; index < doc.childCount; index += 1) {
    const child = doc.child(index);
    const start = pos;
    const end = pos + child.nodeSize;
    pos = end;
    if (end <= visibleFrom || start >= visibleTo) continue;
    if (end <= from || start >= to) continue;
    let dom: Node | null = null;
    try {
      dom = v.nodeDOM(start) ?? v.nodeDOM(start + 1);
    } catch {
      dom = null;
    }
    if (!(dom instanceof HTMLElement)) continue;
    const rect = dom.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) continue;
    const left = rect.left - originLeft;
    const top = rect.top - originTop;
    if (band && (top + rect.height < band.top || top > band.bottom)) continue;
    out.push({ left, top, width: rect.width, height: rect.height });
    if (out.length >= MAX_SELECTION_RECTS) break;
  }
  return out;
}

/**
 * Map a document range to tight per-line rects relative to `rootEl`.
 *
 * The browser's own `Range.getClientRects()` on a multi-block selection
 * returns line-wide rects that extend from the first selected character to
 * the block's right edge, tinting the empty area after a line's last word.
 * Instead each text node inside the selection is intersected with the
 * selection range and measured on its own: a line rect then covers exactly
 * the selected characters, with no trailing whitespace to the container edge.
 *
 * Works across paragraphs, headings, lists, quotes, tables and multi-line
 * selections (one rect per line, sorted by top/left). Without layout (jsdom)
 * every rect is zero-size and the result is `[]` — safe for both overlays.
 */
export function selectionRectsFor(
  v: EditorView | null,
  rootEl: HTMLElement | undefined,
  anchor: number,
  head: number,
): SelectionRect[] {
  if (!v) return [];
  const docSize = v.state.doc.content.size;
  const from = clampPos(Math.min(anchor, head), docSize);
  const to = clampPos(Math.max(anchor, head), docSize);
  if (to <= from) return [];
  try {
    const rootRect = rootEl?.getBoundingClientRect();
    const originLeft = rootRect?.left ?? 0;
    const originTop = rootRect?.top ?? 0;
    const band = selectionVisibleBand(rootEl, originTop);
    // Huge selections (Ctrl+A, drag across many blocks) would only hit the
    // caps after walking hundreds of text nodes; go straight to the O(blocks)
    // visible-block approximation instead.
    if (to - from > MAX_SELECTION_DOC_SPAN) {
      return simplifiedBlockSelectionRects(v, rootEl, originLeft, originTop, from, to, band);
    }
    const start = v.domAtPos(from);
    const end = v.domAtPos(to);
    const doc = start.node.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];
    const range = doc.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const collected = collectTextRanges(doc, range);
    if (collected.truncated) {
      // Very large selection: simplify to visible top-level block rectangles
      // rather than measuring hundreds of text ranges on every drag frame.
      return simplifiedBlockSelectionRects(v, rootEl, originLeft, originTop, from, to, band);
    }
    const out: SelectionRect[] = [];
    const measure = (target: Range): void => {
      if (typeof target.getClientRects !== 'function') return;
      const list = target.getClientRects();
      for (let i = 0; i < list.length; i += 1) {
        const rect = list[i];
        if (!rect) continue;
        const left = rect.left - originLeft;
        const top = rect.top - originTop;
        const width = rect.right - rect.left;
        const height = rect.bottom - rect.top;
        if (!(width > 0) || !(height > 0)) continue;
        if (band && (top + height < band.top || top > band.bottom)) continue;
        out.push({ left, top, width, height });
        if (out.length >= MAX_SELECTION_RECTS) return;
      }
    };
    for (const part of collected.parts) {
      if (out.length >= MAX_SELECTION_RECTS) break;
      const textRange = doc.createRange();
      textRange.setStart(part.node, part.start);
      textRange.setEnd(part.node, part.end);
      measure(textRange);
    }
    out.sort((a, b) => a.top - b.top || a.left - b.left);
    return out;
  } catch {
    // Positions ProseMirror cannot resolve to DOM (or detached views): no rects.
    return [];
  }
}

/** Rects for a decoded selection, supporting a backwards selection. */
export function rangeRectsForSelection(
  v: EditorView | null,
  rootEl: HTMLElement | undefined,
  selection: EditorSelection,
): SelectionRect[] {
  if (selection.anchor === selection.head) return [];
  return selectionRectsFor(v, rootEl, selection.anchor, selection.head);
}

/** The local selection's tight rects (`from`/`to` of `state.selection`). */
export function localSelectionRects(
  v: EditorView | null,
  rootEl: HTMLElement | undefined,
): SelectionRect[] {
  if (!v) return [];
  const { from, to, empty } = v.state.selection;
  if (empty || to <= from) return [];
  return selectionRectsFor(v, rootEl, from, to);
}

/**
 * Local selection overlay controller: keeps `.znote-local-selection` rectangles
 * in sync with the editor's selection on transactions, scroll and resize.
 *
 * The native `::selection` is made transparent in CSS, so these tight rects
 * are the only local selection paint (the DOM selection still exists for
 * copying and keyboard use). Rects are measured relative to `rootEl` (the
 * `.znote-editor`), which is the coordinate space of the overlay layer.
 */
export interface LocalSelectionOverlay {
  /** Recompute and repaint the rects (call after transactions / scroll / resize). */
  refresh(): void;
  /** Coalesce a recompute into the next animation frame (scroll bursts, drags). */
  scheduleRefresh(force?: boolean): void;
  /** Hide the overlay without dropping listeners. */
  hide(): void;
  destroy(): void;
}

export interface LocalSelectionOverlayOptions {
  getView: () => EditorView | null;
  getRootEl: () => HTMLElement | undefined | null;
  getLayerEl: () => HTMLElement | undefined | null;
  /** Whether the selection belongs to this editor (focus / DOM selection). */
  isActive?: () => boolean;
}

function rectsEqual(a: readonly SelectionRect[], b: readonly SelectionRect[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      Math.abs(x.left - y.left) >= 0.5 ||
      Math.abs(x.top - y.top) >= 0.5 ||
      Math.abs(x.width - y.width) >= 0.5 ||
      Math.abs(x.height - y.height) >= 0.5
    ) {
      return false;
    }
  }
  return true;
}

export function createLocalSelectionOverlay(
  options: LocalSelectionOverlayOptions,
): LocalSelectionOverlay {
  const { getView, getRootEl, getLayerEl } = options;
  const listeners: Array<() => void> = [];
  let lastRects: SelectionRect[] | null = null;
  let destroyed = false;
  let scheduledFrame: number | null = null;
  let scheduledForce = false;
  let lastKey = '';
  let lastDoc: unknown = null;
  const rectPool: HTMLElement[] = [];

  function currentRoot(): HTMLElement | undefined {
    const root = getRootEl();
    if (root) return root;
    // During the initial commit the layer's own ref can run before the
    // parent `.znote-editor` ref assigned `rootEl`; the layer's parent is
    // that same root.
    return getLayerEl()?.parentElement ?? undefined;
  }

  function belongsToEditor(): boolean {
    if (options.isActive) return options.isActive();
    const root = currentRoot();
    if (!root) return false;
    const doc = root.ownerDocument;
    const active = doc?.activeElement ?? null;
    if (active && root.contains(active)) return true;
    const selection = doc?.getSelection?.() ?? null;
    if (!selection || selection.rangeCount === 0) return false;
    const anchor = selection.anchorNode;
    return !!(anchor && root.contains(anchor));
  }

  function paint(layer: HTMLElement, rects: SelectionRect[]): void {
    const doc = layer.ownerDocument;
    try {
      if (rects.length === 0) {
        for (const child of rectPool.splice(0)) child.remove();
        layer.style.display = 'none';
        return;
      }
      layer.style.display = '';
      while (rectPool.length > rects.length) rectPool.pop()?.remove();
      while (rectPool.length < rects.length) {
        const child = doc.createElement('div');
        child.className = 'znote-local-selection-rect';
        child.setAttribute('aria-hidden', 'true');
        layer.appendChild(child);
        rectPool.push(child);
      }
      // Reuse the rect elements across frames instead of rebuilding the
      // overlay DOM for every selection/scroll update.
      for (let i = 0; i < rects.length; i += 1) {
        const rect = rects[i];
        const child = rectPool[i];
        child.style.left = `${rect.left}px`;
        child.style.top = `${rect.top}px`;
        child.style.width = `${rect.width}px`;
        child.style.height = `${rect.height}px`;
      }
    } catch {
      // Detached layer.
    }
  }

  function hide(): void {
    const layer = getLayerEl();
    lastRects = [];
    if (layer) paint(layer, []);
  }

  function refreshNow(): void {
    if (destroyed) return;
    const layer = getLayerEl();
    if (!layer) return;
    let rects: SelectionRect[] = [];
    if (belongsToEditor()) rects = localSelectionRects(getView(), currentRoot());
    if (lastRects !== null && rectsEqual(rects, lastRects)) return;
    lastRects = rects;
    paint(layer, rects);
  }

  function refresh(): void {
    if (destroyed) return;
    const view = getView();
    if (!view) {
      refreshNow();
      return;
    }
    const selection = view.state.selection;
    const active = belongsToEditor();
    const key = `${selection.from}:${selection.to}:${selection.empty ? 1 : 0}:${active ? 1 : 0}`;
    // selectionchange and ProseMirror's dispatchTransaction often fire for the
    // same selection change; skip the duplicate geometry pass.
    if (view.state.doc === lastDoc && key === lastKey) return;
    lastDoc = view.state.doc;
    lastKey = key;
    refreshNow();
  }

  function scheduleRefresh(force = false): void {
    if (force) {
      scheduledForce = true;
      lastDoc = null;
      lastKey = '';
    }
    if (destroyed || scheduledFrame !== null) return;
    if (typeof requestAnimationFrame !== 'function') {
      scheduledForce = false;
      refreshNow();
      return;
    }
    scheduledFrame = requestAnimationFrame(() => {
      scheduledFrame = null;
      if (scheduledForce) {
        scheduledForce = false;
        lastDoc = null;
        lastKey = '';
      }
      refresh();
    });
  }

  const on = (target: EventTarget | null | undefined, type: string, handler: EventListener): void => {
    if (!target) return;
    try {
      target.addEventListener(type, handler);
      listeners.push(() => {
        try {
          target.removeEventListener(type, handler);
        } catch {
          // Gone.
        }
      });
    } catch {
      // Best-effort.
    }
  };
  const root = currentRoot();
  const doc = root?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  const win = doc?.defaultView ?? (typeof window !== 'undefined' ? window : null);
  on(doc, 'selectionchange', () => {
    const input = (getView() as unknown as { input?: { mouseDown?: unknown } } | null)?.input;
    // During a mouse drag the browser fires selectionchange for every move;
    // coalesce those into one animation frame instead of measuring twice per
    // frame (dispatchTransaction schedules the same refresh).
    if (input?.mouseDown) {
      scheduleRefresh();
      return;
    }
    refresh();
  });
  on(doc, 'mouseup', () => refresh());
  on(doc, 'keyup', () => refresh());
  on(doc, 'focusin', () => refresh());
  on(doc, 'focusout', () => {
    // activeElement still names the old target inside focusout; re-check on
    // the next microtask once focus has moved.
    if (typeof queueMicrotask === 'function') queueMicrotask(() => refresh());
    else setTimeout(() => refresh(), 0);
  });
  on(win, 'resize', () => {
    lastDoc = null;
    lastKey = '';
    refresh();
  });
  // Window blur/focus does not change the DOM selection inside the editor;
  // re-measuring selection rects here forced a full document layout on every
  // window refocus for large notes. document focusin/focusout/selectionchange
  // already keep the overlay in sync for real focus moves.

  return {
    refresh,
    scheduleRefresh,
    hide,
    destroy() {
      destroyed = true;
      if (scheduledFrame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scheduledFrame);
      }
      scheduledFrame = null;
      scheduledForce = false;
      rectPool.length = 0;
      for (const remove of listeners.splice(0)) remove();
    },
  };
}

/**
 * Geometry of one collaborator's remote caret and selection.
 *
 * Returns `null` when the presence has no cursor or the caret cannot be
 * resolved; `selection` is `[]` for a collapsed caret or without layout.
 */
export function remoteGeometryFor(
  v: EditorView | null,
  rootEl: HTMLElement | undefined,
  presence: Presence,
): RemoteCursorGeometry | null {
  if (!v || !presence.cursor) return null;
  const decoded = decodeCursor(presence.cursor);
  if (!decoded) return null;
  const docSize = v.state.doc.content.size;
  const clamped = clampSelection(decoded, docSize);
  try {
    const coords = v.coordsAtPos(clamped.head);
    const rect = rootEl?.getBoundingClientRect();
    const rawHeight = coords.bottom - coords.top;
    // Without layout (jsdom) coords are all zero: keep a sensible caret height
    // so the peer still has a visible (static) cursor element; no animation
    // runs there because geometry never moves.
    const height = rawHeight > 0 ? rawHeight : 22;
    const left = coords.left - (rect?.left ?? 0);
    const top = coords.top - (rect?.top ?? 0);
    if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
    return {
      caret: { left, top, height },
      selection: rangeRectsForSelection(v, rootEl, clamped),
    };
  } catch {
    return null;
  }
}

/** A top-level block's DOM rect, in viewport coordinates. */
export interface BlockRect {
  pos: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Decide where a click on blank space around the blocks should put the caret.
 *
 * `blocks` are top-level block rects in document order. Returns the block to
 * land in, its edge (`start`/`end`) and the zone:
 *
 * * `inside` — the pointer is within the block's vertical band (including
 *   the left/right gutter): the caller first asks ProseMirror for the text
 *   position nearest the pointer and falls back to the edge (left half =
 *   start, right half = end).
 * * `gap` — the pointer is in the vertical gap between block i and i+1: the
 *   nearer one wins (upper half = end of block i, lower half = start of i+1);
 *   callers land directly on that edge.
 * * `above` — above the first block: the first block's start.
 * * `below` (or `null` when no block has layout, e.g. jsdom) — below the last
 *   block: the caller falls back to the trailing empty paragraph.
 */
export interface BlankClickHit {
  pos: number;
  where: 'start' | 'end';
  zone: 'inside' | 'gap' | 'above';
}

export function blankClickBlock(
  blocks: readonly BlockRect[],
  point: { x: number; y: number },
): BlankClickHit | null {
  const laid = blocks.filter((block) => block.bottom > block.top || block.right > block.left);
  if (laid.length === 0) return null;
  const first = laid[0];
  const last = laid[laid.length - 1];
  if (point.y < first.top) return { pos: first.pos, where: 'start', zone: 'above' };
  if (point.y > last.bottom) return null;
  for (let i = 0; i < laid.length; i += 1) {
    const block = laid[i];
    if (point.y >= block.top && point.y <= block.bottom) {
      const midX = (block.left + block.right) / 2;
      return { pos: block.pos, where: point.x >= midX ? 'end' : 'start', zone: 'inside' };
    }
    const next = laid[i + 1];
    if (next && point.y > block.bottom && point.y < next.top) {
      const gapMid = (block.bottom + next.top) / 2;
      if (point.y <= gapMid) return { pos: block.pos, where: 'end', zone: 'gap' };
      return { pos: next.pos, where: 'start', zone: 'gap' };
    }
  }
  return null;
}

/**
 * Top-level block rects (viewport coordinates) in document order.
 *
 * Reads the already-rendered direct children of the editor DOM instead of
 * walking every ProseMirror node view (`nodeDOM` → `descAt` is O(depth) per
 * block and took ~50 ms for 5k blocks on every blank-area click). Blocks
 * hidden by the lazy viewport window are skipped without forcing layout; the
 * pointer is always inside the viewport band where blocks are rendered.
 */
export function topLevelBlockRects(v: EditorView): BlockRect[] {
  const out: BlockRect[] = [];
  const dom = v.dom as HTMLElement | null;
  const children = dom && dom.children ? dom.children : null;
  if (!children) {
    v.state.doc.forEach((node, offset) => {
      void node;
      let rect: DOMRect | null = null;
      try {
        const nodeDom = v.nodeDOM(offset) as HTMLElement | null;
        rect =
          nodeDom && typeof nodeDom.getBoundingClientRect === 'function'
            ? nodeDom.getBoundingClientRect()
            : null;
      } catch {
        rect = null;
      }
      out.push({
        pos: offset,
        left: rect?.left ?? 0,
        top: rect?.top ?? 0,
        right: rect?.right ?? 0,
        bottom: rect?.bottom ?? 0,
      });
    });
    return out;
  }
  let index = 0;
  v.state.doc.forEach((node, offset) => {
    const child = children[index] as HTMLElement | undefined;
    index += 1;
    if (!child) return;
    if (child.classList && child.classList.contains('znote-lazy-off')) return;
    let rect: DOMRect | null = null;
    try {
      rect =
        typeof child.getBoundingClientRect === 'function'
          ? child.getBoundingClientRect()
          : null;
    } catch {
      rect = null;
    }
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    out.push({
      pos: offset,
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
    });
    void node;
  });
  return out;
}

/**
 * The document position a peer's cached caret currently resolves to.
 *
 * Exposed so a host (and the DOM tests) can verify that a remote caret stayed
 * anchored to the same text across a remote edit, which the on-screen pixel
 * position cannot express.
 */
export function remoteCursorPosition(
  v: EditorView | null,
  presenceList: readonly Presence[],
  clientId: number,
): number | null {
  const presence = presenceList.find((item) => item.clientId === clientId);
  if (!presence?.cursor || !v) return null;
  const decoded = decodeCursor(presence.cursor);
  return decoded ? clampSelection(decoded, v.state.doc.content.size).head : null;
}

/**
 * Select a document range (used by the floating-toolbar tests and by any host
 * that needs to drive a selection programmatically). Dispatches a real
 * transaction so the toolbar and collaboration broadcast react normally.
 */
export function selectRange(v: EditorView | null, from: number, to: number): void {
  if (!v) return;
  const limit = v.state.doc.content.size;
  const anchor = Math.max(0, Math.min(limit, from));
  const head = Math.max(0, Math.min(limit, to));
  v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, anchor, head)));
  v.focus();
}

/**
 * Insert plain text at the caret in one transaction.
 *
 * Exported for hosts and for the DOM tests that exercise typing-driven
 * behaviour (`[[` autocomplete) without a real keyboard.
 */
export function insertPlainText(v: EditorView | null, text: string): void {
  if (!v || text.length === 0) return;
  const { from, to } = v.state.selection;
  v.dispatch(v.state.tr.insertText(text, from, to));
  v.focus();
}

/**
 * Type `text` one character at a time through the same path the browser uses:
 * each character is offered to the Markdown input-rule handler first, then
 * inserted normally if no rule took it. Exposed for hosts and the DOM tests
 * that exercise "convert as you type" without a real keyboard.
 */
export function typeText(v: EditorView | null, text: string): void {
  if (!v || text.length === 0) return;
  for (const ch of text) {
    const { from, to } = v.state.selection;
    // Route through the same `handleTextInput` chain the browser uses so
    // Markdown input rules, code-block pairing and other handlers see the
    // character before ProseMirror inserts it.
    const handled = v.someProp('handleTextInput', (handler) =>
      handler(v, from, to, ch, () => v.state.tr.insertText(ch, from, to)),
    );
    if (handled) continue;
    v.dispatch(v.state.tr.insertText(ch, from, to));
  }
  v.focus();
}

/**
 * Find where an open URL card's link went in a remotely folded document.
 * Matches the link by href + text first, then by text alone (so an href-only
 * change resyncs), and only falls back to the same href when not editing;
 * returns null to close when the link cannot be identified.
 */
export function resolveRemoteHoverTarget(
  hover: { url: string; from: number; to: number },
  hoverEditing: boolean,
  before: EditorState,
  afterDoc: PMNode,
  map: (pos: number) => number,
): ExternalLinkHit | null {
  const hoverUrl = hover.url;
  const runs = externalLinkRuns(afterDoc, before.schema.marks.link);
  if (runs.length === 0) return null;
  const mappedFrom = map(hover.from);
  const mappedTo = map(hover.to);
  const textOf = (run: ExternalLinkHit): string => {
    try {
      return afterDoc.textBetween(run.from, run.to, '\n', '\n');
    } catch {
      return '';
    }
  };
  let oldText = '';
  try {
    oldText = before.doc.textBetween(hover.from, hover.to, '\n', '\n');
  } catch {
    oldText = '';
  }
  const distance = (run: ExternalLinkHit): number =>
    Math.abs(run.from - mappedFrom) + Math.abs(run.to - mappedTo);
  const closest = (list: ExternalLinkHit[]): ExternalLinkHit =>
    list.reduce((best, run) => (distance(run) < distance(best) ? run : best));

  const sameUrlAndText = runs.filter(
    (run) => run.url === hoverUrl && (oldText.length === 0 || textOf(run) === oldText),
  );
  if (sameUrlAndText.length > 0) return closest(sameUrlAndText);
  if (oldText.length > 0) {
    const sameText = runs.filter((run) => textOf(run) === oldText);
    if (sameText.length > 0) return closest(sameText);
  }
  if (!hoverEditing) {
    const sameUrl = runs.filter((run) => run.url === hoverUrl);
    if (sameUrl.length > 0) return closest(sameUrl);
  }
  return null;
}

/** Tallest the URL card gets (with its inline error row) when flipping. */
const URL_HOVER_CARD_HEIGHT = 96;
const URL_HOVER_CARD_WIDTH = 340;

/** Show the URL card below the external link (flipping above if needed). */
export function placeUrlHoverCard(
  v: EditorView,
  hit: ExternalLinkHit,
  pointer: { x: number; y: number },
): { left: number; top: number; above: boolean } {
  let left = pointer.x;
  let top = pointer.y + 16;
  let anchorTop: number | null = null;
  let above = false;
  try {
    const start = v.coordsAtPos(hit.from);
    const end = v.coordsAtPos(hit.to);
    left = Math.min(start.left, end.left);
    top = Math.max(start.bottom, end.bottom) + 6;
    anchorTop = Math.min(start.top, end.top);
  } catch {
    // No layout (jsdom): fall back to the pointer position.
  }
  if (typeof window !== 'undefined') {
    if (window.innerWidth > 0) {
      left = Math.max(8, Math.min(left, window.innerWidth - URL_HOVER_CARD_WIDTH - 8));
    }
    if (window.innerHeight > 0 && top + URL_HOVER_CARD_HEIGHT > window.innerHeight) {
      // Flip above by the card's bottom edge so a growing error row never
      // clips off the bottom of the viewport.
      if (anchorTop !== null && anchorTop - 6 - URL_HOVER_CARD_HEIGHT >= 8) {
        above = true;
        top = anchorTop - 6;
      } else {
        top = Math.max(8, window.innerHeight - URL_HOVER_CARD_HEIGHT - 8);
      }
    }
  }
  return { left, top, above };
}
