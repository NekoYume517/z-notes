/**
 * Syntax highlighting decorations for `code_block` nodes.
 *
 * highlight.js turns code into an HTML string of `<span class="hljs-*">`
 * fragments. The editor keeps ProseMirror as the owner of the code text, so
 * instead of replacing DOM we translate those fragments into UTF-16 text
 * offsets and apply them as inline decorations. Highlight.js classes map to
 * semantic colour tokens in `tokens.css` / `CodeBlock.css`, which keeps the
 * light and dark themes in sync with the rest of the app.
 *
 * Unknown or custom languages without a registered highlight.js grammar simply
 * produce no decorations (the code block still renders as plain monospace
 * text), so custom fence types never break editing.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import hljs from 'highlight.js/lib/common';

import {
  highlightLanguageFor,
  isPlainTextLanguage,
  languageFromParams,
} from './codeLanguages';

export interface CodeTokenRange {
  /** Start offset in the code text (UTF-16 code units). */
  from: number;
  /** End offset in the code text (exclusive). */
  to: number;
  /** highlight.js token classes (e.g. `hljs-keyword`). */
  classes: readonly string[];
}

const CACHE_LIMIT = 240;
const rangeCache = new Map<string, readonly CodeTokenRange[]>();

/** Very large code blocks highlight progressively in chunks so opening or
 * typing in them never runs highlight.js / builds thousands of decorations in
 * one long task. */
export const PROGRESSIVE_CODE_THRESHOLD = 20_000;
export const HIGHLIGHT_CHUNK_CHARS = 4_000;
const DEFERRED_HIGHLIGHT_REFRESH_MS = 180;

interface ProgressiveJob {
  node: PMNode;
  code: string;
  resolved: string;
  chunks: Array<{ start: number; end: number }>;
  lineStarts: number[];
  nextChunk: number;
  ranges: CodeTokenRange[];
  scheduled: boolean;
  complete: boolean;
  cancelled: boolean;
}

const progressiveJobs = new WeakMap<PMNode, ProgressiveJob>();
const pendingJobs = new Set<ProgressiveJob>();
const activeViews = new Set<EditorView>();
const deferredRefreshTimers = new WeakMap<EditorView, ReturnType<typeof setTimeout>>();
const finalRefreshTimers = new WeakMap<EditorView, ReturnType<typeof setTimeout>>();
const lastScrollAt = new WeakMap<EditorView, number>();
const scrollListeners = new WeakMap<EditorView, () => void>();
interface DecoMeta { hadProgressive: boolean }
const decoMeta = new WeakMap<DecorationSet, DecoMeta>();
let highlightGeneration = 0;
let appliedHighlightCategories = new Set<string>();

const HIGHLIGHT_CATEGORY_BY_CLASS: Record<string, string> = {
  'hljs-keyword': 'keyword',
  'hljs-doctag': 'keyword',
  'hljs-literal': 'keyword',
  'hljs-template-tag': 'keyword',
  'hljs-string': 'string',
  'hljs-template-string': 'string',
  'hljs-char': 'string',
  'hljs-number': 'number',
  'hljs-symbol': 'number',
  'hljs-bullet': 'number',
  'hljs-comment': 'comment',
  'hljs-quote': 'comment',
  'hljs-title': 'function',
  'hljs-function': 'function',
  'hljs-type': 'type',
  'hljs-class': 'type',
  'hljs-title.class_': 'type',
  'hljs-title.class': 'type',
  'hljs-attr': 'attr',
  'hljs-attribute': 'attr',
  'hljs-property': 'attr',
  'hljs-params': 'attr',
  'hljs-variable': 'variable',
  'hljs-template-variable': 'variable',
  'hljs-subst': 'variable',
  'hljs-tag': 'tag',
  'hljs-name': 'tag',
  'hljs-selector-tag': 'tag',
  'hljs-selector-class': 'tag',
  'hljs-selector-id': 'tag',
  'hljs-built_in': 'builtin',
  'hljs-builtin-name': 'builtin',
  'hljs-meta': 'meta',
  'hljs-operator': 'operator',
  'hljs-punctuation': 'punctuation',
  'hljs-regexp': 'regexp',
  'hljs-deletion': 'deleted',
  'hljs-addition': 'added',
};

