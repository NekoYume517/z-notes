/**
 * Explicit viewport window for top-level editor blocks (stable lazy view).
 *
 * Replaces the browser-driven `content-visibility: auto` heuristics with a
 * deterministic, JS-managed window:
 *
 * - Blocks inside the viewport plus a generous above/below buffer stay fully
 *   rendered (content-visibility: visible).
 * - Distant blocks carry `.znote-lazy-off` + an inline
 *   `contain-intrinsic-size: 1px <height>px` (cached real height after first
 *   render, deterministic estimate before) so they keep a stable place in the
 *   scroll height without being laid out or painted.
 * - Real heights are cached per ProseMirror node. Blocks are kept rendered
 *   within a hysteresis band and a rendered-count cap; hiding later uses the
 *   cached exact height, so revisits never shift layout.
 * - Layout changes are corrected against a visible anchor element so scrolling
 *   and far jumps never drift.
 * - DOM class/style changes are made directly (inside
 *   `domObserver.stopped(...)`, exactly like ProseMirror's own class updates)
 *   instead of rebuilding a full DecorationSet: decoration updates over 1000+
 *   top-level node decorations made ProseMirror re-process every block on
 *   each scroll step (hundreds of ms per window shift on 10k blocks).
 *
 * The base stylesheet still has `content-visibility: auto` as a first-paint
 * fallback; once this controller runs it adds `.lazy-controlled` to the editor
 * root and owns rendering entirely. Selection, find, copy, undo and
 * collaboration all operate on the complete ProseMirror model; only the view
 * window is virtualized and hidden blocks never hide the focused/selected
 * block.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

export const lazyBlocksKey = new PluginKey('znoteLazyBlocks');

export const LAZY_BLOCK_CLASS = 'znote-lazy-off';
const CONTROLLED_CLASS = 'lazy-controlled';
const BLOCK_GAP = 12; // --space-3 bottom margin between top-level blocks
const BUFFER_VIEWPORT_RATIO = 1.75;
const MIN_BUFFER_PX = 900;
const HYSTERESIS_VIEWPORT_RATIO = 4.5;
const MIN_HYSTERESIS_PX = 2200;
const MAX_RENDERED_BLOCKS = 110;
// Quantize scroll-driven window changes to bands: scrolling 45px/frame would
// otherwise toggle a block every frame, forcing a layout each frame. A band
// step still keeps the viewport covered by the ~900px buffer while batching
// show/hide work into sparse updates.
const WINDOW_QUANTUM_PX = 480;

/** Editor-root registry so reveal/jump helpers can pin a block rendered. */
const controllersByRoot = new WeakMap<HTMLElement, LazyBlocksController>();

/**
 * Keep the block containing `element` rendered for `holdMs` (find, outline,
 * search and wiki jumps). Safe to call when the editor is not windowed.
 */
export function pinLazyEditorBlock(
  element: Element | null | undefined,
  holdMs: number = 3200,
): void {
  if (!element) return;
  const root = element.closest?.('.znote-editor');
  if (!(root instanceof HTMLElement)) return;
  controllersByRoot.get(root)?.pinElement(element as HTMLElement, holdMs);
}

interface Entry {
  pos: number;
  index: number;
  node: PMNode;
  est: number;
  real: number | null;
}

interface Anchor {
  element: HTMLElement;
  top: number;
}

interface AppliedState {
  off: boolean;
  height: number;
}

/**
 * Per-editor root caches shared across controller instances. Dynamic plugin
 * imports (link/tag completion) call `state.reconfigure`, which makes
 * ProseMirror recreate every plugin view — including this controller. Without
 * shared caches the recreated controller reapplied lazy classes/styles to all
 * blocks and forced a full layout, costing ~600 ms on a 5k-block note.
 */
interface RootState {
  heights: WeakMap<PMNode, number>;
  estimates: WeakMap<PMNode, number>;
  applied: WeakMap<HTMLElement, AppliedState>;
}

const rootStates = new WeakMap<HTMLElement, RootState>();

function weightedLength(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x2e80) units += 1;
    else if (ch === '\t') units += 4;
    else units += 0.55;
  }
  return units;
}

