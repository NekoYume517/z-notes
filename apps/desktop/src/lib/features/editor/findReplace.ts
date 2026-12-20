/**
 * In-editor find / replace model.
 *
 * `findMatches` walks every textblock and returns document ranges for a query.
 * A small ProseMirror plugin keeps the match list in sync with the document
 * (recomputing on every doc change or query/active-index meta update) and
 * renders inline decorations: every match is highlighted, the active one
 * differently. Replace operations go through ordinary transactions so undo
 * works per action / per replace-all.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { closeHistory } from 'prosemirror-history';
import { revealBlockAtPos } from './blockReveal';
import { Plugin, PluginKey, type EditorState, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';

export interface FindMatch {
  from: number;
  to: number;
}

interface LoweredSegment {
  /** Lower-cased (when insensitive) haystack for one run of text nodes. */
  haystack: string;
  /** Lowered code-unit index → source code-unit offset (inclusive start). */
  starts: number[] | null;
  /** Lowered code-unit index → source code-unit offset (exclusive end). */
  ends: number[] | null;
  /** Offset of the segment's first character relative to the textblock content. */
  base: number;
}

/**
 * Lower-case one run of text while remembering where every lowered code unit
 * came from. Lower-casing can change the length of the string (e.g. `İ` →
 * `i̇`), so using the match index of the lowered string as a document offset
 * would land on the wrong position or cross into the next paragraph.
 *
 * The haystack is always the whole-string `toLowerCase()` (context-sensitive
 * rules like Greek final sigma `ΟΣ` → `ος` need the full string). When the
 * lowered length equals the source length the mapping is the identity and no
 * per-character tables are allocated; otherwise each source code point is
 * mapped to the range of lowered code units it produced, and a match that
 * touches any part of a source code point covers that whole code point.
 */
function loweredSegment(text: string, insensitive: boolean, base: number): LoweredSegment {
  if (!insensitive) return { haystack: text, starts: null, ends: null, base };
  // The haystack is always the whole-string `toLowerCase()` (context-sensitive
  // rules like Greek final sigma `ΟΣ` → `ος` need the full string).
  const lowered = text.toLowerCase();
  // Measure each source code point's standalone lowered length first. When
  // every code point keeps its length (the overwhelmingly common case,
  // including context-only changes like final sigma) the mapping is the
  // identity and no per-character tables are allocated.
  const chars = Array.from(text);
  const pieces = chars.map((char) => char.toLowerCase());
  let sameLength = true;
  for (let i = 0; i < chars.length; i += 1) {
    if (pieces[i].length !== chars[i].length) {
      sameLength = false;
      break;
    }
  }
  if (sameLength) return { haystack: lowered, starts: null, ends: null, base };

  // Length changed somewhere (e.g. `İ` → `i̇`): map lowered code units to the
  // source code point that produced them. Each standalone code point length
  // is used when the totals agree (context-only changes like final sigma keep
  // lengths identical); otherwise prefix lowering gives the real lengths.
  // A match touching any unit of a source code point covers that whole code
  // point (never a partial `İ`).
  const standaloneLengths = pieces.map((piece) => piece.length);
  const standaloneTotal = standaloneLengths.reduce((sum, length) => sum + length, 0);
  const useStandalone = standaloneTotal === lowered.length;
  const starts: number[] = [];
  const ends: number[] = [];
  let sourceOffset = 0;
  let previousLowerLength = 0;
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    const nextSourceOffset = sourceOffset + char.length;
    let produced: number;
    if (useStandalone) {
      produced = standaloneLengths[index];
    } else {
      const nextLowerLength = text.slice(0, nextSourceOffset).toLowerCase().length;
      produced = Math.max(0, nextLowerLength - previousLowerLength);
      previousLowerLength = nextLowerLength;
    }
    for (let j = 0; j < produced; j += 1) {
      starts.push(sourceOffset);
      ends.push(nextSourceOffset);
    }
    sourceOffset = nextSourceOffset;
  }
  // Defensive: if a host disagrees with JS lower-casing totals, cover the
  // remainder with the last source code point so indices stay in range.
  while (starts.length < lowered.length) {
    starts.push(Math.max(0, text.length - 1));
    ends.push(text.length);
  }
  return { haystack: lowered, starts, ends, base };
}