function highlightCategoryFor(classes: readonly string[]): string | null {
  if (classes.includes('class_')) return 'type';
  if (classes.includes('function_')) return 'function';
  for (const cls of classes) {
    const category = HIGHLIGHT_CATEGORY_BY_CLASS[cls];
    if (category) return category;
  }
  return null;
}

function supportsCssHighlights(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    typeof (CSS as unknown as { highlights?: unknown }).highlights === 'object' &&
    typeof Highlight !== 'undefined'
  );
}

function clearCssHighlights(): void {
  if (appliedHighlightCategories.size === 0) return;
  try {
    const registry = (CSS as unknown as { highlights?: Map<string, Highlight> }).highlights;
    for (const name of appliedHighlightCategories) registry?.delete(name);
  } catch {
    // CSS highlight registry unavailable.
  }
  appliedHighlightCategories = new Set();
}

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

function textSegmentsOf(root: HTMLElement): TextSegment[] {
  const segments: TextSegment[] = [];
  let offset = 0;
  const doc = root.ownerDocument;
  if (!doc) return segments;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    const text = current as Text;
    const length = text.nodeValue?.length ?? 0;
    if (length > 0) {
      segments.push({ node: text, start: offset, end: offset + length });
      offset += length;
    }
    current = walker.nextNode();
  }
  return segments;
}

function segmentIndexAt(segments: readonly TextSegment[], offset: number): number {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segments[mid];
    if (offset < seg.start) hi = mid - 1;
    else if (offset >= seg.end) lo = mid + 1;
    else return mid;
  }
  return -1;
}

function domRangeForOffsets(
  segments: readonly TextSegment[],
  from: number,
  to: number,
): Range | null {
  if (segments.length === 0 || to <= from) return null;
  const startIdx = segmentIndexAt(segments, from);
  const endIdx = segmentIndexAt(segments, Math.max(from, to - 1));
  if (startIdx < 0 || endIdx < 0) return null;
  const startSeg = segments[startIdx];
  const endSeg = segments[endIdx];
  const doc = startSeg.node.ownerDocument;
  if (!doc) return null;
  try {
    const range = doc.createRange();
    range.setStart(startSeg.node, Math.max(0, from - startSeg.start));
    range.setEnd(endSeg.node, Math.min(endSeg.end - endSeg.start, to - endSeg.start));
    return range;
  } catch {
    return null;
  }
}

/**
 * Character range of a huge code block currently near the viewport. CSS
 * Custom Highlight ranges are painted on every repaint (including caret blink
 * frames); applying all 9k ranges of a 140k-character block made the browser
 * burn ~1.5 s of CPU per 2 s of caret blink. Only the lines near the viewport
 * (plus a buffer) are highlighted and refreshed on scroll.
 */
