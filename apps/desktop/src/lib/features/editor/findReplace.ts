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
import { Plugin, PluginKey, type EditorState, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';

export interface FindMatch {
  from: number;
  to: number;
}

/** Occurrences of `query` in every textblock (case-insensitive by default). */
export function findMatches(
  doc: PMNode,
  query: string,
  caseSensitive = false,
): FindMatch[] {
  if (query.length === 0) return [];
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: FindMatch[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let text = '';
    node.forEach((child) => {
      if (child.isText) text += child.text ?? '';
      else text += '￼';
    });
    const haystack = caseSensitive ? text : text.toLowerCase();
    let index = haystack.indexOf(needle);
    while (index !== -1) {
      matches.push({ from: pos + 1 + index, to: pos + 1 + index + needle.length });
      index = haystack.indexOf(needle, index + Math.max(1, needle.length));
    }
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
  const tr = view.state.tr.insertText(replacement, match.from, match.to);
  view.dispatch(tr);
  const after = findStateOf(view.state);
  if (after.matches.length > 0) {
    const next = clampIndex(fs.activeIndex, after.matches.length);
    view.dispatch(view.state.tr.setMeta(FIND_KEY, { activeIndex: next } satisfies FindMeta));
  }
  return true;
}

/** Replace every match in one transaction; returns how many were replaced. */
export function replaceAllMatches(view: EditorView, replacement: string): number {
  const fs = findStateOf(view.state);
  if (fs.matches.length === 0) return 0;
  const tr = view.state.tr;
  for (let i = fs.matches.length - 1; i >= 0; i -= 1) {
    const match = fs.matches[i];
    tr.insertText(replacement, match.from, match.to);
  }
  view.dispatch(tr);
  view.dispatch(view.state.tr.setMeta(FIND_KEY, { activeIndex: 0 } satisfies FindMeta));
  return fs.matches.length;
}

/** Scroll the scroll container so the active match is comfortably visible. */
export function scrollToActiveMatch(view: EditorView, scrollHost: HTMLElement | null): void {
  const fs = findStateOf(view.state);
  const match = fs.matches[fs.activeIndex];
  if (!match) return;
  try {
    const coords = view.coordsAtPos(match.from);
    const host = scrollHost ?? view.dom;
    const hostRect = host === view.dom ? host.getBoundingClientRect() : host.getBoundingClientRect();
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