/** Deterministic first-visit height estimate (pixels, content height only). */
export function estimateBlockHeight(node: PMNode): number {
  const type = node.type.name;
  if (type === 'hr' || type === 'horizontal_rule') return 13;
  if (type === 'math_block') return 60;
  if (type === 'code_block') {
    const lines = Math.max(1, node.textContent.split('\n').length);
    return 42 + lines * 21;
  }
  if (type === 'table') {
    let rows = 0;
    node.descendants((child) => {
      if (child.type.name === 'table_row') rows += 1;
      return true;
    });
    return 12 + Math.max(1, rows) * 40;
  }
  if (type === 'heading') {
    const level = Number(node.attrs.level) || 1;
    const perLine = level === 1 ? 22 : level === 2 ? 28 : level === 3 ? 34 : 38;
    const lineHeight = level === 1 ? 40 : level === 2 ? 34 : level === 3 ? 30 : 26;
    const lines = Math.max(1, Math.ceil(weightedLength(node.textContent) / perLine));
    return lines * lineHeight;
  }
  if (node.inlineContent) {
    const lines = Math.max(1, Math.ceil(weightedLength(node.textContent) / 44));
    return lines * 27.2;
  }
  let textLines = 0;
  let textBlocks = 0;
  node.descendants((child) => {
    if (child.isTextblock) {
      textBlocks += 1;
      if (child.type.name === 'code_block') {
        const lines = Math.max(1, child.textContent.split('\n').length);
        textLines += lines;
      } else {
        textLines += Math.max(1, Math.ceil(weightedLength(child.textContent) / 44));
      }
    }
    return true;
  });
  if (textBlocks === 0) return 60;
  const extra = type === 'callout' || type === 'details' ? 34 : 18;
  return Math.max(36, textLines * 27.2 + extra);
}

class LazyBlocksController {
  private readonly view: EditorView;
  private readonly surface: HTMLElement;
  private readonly rootEl: HTMLElement | null;
  private readonly scroller: HTMLElement | null;
  private readonly canLazy: boolean;
  private entries: Entry[] = [];
  private starts: number[] = [];
  private heightsByIndex: number[] = [];
  private shownIndices = new Set<number>();
  private layoutDoc: PMNode | null = null;
  private layoutDirty = true;
  private fullApply = true;
  private readonly pinned = new Map<number, number>();
  private readonly shownNodes = new Set<PMNode>();
  private heights: WeakMap<PMNode, number>;
  private readonly estimates: WeakMap<PMNode, number>;
  private applied: WeakMap<HTMLElement, AppliedState>;
  private readonly rootState: RootState;
  private measureShown = false;
  private frame: number | null = null;
  private destroyed = false;
  private lastWidth = 0;
  private resizeObserver: ResizeObserver | null = null;
  private readonly onScrollBound = (): void => this.scheduleUpdate();
  private readonly onResizeBound = (): void => this.handleResize();
  private readonly onFontsBound = (): void => this.handleFonts();

  constructor(view: EditorView) {
    this.view = view;
    this.surface = view.dom as HTMLElement;
    this.rootEl = this.surface.closest<HTMLElement>('.znote-editor');
    this.scroller = this.surface.closest<HTMLElement>('.editor-scroll');
    this.canLazy = this.scroller !== null && typeof IntersectionObserver !== 'undefined';
    let state = this.rootEl ? rootStates.get(this.rootEl) : undefined;
    if (!state) {
      state = {
        heights: new WeakMap<PMNode, number>(),
        estimates: new WeakMap<PMNode, number>(),
        applied: new WeakMap<HTMLElement, AppliedState>(),
      };
      if (this.rootEl) rootStates.set(this.rootEl, state);
    }
    this.rootState = state;
    this.heights = state.heights;
    this.estimates = state.estimates;
    this.applied = state.applied;
  }