function visibleCodeRange(
  view: EditorView,
  host: HTMLElement,
  text: string,
  lineStarts: readonly number[],
): { from: number; to: number } | null {
  const scroller = (view.dom as HTMLElement | null)?.closest?.('.editor-scroll') as HTMLElement | null;
  if (!scroller) return { from: 0, to: text.length };
  if (lineStarts.length <= 1) return { from: 0, to: text.length };
  let scrollerRect: DOMRect;
  let codeRect: DOMRect;
  try {
    scrollerRect = scroller.getBoundingClientRect();
    codeRect = host.getBoundingClientRect();
  } catch {
    return { from: 0, to: text.length };
  }
  if (scrollerRect.height <= 0) return { from: 0, to: text.length };
  if (codeRect.height <= 0) return null;
  if (codeRect.bottom < scrollerRect.top - 1200 || codeRect.top > scrollerRect.bottom + 1200) {
    return null;
  }
  let lineHeight = 0;
  try {
    const style = host.ownerDocument?.defaultView?.getComputedStyle(host);
    const parsed = style ? Number.parseFloat(style.lineHeight) : Number.NaN;
    if (Number.isFinite(parsed) && parsed > 0) lineHeight = parsed;
  } catch {
    lineHeight = 0;
  }
  if (!(lineHeight > 0)) return { from: 0, to: text.length };
  const firstLine = Math.max(
    0,
    Math.floor((scrollerRect.top - codeRect.top) / lineHeight) - CSS_HIGHLIGHT_BUFFER_LINES,
  );
  const lastLine = Math.min(
    lineStarts.length - 1,
    Math.ceil((scrollerRect.bottom - codeRect.top) / lineHeight) + CSS_HIGHLIGHT_BUFFER_LINES,
  );
  if (lastLine < firstLine) return null;
  const from = lineStarts[Math.min(firstLine, lineStarts.length - 1)] ?? 0;
  const to = lastLine + 1 < lineStarts.length ? lineStarts[lastLine + 1] : text.length;
  return { from: Math.max(0, from), to: Math.min(text.length, to) };
}

/** Apply huge-code token ranges through the CSS Custom Highlight API. */
function syncCssHighlights(view: EditorView): void {
  clearCssHighlights();
  if (!supportsCssHighlights()) return;
  try {
    const grouped = new Map<string, Range[]>();
    const doc = view.state.doc;
    doc.descendants((node, pos) => {
      if (node.type.name !== 'code_block') return true;
      const job = progressiveJobs.get(node);
      if (!job || job.ranges.length === 0) return false;
      let blockDom: Node | null = null;
      try {
        blockDom = view.nodeDOM(pos);
      } catch {
        blockDom = null;
      }
      const host =
        blockDom instanceof HTMLElement
          ? blockDom.querySelector<HTMLElement>('.znote-code-content') ?? blockDom
          : null;
      if (!host) return false;
      const visible = visibleCodeRange(view, host, job.code, job.lineStarts);
      if (!visible) return false;
      const segments = textSegmentsOf(host);
      for (const range of job.ranges) {
        if (range.to <= visible.from) continue;
        if (range.from >= visible.to) break;
        const category = highlightCategoryFor(range.classes);
        if (!category) continue;
        const domRange = domRangeForOffsets(segments, range.from, range.to);
        if (!domRange) continue;
        const list = grouped.get(category);
        if (list) list.push(domRange);
        else grouped.set(category, [domRange]);
      }
      return false;
    });
    const registry = (CSS as unknown as { highlights: Map<string, Highlight> }).highlights;
    for (const [category, ranges] of grouped) {
      const name = `znote-syn-${category}`;
      const highlight = new Highlight();
      for (const range of ranges) highlight.add(range);
      registry.set(name, highlight);
      appliedHighlightCategories.add(name);
    }
  } catch {
    clearCssHighlights();
  }
}

/**
 * Viewport-gated highlighting (real browsers only).
 *
 * With `content-visibility: auto` top-level blocks far outside the viewport
 * are not laid out; running highlight.js for their code blocks is wasted work.
 * When gating is enabled, `nearCodePositions` holds the start positions of
 * code blocks currently within (or once within) the near-viewport band and
 * only those are highlighted. Positions are mapped through document changes
 * and refreshed when a new block enters the band. In jsdom (no
 * IntersectionObserver) gating stays off and every block is highlighted,
 * preserving the synchronous test behaviour.
 */
let lazyGating = false;
let nearCodePositions = new Set<number>();
const pendingViews = new Set<EditorView>();

export function setCodeHighlightLazyGating(active: boolean): void {
  lazyGating = active;
  if (!active) nearCodePositions = new Set();
}

