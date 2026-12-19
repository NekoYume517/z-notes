/**
 * Editor view operations exposed through the session commands, plus pure
 * helpers for keeping URL hover cards anchored across document updates.
 */
import { TextSelection, type EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { editorSchema } from './schema';
import { externalLinkRuns, type ExternalLinkHit } from './externalLink';
import { clampSelection, decodeCursor, type EditorSelection } from '../collab/cursorAnchor';
import type { Presence } from '../collab/collabModel';

export function scrollToPosition(v: EditorView | null, pos: number): void {
  if (!v) return;
  const clamped = Math.max(0, Math.min(v.state.doc.content.size, pos));
  const selection = TextSelection.near(v.state.doc.resolve(clamped));
  v.dispatch(v.state.tr.setSelection(selection).scrollIntoView());
  v.focus();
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

interface TextRange {
  node: Text;
  start: number;
  end: number;
}

function collectTextRanges(doc: Document, range: Range): TextRange[] {
  const rootNode = range.commonAncestorContainer;
  const root = rootNode.nodeType === 3 ? (rootNode.parentNode as Node | null) : rootNode;
  if (!root || typeof doc.createTreeWalker !== 'function') return [];
  const walker = doc.createTreeWalker(root, SHOW_TEXT);
  const out: TextRange[] = [];
  let current = walker.nextNode() as Text | null;
  while (current) {
    const next = walker.nextNode() as Text | null;
    const length = current.data.length;
    let intersects = false;
    try {
      intersects = range.intersectsNode(current);
    } catch {
      intersects = false;
    }
    if (!intersects) {
      // Fallback for DOMs without Range.intersectsNode: compare boundaries
      // against the range's start/end containers when the nodes are equal or
      // one contains the other.
      try {
        const startCmp = current.compareDocumentPosition(range.startContainer);
        const endCmp = current.compareDocumentPosition(range.endContainer);
        const afterStart = current === range.startContainer || !!(startCmp & 2);
        const beforeEnd = current === range.endContainer || !!(endCmp & 4);
        intersects = afterStart && beforeEnd;
      } catch {
        intersects = false;
      }
    }
    if (intersects && length > 0) {
      const start = current === range.startContainer ? range.startOffset : 0;
      const end = current === range.endContainer ? range.endOffset : length;
      if (end > start) out.push({ node: current, start, end });
    }
    current = next;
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
    const start = v.domAtPos(from);
    const end = v.domAtPos(to);
    const doc = start.node.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];
    const range = doc.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const rootRect = rootEl?.getBoundingClientRect();
    const originLeft = rootRect?.left ?? 0;
    const originTop = rootRect?.top ?? 0;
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
        out.push({ left, top, width, height });
      }
    };
    for (const part of collectTextRanges(doc, range)) {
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
      layer.textContent = '';
      if (rects.length === 0) {
        layer.style.display = 'none';
        return;
      }
      layer.style.display = '';
      for (const rect of rects) {
        const child = doc.createElement('div');
        child.className = 'znote-local-selection-rect';
        child.setAttribute('aria-hidden', 'true');
        child.style.left = `${rect.left}px`;
        child.style.top = `${rect.top}px`;
        child.style.width = `${rect.width}px`;
        child.style.height = `${rect.height}px`;
        layer.appendChild(child);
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

  function refresh(): void {
    if (destroyed) return;
    const layer = getLayerEl();
    if (!layer) return;
    let rects: SelectionRect[] = [];
    if (belongsToEditor()) rects = localSelectionRects(getView(), currentRoot());
    if (lastRects !== null && rectsEqual(rects, lastRects)) return;
    lastRects = rects;
    paint(layer, rects);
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
  on(doc, 'selectionchange', () => refresh());
  on(doc, 'mouseup', () => refresh());
  on(doc, 'keyup', () => refresh());
  on(doc, 'focusin', () => refresh());
  on(doc, 'focusout', () => {
    // activeElement still names the old target inside focusout; re-check on
    // the next microtask once focus has moved.
    if (typeof queueMicrotask === 'function') queueMicrotask(() => refresh());
    else setTimeout(() => refresh(), 0);
  });
  on(win, 'resize', () => refresh());
  on(win, 'focus', () => refresh());
  on(win, 'blur', () => refresh());

  return {
    refresh,
    hide,
    destroy() {
      destroyed = true;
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

/** Top-level block rects (viewport coordinates) in document order. */
export function topLevelBlockRects(v: EditorView): BlockRect[] {
  const out: BlockRect[] = [];
  v.state.doc.forEach((node, offset) => {
    void node;
    let rect: DOMRect | null = null;
    try {
      const dom = v.nodeDOM(offset) as HTMLElement | null;
      rect =
        dom && typeof dom.getBoundingClientRect === 'function'
          ? dom.getBoundingClientRect()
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
    return true;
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