  mount(): void {
    if (!this.canLazy || !this.scroller) return;
    if (this.rootEl) controllersByRoot.set(this.rootEl, this);
    // Do NOT read clientWidth here: that forces a synchronous layout of every
    // block before any lazy window exists (~200 ms for 5k paragraphs).
    this.lastWidth = 0;
    // Apply the first viewport window BEFORE anything that can query fonts,
    // sizes or observers: reading `document.fonts.ready` (a native getter)
    // synchronously forced a full document layout (~250 ms per controller) if
    // thousands of blocks were still un-windowed.
    if (!this.restoreExistingWindow()) this.applyInitialPrefix();
    this.scroller.addEventListener('scroll', this.onScrollBound, { passive: true });
    window.addEventListener('resize', this.onResizeBound);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.handleResize());
      try {
        this.resizeObserver.observe(this.scroller);
      } catch {
        // Best effort.
      }
    }
    if (typeof document !== 'undefined' && document.fonts) {
      document.fonts.addEventListener?.('loadingdone', this.onFontsBound);
      if (document.fonts.status !== 'loaded') {
        const ready = document.fonts.ready;
        void ready.then(() => {
          if (!this.destroyed) this.handleFonts();
        });
      }
    }
    this.scheduleUpdate();
  }

  /**
   * Re-use the window already present in the DOM (controller recreated by a
   * ProseMirror plugin reconfigure). Returns false for a fresh editor.
   */
  private restoreExistingWindow(): boolean {
    if (!this.rootEl) return false;
    this.ensureLayout();
    const candidates: number[] = [];
    let sawLazy = false;
    for (let index = 0; index < this.entries.length; index += 1) {
      const entry = this.entries[index];
      const dom = this.domFor(entry);
      if (!dom) continue;
      if (dom.classList.contains(LAZY_BLOCK_CLASS)) sawLazy = true;
      else candidates.push(index);
    }
    if (!sawLazy) return false;
    for (const index of candidates) {
      const entry = this.entries[index];
      this.shownNodes.add(entry.node);
      this.shownIndices.add(index);
    }
    if (!this.rootEl.classList.contains(CONTROLLED_CLASS)) {
      this.rootEl.classList.add(CONTROLLED_CLASS);
    }
    this.fullApply = false;
    return candidates.length > 0;
  }

  /**
   * Apply a conservative initial window (top of the document) without reading
   * any layout geometry. Only a prefix of blocks estimated to cover the
   * viewport plus its buffer stays rendered; everything else is skipped before
   * first paint. A later rAF refines the window with real measurements.
   */
  private applyInitialPrefix(): void {
    if (!this.canLazy || !this.surface.isConnected) return;
    this.ensureLayout();
    if (this.entries.length === 0) return;
    const viewport = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
    const target = viewport * 2.5 + MIN_BUFFER_PX;
    let cumulative = 0;
    let limit = 0;
    for (const entry of this.entries) {
      if (limit >= MAX_RENDERED_BLOCKS) break;
      cumulative += (entry.real ?? entry.est) + BLOCK_GAP;
      limit += 1;
      if (cumulative >= target) break;
    }
    if (limit === 0) limit = 1;
    for (let index = 0; index < limit; index += 1) {
      const entry = this.entries[index];
      this.shownNodes.add(entry.node);
      this.shownIndices.add(index);
    }
    if (this.rootEl && !this.rootEl.classList.contains(CONTROLLED_CLASS)) {
      this.rootEl.classList.add(CONTROLLED_CLASS);
    }
    this.withDomObserverStopped(() => {
      for (const entry of this.entries) {
        const dom = this.domFor(entry);
        if (!dom) continue;
        if (this.shownNodes.has(entry.node)) {
          this.applyBlockState(dom, false, 0);
        } else {
          const height = entry.real ?? this.heights.get(entry.node) ?? entry.est;
          this.applyBlockState(dom, true, height);
        }
      }
    });
    this.fullApply = false;
    this.measureShown = true;
  }

  private scheduleUpdate(): void {
    if (this.destroyed || this.frame !== null) return;
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16) as unknown as number;
    this.frame = raf(() => {
      this.frame = null;
      this.updateWindow();
    });
  }

  private resetHeightCaches(): void {
    this.heights = new WeakMap();
    this.applied = new WeakMap();
    this.rootState.heights = this.heights;
    this.rootState.applied = this.applied;
    this.layoutDoc = null;
    this.layoutDirty = true;
    this.fullApply = true;
  }

  private handleResize(): void {
    if (this.destroyed || !this.scroller) return;
    const width = this.scroller.clientWidth;
    if (this.lastWidth === 0) {
      // First real measurement after mount: the initial layout already used
      // this width, so cached heights are still valid.
      this.lastWidth = width;
      this.scheduleUpdate();
      return;
    }
    if (width > 0 && width !== this.lastWidth) {
      this.lastWidth = width;
      // Width changes (window resize; the AI column is an overlay and does not
      // reflow the editor) invalidate cached wrapped heights.
      this.resetHeightCaches();
    }
    this.scheduleUpdate();
  }

  private handleFonts(): void {
    if (this.destroyed) return;
    this.resetHeightCaches();
    this.scheduleUpdate();
  }

  onUpdate(): void {
    if (this.destroyed || !this.canLazy) return;
    this.scheduleUpdate();
  }

  private domFor(entry: Entry): HTMLElement | null {
    const child = this.surface.children[entry.index];
    if (child instanceof HTMLElement) return child;
    try {
      const dom = this.view.nodeDOM(entry.pos);
      return dom instanceof HTMLElement ? dom : null;
    } catch {
      return null;
    }
  }

  private estimateFor(node: PMNode): number {
    const cached = this.estimates.get(node);
    if (cached !== undefined) return cached;
    const estimated = estimateBlockHeight(node);
    this.estimates.set(node, estimated);
    return estimated;
  }

  private rebuildEntries(): void {
    const next: Entry[] = [];
    let index = 0;
    this.view.state.doc.forEach((node, offset) => {
      next.push({
        pos: offset,
        index,
        node,
        est: this.estimateFor(node),
        real: this.heights.get(node) ?? null,
      });
      index += 1;
    });
    this.entries = next;
  }

  /**
   * Rebuild cached entries/starts only when the document or heights changed.
   * Scroll frames with no window change reuse these arrays and binary-search
   * the visible range, so per-frame work is O(log n + rendered window) even
   * for 10k+ blocks.
   */
  private ensureLayout(): void {
    const doc = this.view.state.doc;
    const docChanged = doc !== this.layoutDoc;
    if (docChanged) {
      this.layoutDoc = doc;
      this.rebuildEntries();
      const previousShown = new Set<number>();
      // shownNodes is authoritative across doc changes (unchanged ProseMirror
      // nodes keep identity); map them onto the new indices.
      for (let index = 0; index < this.entries.length; index += 1) {
        if (this.shownNodes.has(this.entries[index].node)) previousShown.add(index);
      }
      this.shownIndices = previousShown;
      this.layoutDirty = true;
      // A document transaction may replace node DOM (AI updates, undo/redo,
      // structural edits). Re-check hidden blocks' classes/styles once per
      // changed frame; unchanged DOM nodes are skipped via the applied cache.
      this.fullApply = true;
    }
    if (!this.layoutDirty) return;
    this.starts = [];
    this.heightsByIndex = [];
    let offset = 0;
    for (const entry of this.entries) {
      const height = Math.max(0.5, Math.round((entry.real ?? entry.est) * 1000) / 1000);
      this.starts.push(offset);
      this.heightsByIndex.push(height);
      offset += height + BLOCK_GAP;
    }
    this.layoutDirty = false;
  }

  /** First index whose block end reaches `target`. */
  private firstEndingAtOrAfter(target: number): number {
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.starts[mid] + this.heightsByIndex[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Last index whose block start is at or before `target` (-1 when none). */
  private lastStartingAtOrBefore(target: number): number {
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.starts[mid] <= target) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  private indexForPosition(pos: number): number {
    try {
      const doc = this.view.state.doc;
      const clamped = Math.max(0, Math.min(pos, Math.max(0, doc.content.size - 1)));
      const resolved = doc.resolve(clamped);
      if (resolved.depth >= 1) return resolved.index(0);
      return 0;
    } catch {
      return -1;
    }
  }

  private withDomObserverStopped<T>(fn: () => T): T {
    const observer = (this.view as unknown as {
      domObserver?: { stopped?: <R>(callback: () => R) => R };
    }).domObserver;
    if (observer && typeof observer.stopped === 'function') {
      return observer.stopped(fn);
    }
    return fn();
  }

  pinElement(element: HTMLElement, holdMs: number): void {
    if (this.destroyed || !this.canLazy) return;
    const index = Array.prototype.indexOf.call(this.surface.children, element);
    if (index < 0) return;
    const now = Date.now();
    this.pinned.set(index, now + Math.max(0, holdMs));
    if (this.layoutDoc !== this.view.state.doc || this.entries.length === 0) {
      this.ensureLayout();
    }
    const entry = this.entries[index];
    if (!entry) return;
    this.shownNodes.add(entry.node);
    this.shownIndices.add(index);
    this.withDomObserverStopped(() => {
      const dom = this.domFor(entry);
      if (dom) this.applyBlockState(dom, false, 0);
    });
    try {
      const height = element.getBoundingClientRect().height;
      if (height > 0 && Math.abs((this.heightsByIndex[index] ?? 0) - height) > 0.05) {
        entry.real = height;
        this.heights.set(entry.node, height);
        this.heightsByIndex[index] = height;
        this.layoutDirty = true;
      }
    } catch {
      // No layout.
    }
  }

  private applyBlockState(dom: HTMLElement, off: boolean, height: number): void {
    // Keep sub-pixel precision: the layout model uses the same height, so
    // intrinsic placeholders do not introduce cumulative scroll drift.
    const nextHeight = off ? Math.max(0.5, Math.round(height * 1000) / 1000) : 0;
    const previous = this.applied.get(dom);
    if (previous && previous.off === off && previous.height === nextHeight) return;
    if (off) {
      dom.classList.add(LAZY_BLOCK_CLASS);
      dom.style.setProperty('contain-intrinsic-size', `1px ${nextHeight}px`);
    } else {
      dom.classList.remove(LAZY_BLOCK_CLASS);
      dom.style.removeProperty('contain-intrinsic-size');
    }
    this.applied.set(dom, { off, height: nextHeight });
  }

  private captureAnchor(scroller: HTMLElement): Anchor | null {
    const scrollerRect = scroller.getBoundingClientRect();
    if (!(scrollerRect.height > 0)) return null;
    for (const index of this.shownIndices) {
      const entry = this.entries[index];
      if (!entry) continue;
      const dom = this.domFor(entry);
      if (!dom) continue;
      const rect = dom.getBoundingClientRect();
      if (rect.height <= 0) continue;
      if (rect.bottom > scrollerRect.top + 2 && rect.top < scrollerRect.bottom) {
        return { element: dom, top: rect.top - scrollerRect.top };
      }
    }
    return null;
  }

  private restoreAnchor(scroller: HTMLElement, anchor: Anchor): void {
    if (!anchor.element.isConnected) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const newTop = anchor.element.getBoundingClientRect().top - scrollerRect.top;
    const delta = newTop - anchor.top;
    if (Math.abs(delta) >= 0.5) {
      scroller.scrollTop += delta;
    }
  }

  private updateWindow(): void {
    if (this.destroyed || !this.canLazy || !this.scroller || !this.rootEl) return;
    const scroller = this.scroller;
    const viewportHeight = scroller.clientHeight;
    const viewportWidth = scroller.clientWidth;
    if (!(viewportHeight > 0) || !(viewportWidth > 0)) return;
    this.ensureLayout();
    const count = this.entries.length;
    if (count === 0) return;

    const scrollTop = Math.max(0, scroller.scrollTop || 0);
    const bandTop = Math.floor(scrollTop / WINDOW_QUANTUM_PX) * WINDOW_QUANTUM_PX;
    const buffer = Math.max(MIN_BUFFER_PX, viewportHeight * BUFFER_VIEWPORT_RATIO);
    const hideMargin = Math.max(MIN_HYSTERESIS_PX, viewportHeight * HYSTERESIS_VIEWPORT_RATIO);
    const showTop = bandTop - buffer;
    const showBottom = bandTop + WINDOW_QUANTUM_PX + viewportHeight + buffer;
    const hideTop = bandTop - hideMargin;
    const hideBottom = bandTop + WINDOW_QUANTUM_PX + viewportHeight + hideMargin;

    const showStart = Math.max(0, this.firstEndingAtOrAfter(showTop));
    const showEnd = Math.min(count - 1, this.lastStartingAtOrBefore(showBottom));
    const hideStart = Math.max(0, this.firstEndingAtOrAfter(hideTop));
    const hideEnd = Math.min(count - 1, this.lastStartingAtOrBefore(hideBottom));

    // Only the blocks holding the selection endpoints / focus must stay
    // rendered; protecting every block overlapping a select-all range would
    // materialise the whole document.
    const protectedIndices = new Set<number>();
    const now = Date.now();
    for (const [index, expiresAt] of Array.from(this.pinned.entries())) {
      if (expiresAt <= now) this.pinned.delete(index);
      else if (index >= 0 && index < count) protectedIndices.add(index);
    }
    const selection = this.view.state.selection;
    const addProtected = (pos: number): void => {
      const index = this.indexForPosition(pos);
      if (index >= 0 && index < count) protectedIndices.add(index);
    };
    addProtected(selection.head);
    addProtected(selection.anchor);
    try {
      const active = document.activeElement;
      if (active instanceof Node && this.surface.contains(active)) {
        addProtected(this.view.posAtDOM(active, 0));
      }
    } catch {
      // No focused block.
    }

    const toShow: Entry[] = [];
    const toHide: Entry[] = [];
    const toShowIndices = new Set<number>();
    for (let index = showStart; index <= showEnd; index += 1) {
      if (!this.shownIndices.has(index)) {
        toShow.push(this.entries[index]);
        toShowIndices.add(index);
      }
    }
    for (const index of protectedIndices) {
      if (!this.shownIndices.has(index) && !toShowIndices.has(index)) {
        toShow.push(this.entries[index]);
        toShowIndices.add(index);
      }
    }
    for (const index of Array.from(this.shownIndices)) {
      if (protectedIndices.has(index) || toShowIndices.has(index)) continue;
      if (index >= showStart && index <= showEnd) continue;
      if (index < hideStart || index > hideEnd) toHide.push(this.entries[index]);
    }

    // Cap the rendered window by reclaiming blocks farthest from the viewport
    // (only outside the show band), keeping memory bounded while preserving
    // cached real heights for future visits.
    let shownCount = this.shownIndices.size + toShow.length - toHide.length;
    if (shownCount > MAX_RENDERED_BLOCKS) {
      const candidates: Array<{ index: number; distance: number }> = [];
      for (const index of this.shownIndices) {
        if (protectedIndices.has(index)) continue;
        if (index >= showStart && index <= showEnd) continue;
        if (toHide.some((entry) => entry.index === index)) continue;
        candidates.push({ index, distance: Math.abs(this.starts[index] - scrollTop) });
      }
      candidates.sort((a, b) => b.distance - a.distance);
      for (const { index } of candidates) {
        if (shownCount <= MAX_RENDERED_BLOCKS) break;
        toHide.push(this.entries[index]);
        shownCount -= 1;
      }
    }

    const changed = toShow.length > 0 || toHide.length > 0;
    const fullApply = this.fullApply;
    const measureShown = this.measureShown;
    if (!changed && !fullApply && !measureShown) {
      if (!this.rootEl.classList.contains(CONTROLLED_CLASS)) {
        this.rootEl.classList.add(CONTROLLED_CLASS);
      }
      if (this.lastWidth === 0) this.lastWidth = viewportWidth;
      return;
    }

    const anchor = changed ? this.captureAnchor(scroller) : null;
    // Cache the real height of blocks about to be hidden before they collapse.
    for (const entry of toHide) {
      const dom = this.domFor(entry);
      if (!dom) continue;
      const height = dom.getBoundingClientRect().height;
      if (height > 0) {
        entry.real = height;
        this.heights.set(entry.node, height);
        if (Math.abs((this.heightsByIndex[entry.index] ?? 0) - height) > 0.05) {
          this.heightsByIndex[entry.index] = height;
          this.layoutDirty = true;
        }
      }
    }
    for (const entry of toShow) {
      this.shownNodes.add(entry.node);
      this.shownIndices.add(entry.index);
    }
    for (const entry of toHide) {
      this.shownNodes.delete(entry.node);
      this.shownIndices.delete(entry.index);
    }
    if (this.layoutDirty) {
      // Starts for subsequent scroll frames need the hidden heights updated.
      let offset = 0;
      this.starts = [];
      for (let index = 0; index < count; index += 1) {
        const entry = this.entries[index];
        const height = Math.max(
          0.5,
          Math.round((entry.real ?? this.heights.get(entry.node) ?? entry.est) * 1000) / 1000,
        );
        this.heightsByIndex[index] = height;
        this.starts.push(offset);
        offset += height + BLOCK_GAP;
      }
      this.layoutDirty = false;
    }

    this.withDomObserverStopped(() => {
      if (fullApply) {
        // Covers first paint, doc changes and resize/font invalidation.
        for (const entry of this.entries) {
          const dom = this.domFor(entry);
          if (!dom) continue;
          if (this.shownNodes.has(entry.node)) {
            this.applyBlockState(dom, false, 0);
          } else {
            const height = entry.real ?? this.heights.get(entry.node) ?? entry.est;
            this.applyBlockState(dom, true, height);
          }
        }
      } else {
        for (const entry of toShow) {
          const dom = this.domFor(entry);
          if (dom) this.applyBlockState(dom, false, 0);
        }
        for (const entry of toHide) {
          const dom = this.domFor(entry);
          if (!dom) continue;
          const height = entry.real ?? this.heights.get(entry.node) ?? entry.est;
          this.applyBlockState(dom, true, height);
        }
      }
    });
    this.fullApply = false;

    if (!this.rootEl.classList.contains(CONTROLLED_CLASS)) {
      this.rootEl.classList.add(CONTROLLED_CLASS);
    }

    if (changed || measureShown) {
      // Measure freshly shown (or initially shown) blocks so their real
      // heights are cached for the next time they leave the buffer.
      let heightChanged = false;
      const measureList: Entry[] = [];
      if (changed) measureList.push(...toShow);
      if (measureShown) {
        const seen = new Set(measureList);
        for (const index of this.shownIndices) {
          const entry = this.entries[index];
          if (entry && !seen.has(entry)) {
            seen.add(entry);
            measureList.push(entry);
          }
        }
      }
      for (const entry of measureList) {
        const dom = this.domFor(entry);
        if (!dom) continue;
        const height = dom.getBoundingClientRect().height;
        if (height > 0) {
          this.heights.set(entry.node, height);
          entry.real = height;
          if (Math.abs((this.heightsByIndex[entry.index] ?? 0) - height) > 0.05) {
            this.heightsByIndex[entry.index] = height;
            heightChanged = true;
          }
        }
      }
      if (heightChanged) {
        let offset = 0;
        this.starts = [];
        for (let index = 0; index < count; index += 1) {
          this.starts.push(offset);
          offset += this.heightsByIndex[index] + BLOCK_GAP;
        }
      }
      if (anchor) this.restoreAnchor(scroller, anchor);
    }
    this.measureShown = false;
    if (this.lastWidth === 0) this.lastWidth = viewportWidth;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.frame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.frame);
    }
    this.frame = null;
    this.scroller?.removeEventListener('scroll', this.onScrollBound);
    window.removeEventListener('resize', this.onResizeBound);
    document.fonts?.removeEventListener?.('loadingdone', this.onFontsBound);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.rootEl) {
      controllersByRoot.delete(this.rootEl);
      // Keep `lazy-controlled` on the root: ProseMirror plugin reconfigures
      // destroy and recreate this controller synchronously; toggling the root
      // class off/on invalidated styles for every block and cost ~200 ms per
      // dynamic plugin import. The class is harmless if the root is reused.
    }
  }
}

export const lazyBlocksPlugin = new Plugin({
  key: lazyBlocksKey,
  view(view) {
    const controller = new LazyBlocksController(view);
    controller.mount();
    return {
      update() {
        controller.onUpdate();
      },
      destroy() {
        controller.destroy();
      },
    };
  },
});