/** Occurrences of `query` in every textblock (case-insensitive by default). */
export function findMatches(
  doc: PMNode,
  query: string,
  caseSensitive = false,
): FindMatch[] {
  if (query.length === 0) return [];
  const needle = caseSensitive ? query : query.toLowerCase();
  if (needle.length === 0) return [];
  const matches: FindMatch[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    // Runs of text children are searched together (a match may span a mark
    // boundary) but atom / non-text children split the runs, so a match can
    // never include or replace an atom.
    let run: string[] = [];
    let runStart = 0;
    let offset = 0;
    const flush = (): void => {
      if (run.length === 0) return;
      const text = run.join('');
      run = [];
      const segment = loweredSegment(text, !caseSensitive, runStart);
      let index = segment.haystack.indexOf(needle);
      while (index !== -1) {
        const endIndex = index + needle.length - 1;
        const fromOffset = segment.starts ? segment.starts[index] : index;
        const toOffset = segment.ends ? segment.ends[endIndex] : endIndex + 1;
        matches.push({ from: pos + 1 + segment.base + fromOffset, to: pos + 1 + segment.base + toOffset });
        index = segment.haystack.indexOf(needle, index + Math.max(1, needle.length));
      }
    };
    node.forEach((child) => {
      if (child.isText) {
        if (run.length === 0) runStart = offset;
        run.push(child.text ?? '');
        offset += child.nodeSize;
      } else {
        flush();
        offset += child.nodeSize;
      }
    });
    flush();
    return false;
  });
  return matches;
}

export interface FindPluginState {
  query: string;
  caseSensitive: boolean;
  activeIndex: number;
  matches: readonly FindMatch[];
}

export interface FindMeta {
  query?: string;
  caseSensitive?: boolean;
  activeIndex?: number;
  reset?: boolean;
}

export const FIND_KEY = new PluginKey<FindPluginState>('znotes-find-replace');

const EMPTY_FIND_STATE: FindPluginState = {
  query: '',
  caseSensitive: false,
  activeIndex: 0,
  matches: [],
};

function clampIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  if (index < 0) return 0;
  if (index >= count) return count - 1;
  return index;
}

export const findReplacePlugin = new Plugin<FindPluginState>({
  key: FIND_KEY,
  state: {
    init: () => EMPTY_FIND_STATE,
    apply(tr: Transaction, prev: FindPluginState, _old, newState) {
      const meta = tr.getMeta(FIND_KEY) as FindMeta | undefined;
      if (!meta && !tr.docChanged) return prev;
      if (meta?.reset) return EMPTY_FIND_STATE;
      const query = meta?.query !== undefined ? meta.query : prev.query;
      const caseSensitive =
        meta?.caseSensitive !== undefined ? meta.caseSensitive : prev.caseSensitive;
      const matches = findMatches(newState.doc, query, caseSensitive);
      let activeIndex = meta?.activeIndex !== undefined ? meta.activeIndex : prev.activeIndex;
      if (meta?.query !== undefined && meta.activeIndex === undefined) activeIndex = 0;
      activeIndex = clampIndex(activeIndex, matches.length);
      return { query, caseSensitive, activeIndex, matches };
    },
  },
  props: {
    decorations(state) {
      const fs = FIND_KEY.getState(state);
      if (!fs || fs.matches.length === 0) return null;
      const decorations = fs.matches.map((match, index) =>
        Decoration.inline(match.from, match.to, {
          class:
            index === fs.activeIndex
              ? 'znote-find-match znote-find-match-current'
              : 'znote-find-match',
        }),
      );
      return DecorationSet.create(state.doc, decorations);
    },
  },
});