export function isCodeHighlightLazyGatingEnabled(): boolean {
  return lazyGating;
}

function scheduleRefresh(view: EditorView): void {
  if (!view || pendingViews.has(view)) return;
  pendingViews.add(view);
  const flush = () => {
    pendingViews.delete(view);
    try {
      view.dispatch(
        view.state.tr
          .setMeta(codeHighlightKey, true)
          .setMeta('addToHistory', false),
      );
    } catch {
      // View destroyed before the refresh ran.
    }
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(flush);
  else Promise.resolve().then(flush);
}

/** A code block at `pos` came within the near-viewport band. */
export function markCodeBlockNear(pos: number, view: EditorView | null | undefined): void {
  if (!lazyGating) return;
  if (typeof pos !== 'number' || !Number.isFinite(pos) || pos < 0) return;
  const start = Math.trunc(pos);
  if (nearCodePositions.has(start)) return;
  nearCodePositions.add(start);
  if (view) scheduleRefresh(view);
}

/** Drop memoized highlight results (used by tests / language changes). */
export function clearCodeHighlightCache(): void {
  rangeCache.clear();
}

function htmlToRanges(html: string, expectedLength: number): CodeTokenRange[] {
  if (html === '' || typeof document === 'undefined') return [];
  const container = document.createElement('div');
  container.innerHTML = html;
  const ranges: CodeTokenRange[] = [];
  let offset = 0;

  const walk = (node: Node, inherited: readonly string[]): void => {
    if (node.nodeType === 3) {
      const text = node.nodeValue ?? '';
      if (text.length === 0) return;
      if (inherited.length > 0) {
        const from = Math.min(offset, expectedLength);
        const to = Math.min(offset + text.length, expectedLength);
        if (to > from) ranges.push({ from, to, classes: inherited });
      }
      offset += text.length;
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const own = Array.from(element.classList ?? []).filter(Boolean);
    // A nested highlight.js span carries the colour that should win for its
    // text (e.g. `<span class="hljs-tag">…<span class="hljs-attr">`); only
    // fall back to the ancestor class when the inner span has none of its own.
    const classes = own.length > 0 ? own : inherited;
    for (const child of Array.from(node.childNodes)) walk(child, classes);
  };

  walk(container, []);
  return ranges;
}

/**
 * Token ranges for `code` in `language`. Plain text, empty code and unknown
 * languages return an empty list; known aliases resolve through highlight.js.
 */
export function highlightCodeRanges(
  code: string,
  language: string | null | undefined,
): readonly CodeTokenRange[] {
  if (code === '' || isPlainTextLanguage(language)) return [];
  const resolved = highlightLanguageFor(language);
  if (resolved === '' || !hljs.getLanguage(resolved)) return [];

  const key = `${resolved}\u0000${code}`;
  const cached = rangeCache.get(key);
  if (cached) return cached;

  let ranges: readonly CodeTokenRange[] = [];
  try {
    const result = hljs.highlight(code, { language: resolved, ignoreIllegals: true });
    ranges = htmlToRanges(result.value, code.length);
  } catch {
    ranges = [];
  }

  if (rangeCache.size >= CACHE_LIMIT) {
    const oldest = rangeCache.keys().next().value;
    if (oldest !== undefined) rangeCache.delete(oldest);
  }
  rangeCache.set(key, ranges);
  return ranges;
}

/** Split code into line-aligned chunks of roughly `maxChars` characters. */
export function buildHighlightChunks(
  code: string,
  maxChars: number = HIGHLIGHT_CHUNK_CHARS,
): Array<{ start: number; end: number }> {
  const chunks: Array<{ start: number; end: number }> = [];
  let start = 0;
  while (start < code.length) {
    let end = Math.min(code.length, start + Math.max(1, maxChars));
    if (end < code.length) {
      const newline = code.lastIndexOf('\n', end);
      if (newline > start) end = newline + 1;
    }
    chunks.push({ start, end });
    start = end;
  }
  return chunks;
}

function processNextChunk(job: ProgressiveJob): boolean {
  if (job.nextChunk >= job.chunks.length) {
    job.complete = true;
    return false;
  }
  const chunk = job.chunks[job.nextChunk];
  const source = job.code.slice(chunk.start, chunk.end);
  let ranges: CodeTokenRange[] = [];
  try {
    const result = hljs.highlight(source, { language: job.resolved, ignoreIllegals: true });
    ranges = htmlToRanges(result.value, source.length).map((range) => ({
      from: range.from + chunk.start,
      to: range.to + chunk.start,
      classes: range.classes,
    }));
  } catch {
    ranges = [];
  }
  job.ranges.push(...ranges);
  job.nextChunk += 1;
  if (job.nextChunk >= job.chunks.length) job.complete = true;
  return true;
}

function buildLineStarts(code: string): number[] {
  const starts = [0];
  for (let i = 0; i < code.length; i += 1) {
    if (code.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

const CSS_HIGHLIGHT_BUFFER_LINES = 12;

function createProgressiveJob(node: PMNode, code: string, resolved: string): ProgressiveJob {
  const job: ProgressiveJob = {
    node,
    code,
    resolved,
    chunks: buildHighlightChunks(code),
    lineStarts: buildLineStarts(code),
    nextChunk: 0,
    ranges: [],
    scheduled: false,
    complete: false,
    cancelled: false,
  };
  // First visible chunk synchronously (~6000 chars, a few ms); the remaining
  // chunks are tokenized in idle callbacks WITHOUT dispatching per chunk.
  // Applying thousands of growing decoration sets per chunk caused long
  // tasks and made scrolling stutter; instead all remaining colours are
  // applied once when tokenization finishes (deferred while the user is
  // actively scrolling).
  processNextChunk(job);
  if (!job.complete) pendingJobs.add(job);
  return job;
}

function scheduleFinalHighlightRefresh(view: EditorView): void {
  if (!activeViews.has(view)) return;
  const existing = finalRefreshTimers.get(view);
  if (existing !== undefined) clearTimeout(existing);
  const waitIfScrolling = (): void => {
    if (!activeViews.has(view)) return;
    const last = lastScrollAt.get(view) ?? 0;
    const quietFor = Date.now() - last;
    if (quietFor < 140) {
      const timer = setTimeout(waitIfScrolling, 140 - quietFor);
      finalRefreshTimers.set(view, timer);
      return;
    }
    const timer = setTimeout(() => {
      finalRefreshTimers.delete(view);
      if (!activeViews.has(view)) return;
      scheduleRefresh(view);
    }, 0);
    finalRefreshTimers.set(view, timer);
  };
  const timer = setTimeout(waitIfScrolling, 0);
  finalRefreshTimers.set(view, timer);
}

function scheduleProgressiveJob(view: EditorView, job: ProgressiveJob): void {
  if (job.complete || job.cancelled || job.scheduled) return;
  job.scheduled = true;
  const run = (deadline?: { timeRemaining?: () => number }): void => {
    job.scheduled = false;
    if (!activeViews.has(view) || job.cancelled) return;
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let processed = 0;
    while (!job.complete && processed < 2) {
      processNextChunk(job);
      processed += 1;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - started > 10) break;
      if (deadline && typeof deadline.timeRemaining === 'function' && deadline.timeRemaining() < 2) break;
    }
    if (job.complete) {
      pendingJobs.delete(job);
      for (const activeView of activeViews) scheduleFinalHighlightRefresh(activeView);
    } else {
      scheduleProgressiveJob(view, job);
    }
  };
  const win = typeof window !== 'undefined' ? (window as unknown as {
    requestIdleCallback?: (cb: (deadline: { timeRemaining?: () => number }) => void, options?: { timeout: number }) => number;
  }) : null;
  if (win && typeof win.requestIdleCallback === 'function') {
    win.requestIdleCallback(run, { timeout: 60 });
  } else {
    setTimeout(() => run(), 0);
  }
}

function scheduleDeferredRefresh(): void {
  // A keystroke inside a huge code block invalidates any in-flight chunk job.
  for (const job of pendingJobs) job.cancelled = true;
  pendingJobs.clear();
  for (const view of activeViews) {
    const existing = deferredRefreshTimers.get(view);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      deferredRefreshTimers.delete(view);
      if (!activeViews.has(view)) return;
      scheduleRefresh(view);
    }, DEFERRED_HIGHLIGHT_REFRESH_MS);
    deferredRefreshTimers.set(view, timer);
  }
}

function buildDecorations(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  let hadProgressive = false;
  doc.descendants((node, pos) => {
    if (node.type.name !== 'code_block') return true;
    if (lazyGating && !nearCodePositions.has(pos)) {
      // Offscreen code block: skip highlight.js until it approaches the viewport.
      return false;
    }
    const language = languageFromParams(node.attrs.params);
    const code = node.textContent;
    if (code.length > PROGRESSIVE_CODE_THRESHOLD && !isPlainTextLanguage(language)) {
      const resolved = highlightLanguageFor(language);
      if (resolved !== '' && hljs.getLanguage(resolved)) {
        hadProgressive = true;
        let job = progressiveJobs.get(node);
        if (!job || job.cancelled) {
          job = createProgressiveJob(node, code, resolved);
          progressiveJobs.set(node, job);
        }
        if (!supportsCssHighlights()) {
          const base = pos + 1;
          for (const range of job.ranges) {
            const from = base + range.from;
            const to = base + range.to;
            if (to > from) {
              decorations.push(Decoration.inline(from, to, { class: range.classes.join(' ') }));
            }
          }
        }
        return false;
      }
    }
    const ranges = highlightCodeRanges(code, language);
    const base = pos + 1;
    for (const range of ranges) {
      const from = base + range.from;
      const to = base + range.to;
      if (to > from) {
        decorations.push(Decoration.inline(from, to, { class: range.classes.join(' ') }));
      }
    }
    // Code text cannot contain block descendants.
    return false;
  });
  highlightGeneration += 1;
  const set = DecorationSet.create(doc, decorations);
  decoMeta.set(set, { hadProgressive });
  return set;
}

export const codeHighlightKey = new PluginKey<DecorationSet>('codeHighlight');

/**
 * Recomputes code decorations when the document changes. Selection changes
 * keep the existing set untouched.
 */
function nodeInDoc(doc: PMNode, node: PMNode): boolean {
  let found = false;
  doc.descendants((child) => {
    if (found) return false;
    if (child === node) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function schedulePendingJobs(view: EditorView): void {
  for (const job of Array.from(pendingJobs)) {
    if (job.complete || job.cancelled) {
      pendingJobs.delete(job);
      continue;
    }
    // Jobs created by another document/state (tests, closed editors) must not
    // run inside this view.
    if (!nodeInDoc(view.state.doc, job.node)) {
      job.cancelled = true;
      pendingJobs.delete(job);
      continue;
    }
    scheduleProgressiveJob(view, job);
  }
}

export const codeHighlightPlugin = new Plugin<DecorationSet>({
  key: codeHighlightKey,
  state: {
    init(_config, state) {
      return buildDecorations(state.doc);
    },
    apply(tr, previous) {
      if (lazyGating && tr.docChanged) {
        const mapped = new Set<number>();
        for (const pos of nearCodePositions) {
          const next = tr.mapping.map(pos, 1);
          if (typeof next === 'number' && Number.isFinite(next) && next >= 0) mapped.add(next);
        }
        nearCodePositions = mapped;
      }
      if (tr.getMeta(codeHighlightKey)) return buildDecorations(tr.doc);
      if (!tr.docChanged) return previous;
      if (decoMeta.get(previous)?.hadProgressive) {
        // Typing inside a very large code block: map the existing colours
        // immediately (cheap) and re-highlight progressively after a short
        // idle pause instead of blocking the keystroke for hundreds of ms.
        const mapped = previous.map(tr.mapping, tr.doc);
        decoMeta.set(mapped, { hadProgressive: true });
        scheduleDeferredRefresh();
        return mapped;
      }
      return buildDecorations(tr.doc);
    },
  },
  props: {
    decorations(state) {
      return codeHighlightKey.getState(state) ?? null;
    },
  },
  view(view) {
    activeViews.add(view);
    let seenGeneration = highlightGeneration;
    let lastDoc = view.state.doc;
    let appliedOnce = false;
    let scrollSyncFrame: number | null = null;
    const scroller = (view.dom as HTMLElement | null)?.closest?.('.editor-scroll') ?? null;
    if (scroller) {
      const onScroll = (): void => {
        lastScrollAt.set(view, Date.now());
        if (scrollSyncFrame !== null) return;
        const raf =
          typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16) as unknown as number;
        scrollSyncFrame = raf(() => {
          scrollSyncFrame = null;
          if (!activeViews.has(view)) return;
          const stateSet = codeHighlightKey.getState(view.state);
          if (stateSet && decoMeta.get(stateSet)?.hadProgressive) {
            syncCssHighlights(view);
            appliedOnce = true;
          }
        });
      };
      scroller.addEventListener('scroll', onScroll, { passive: true });
      scrollListeners.set(view, () => scroller.removeEventListener('scroll', onScroll));
    }
    const syncNow = (target: EditorView): void => {
      const stateSet = codeHighlightKey.getState(target.state);
      if (!stateSet || !decoMeta.get(stateSet)?.hadProgressive) return;
      syncCssHighlights(target);
      appliedOnce = true;
    };
    const scheduleFor = (target: EditorView): void => {
      schedulePendingJobs(target);
    };
    scheduleFor(view);
    const initialSet = codeHighlightKey.getState(view.state);
    if (initialSet && decoMeta.get(initialSet)?.hadProgressive) syncNow(view);
    return {
      update(nextView) {
        activeViews.add(nextView);
        const stateSet = codeHighlightKey.getState(nextView.state);
        const meta = stateSet ? decoMeta.get(stateSet) : undefined;
        const docChanged = nextView.state.doc !== lastDoc;
        lastDoc = nextView.state.doc;
        scheduleFor(nextView);
        if (!meta?.hadProgressive) {
          if (appliedOnce) {
            clearCssHighlights();
            appliedOnce = false;
          }
          seenGeneration = highlightGeneration;
          return;
        }
        // Keep the existing DOM highlight ranges while a fresh progressive
        // job is still tokenising (no colour flicker on every keystroke);
        // replace them once the complete range set is ready.
        const incomplete = Array.from(pendingJobs).some((job) => !job.complete && !job.cancelled);
        if (highlightGeneration !== seenGeneration) {
          seenGeneration = highlightGeneration;
          if (!appliedOnce || !incomplete) syncNow(nextView);
        } else if (!appliedOnce && (docChanged || !incomplete)) {
          syncNow(nextView);
        }
      },
      destroy() {
        activeViews.delete(view);
        clearCssHighlights();
        const timer = deferredRefreshTimers.get(view);
        if (timer !== undefined) {
          clearTimeout(timer);
          deferredRefreshTimers.delete(view);
        }
        const finalTimer = finalRefreshTimers.get(view);
        if (finalTimer !== undefined) {
          clearTimeout(finalTimer);
          finalRefreshTimers.delete(view);
        }
        if (scrollSyncFrame !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(scrollSyncFrame);
          scrollSyncFrame = null;
        }
        const removeScroll = scrollListeners.get(view);
        if (removeScroll) {
          removeScroll();
          scrollListeners.delete(view);
        }
      },
    };
  },
});
