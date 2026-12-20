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

function buildDecorations(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'code_block') return true;
    if (lazyGating && !nearCodePositions.has(pos)) {
      // Offscreen code block: skip highlight.js until it approaches the viewport.
      return false;
    }
    const language = languageFromParams(node.attrs.params);
    const code = node.textContent;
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
  return DecorationSet.create(doc, decorations);
}

export const codeHighlightKey = new PluginKey<DecorationSet>('codeHighlight');

/**
 * Recomputes code decorations when the document changes. Selection changes
 * keep the existing set untouched.
 */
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
      return buildDecorations(tr.doc);
    },
  },
  props: {
    decorations(state) {
      return codeHighlightKey.getState(state) ?? null;
    },
  },
});