/** Read the live find state from an editor state. */
export function findStateOf(state: EditorState): FindPluginState {
  return FIND_KEY.getState(state) ?? EMPTY_FIND_STATE;
}

/** Dispatch a find-state update (query / case sensitivity / active index). */
export function updateFindState(view: EditorView, meta: FindMeta): FindPluginState {
  view.dispatch(view.state.tr.setMeta(FIND_KEY, meta));
  return findStateOf(view.state);
}

/** Remove every find highlight (closing the bar). */
export function clearFindState(view: EditorView): void {
  view.dispatch(view.state.tr.setMeta(FIND_KEY, { reset: true } satisfies FindMeta));
}

/** Step to the next/previous match (wraps around), returning the new state. */
export function stepFindMatch(view: EditorView, delta: 1 | -1): FindPluginState {
  const fs = findStateOf(view.state);
  if (fs.matches.length === 0) return fs;
  const active = (fs.activeIndex + delta + fs.matches.length) % fs.matches.length;
  return updateFindState(view, { activeIndex: active });
}

/** Replace the active match with `replacement` (single undoable transaction). */
export function replaceCurrentMatch(view: EditorView, replacement: string): boolean {
  const fs = findStateOf(view.state);
  const match = fs.matches[fs.activeIndex];
  if (!match) return false;
  // `closeHistory` gives every replace its own undo step: rapid consecutive
  // clicks (or a replace right after typing) never merge into one undo entry.
  const tr = closeHistory(view.state.tr.insertText(replacement, match.from, match.to));
  // Pick the next active match against the doc this transaction produces, so
  // the doc change and the active-index update are one dispatch (one refresh,
  // no stale highlight frame). Continue right AFTER the inserted text: the
  // replacement may itself contain the query (replacing `a` with `aa`), so the
  // old index would keep replacing the same spot. Wrap to the first match when
  // nothing follows.
  const nextDoc = view.state.apply(tr).doc;
  const matches = findMatches(nextDoc, fs.query, fs.caseSensitive);
  if (matches.length > 0) {
    const next = matches.findIndex(
      (candidate) => candidate.from >= match.from + replacement.length,
    );
    tr.setMeta(FIND_KEY, { activeIndex: next === -1 ? 0 : next } satisfies FindMeta);
  }
  view.dispatch(tr);
  return true;
}

/** Replace every match in one transaction; returns how many were replaced. */
export function replaceAllMatches(view: EditorView, replacement: string): number {
  const fs = findStateOf(view.state);
  if (fs.matches.length === 0) return 0;
  const tr = closeHistory(view.state.tr);
  for (let i = fs.matches.length - 1; i >= 0; i -= 1) {
    const match = fs.matches[i];
    tr.insertText(replacement, match.from, match.to);
  }
  tr.setMeta(FIND_KEY, { activeIndex: 0 } satisfies FindMeta);
  view.dispatch(tr);
  return fs.matches.length;
}

/**
 * Scroll the scroll container so the active match is comfortably visible.
 * Kept for callers that want an immediate jump; the find bar itself uses the
 * eased rAF scroll in `findMotion.ts`.
 */
export function scrollToActiveMatch(view: EditorView, scrollHost: HTMLElement | null): void {
  const fs = findStateOf(view.state);
  const match = fs.matches[fs.activeIndex];
  if (!match) return;
  try {
    revealBlockAtPos(view, match.from, 1400);
    const coords = view.coordsAtPos(match.from);
    const host = scrollHost ?? view.dom;
    const hostRect = host.getBoundingClientRect();
    const top = coords.top - hostRect.top + host.scrollTop;
    if (host.scrollTop === 0 && top < host.clientHeight) return;
    const target = Math.max(0, top - host.clientHeight / 3);
    if (typeof host.scrollTo === 'function') {
      host.scrollTo({ top: target, behavior: 'auto' });
    } else {
      host.scrollTop = target;
    }
  } catch {
    // No layout (jsdom): scrolling is a no-op.
  }
}
