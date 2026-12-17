/**
 * Inline wiki-link decorations, click navigation and broken-link warnings.
 *
 * Wiki links stay plain `[[Title]]` text in the document (see `linkPlugin.ts`).
 * This plugin decorates every single-line `[[…]]` token with a link style,
 * resolves each distinct target title through the links backend, marks targets
 * without a matching note as unresolved (warning underline + tooltip), and
 * opens the resolved note on a plain click. Targets are re-resolved when the
 * document changes (debounced) and when the window regains focus, so creating
 * a note in another place clears its warning the next time the user comes back.
 *
 * All DOM-facing work is decorations + `handleClick`; the document itself is
 * never rewritten, so editing, undo and Markdown serialization are untouched.
 */
import type { Node as PMNode } from 'prosemirror-model';
import {
  Plugin,
  PluginKey,
  type EditorState,
  type Transaction,
} from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';

import { findWikiLinks } from '../links/linkLogic';
import { wikiLinkAt, type WikiLinkHit } from './linkPlugin';

export const WIKI_LINK_KEY = new PluginKey<WikiLinkState>('znotes-wiki-link-decorations');

/** A resolved wiki link ready to be opened. */
export interface WikiLinkOpenTarget {
  noteId: number;
  /** Raw target title as written (without alias/heading). */
  title: string;
  heading: string | null;
  block: string | null;
}

export interface WikiLinkDecorationOptions {
  /** Resolve a title to a live note id, or `null` when no note matches. */
  resolveTitle: (title: string) => Promise<number | null>;
  /** Called when a resolved wiki link is clicked. */
  onOpen?: (target: WikiLinkOpenTarget) => void;
  /** Debounce before re-resolving targets after a document change. */
  debounceMs?: number;
}

/** A `[[…]]` token with absolute document positions. */
export interface WikiLinkDocToken {
  /** Note title before `#anchor`, trimmed. */
  title: string;
  alias: string | null;
  heading: string | null;
  block: string | null;
  embed: boolean;
  /** Document position of the opening `[[`. */
  from: number;
  /** Document position just past the closing `]]`. */
  to: number;
}

/** Plugin state: target title (lowercased) -> resolved note id or `null`. */
export interface WikiLinkState {
  resolved: Map<string, number | null>;
}

type WikiLinkMeta = { kind: 'resolved'; entries: Array<[string, number | null]> };

/**
 * Collect every wiki-link token in a document, skipping code blocks and
 * inline `code` marks (wiki links there are literal text).
 */
export function scanWikiLinks(doc: PMNode): WikiLinkDocToken[] {
  const out: WikiLinkDocToken[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (node.type.name === 'code_block') return false;
    let text = '';
    const codeRanges: Array<[number, number]> = [];
    node.forEach((child, offset) => {
      if (child.isText) {
        const value = child.text ?? '';
        if (child.marks.some((mark) => mark.type.name === 'code')) {
          codeRanges.push([offset, offset + value.length]);
        }
        text += value;
      } else {
        // Inline atoms (images, math, attachments) occupy one position/char.
        text += '￼';
      }
    });
    for (const token of findWikiLinks(text)) {
      if (token.target.length === 0) continue;
      // `![[…]]` embeds are owned by the `wiki_embed` atom / NodeView.
      if (token.embed) continue;
      const overlapsCode = codeRanges.some(
        ([start, end]) => start < token.end && end > token.start,
      );
      if (overlapsCode) continue;
      out.push({
        title: token.target,
        alias: token.alias,
        heading: token.heading,
        block: token.block,
        embed: token.embed,
        from: pos + 1 + token.start,
        to: pos + 1 + token.end,
      });
    }
    return false;
  });
  return out;
}

/** Build the decoration set for the current document + resolution map. */
export function buildWikiLinkDecorations(
  doc: PMNode,
  resolved: ReadonlyMap<string, number | null>,
): DecorationSet {
  const decorations: Decoration[] = [];
  for (const link of scanWikiLinks(doc)) {
    const status = resolved.get(link.title.toLowerCase());
    const resolvedLink = typeof status === 'number';
    const unresolved = status === null;
    const className = unresolved
      ? 'znote-wikilink znote-wikilink-unresolved'
      : resolvedLink
        ? 'znote-wikilink znote-wikilink-resolved'
        : 'znote-wikilink';
    const attrs: Record<string, string> = {
      class: className,
      'data-wiki-target': link.title,
    };
    if (link.heading) attrs['data-wiki-heading'] = link.heading;
    if (link.block) attrs['data-wiki-block'] = link.block;
    if (unresolved) attrs.title = `未找到笔记《${link.title}》`;
    decorations.push(Decoration.inline(link.from, link.to, attrs));
  }
  return DecorationSet.create(doc, decorations);
}

/** Unique target titles (lowercased key -> display spelling) in one document. */
function uniqueTargets(doc: PMNode): Map<string, string> {
  const targets = new Map<string, string>();
  for (const link of scanWikiLinks(doc)) {
    const key = link.title.toLowerCase();
    if (!targets.has(key)) targets.set(key, link.title);
  }
  return targets;
}

/**
 * Create the wiki-link decoration/navigation plugin.
 *
 * Resolution is asynchronous and batched: every missing target is looked up
 * once, results land in plugin state through a meta transaction, and the
 * decorations are rebuilt from that state. A window focus listener re-checks
 * previously unresolved targets so a newly created note clears its warning.
 */
export function createWikiLinkPlugin(options: WikiLinkDecorationOptions): Plugin<WikiLinkState> {
  const { resolveTitle, onOpen, debounceMs = 100 } = options;

  let currentView: EditorView | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const inflight = new Set<string>();
  let cache: { doc: PMNode; resolved: Map<string, number | null>; set: DecorationSet } | null =
    null;
  let focusTarget: Window | null = null;
  /** Deduplicates a PM `handleClick` + DOM `click` pair for the same target. */
  let lastOpen: { key: string; at: number } = { key: '', at: 0 };

  function openResolved(
    view: EditorView,
    hit: Pick<WikiLinkHit, 'title' | 'heading' | 'block'>,
  ): boolean {
    const ps = WIKI_LINK_KEY.getState(view.state);
    const status = ps?.resolved.get(hit.title.toLowerCase());
    if (typeof status !== 'number') {
      if (status === undefined) schedule(false);
      return false;
    }
    const key = `${status}:${hit.heading ?? ''}:${hit.block ?? ''}`;
    const now = Date.now();
    if (lastOpen.key === key && now - lastOpen.at < 400) return true;
    lastOpen = { key, at: now };
    onOpen?.({
      noteId: status,
      title: hit.title,
      heading: hit.heading,
      block: hit.block,
    });
    return true;
  }

  /** Resolve a click on the decorated `[[…]]` span from its data attributes. */
  function clickFromEvent(view: EditorView, event: MouseEvent): boolean {
    if (event.altKey) return false;
    const target = event.target;
    if (!(target instanceof Element)) return false;
    const span = target.closest('.znote-wikilink');
    if (!span) return false;
    const selection = typeof window !== 'undefined' ? window.getSelection() : null;
    if (selection && !selection.isCollapsed) return false;
    const title = span.getAttribute('data-wiki-target') ?? '';
    if (title.length === 0) return false;
    const heading = span.getAttribute('data-wiki-heading');
    const block = span.getAttribute('data-wiki-block');
    const handled = openResolved(view, {
      title,
      heading: heading && heading.length > 0 ? heading : null,
      block: block && block.length > 0 ? block : null,
    });
    if (handled) event.preventDefault();
    return handled;
  }

  async function lookupMissing(force: boolean): Promise<void> {
    const view = currentView;
    if (!view) return;
    const ps = WIKI_LINK_KEY.getState(view.state);
    if (!ps) return;
    const targets = uniqueTargets(view.state.doc);
    const todo: Array<[string, string]> = [];
    for (const [key, title] of targets) {
      if (inflight.has(key)) continue;
      const current = ps.resolved.get(key);
      if (current === undefined || (force && current === null)) {
        todo.push([key, title]);
      }
    }
    if (todo.length === 0) return;
    for (const [key] of todo) inflight.add(key);
    const results = await Promise.all(
      todo.map(async ([key, title]): Promise<[string, number | null]> => {
        let id: number | null = null;
        try {
          id = await resolveTitle(title);
        } catch {
          id = null;
        }
        return [key, id];
      }),
    );
    for (const [key] of todo) inflight.delete(key);
    const target = currentView;
    if (!target) return;
    const latest = WIKI_LINK_KEY.getState(target.state);
    if (!latest) return;
    const entries = results.filter(([key, id]) => latest.resolved.get(key) !== id);
    if (entries.length === 0) return;
    target.dispatch(
      target.state.tr.setMeta(WIKI_LINK_KEY, { kind: 'resolved', entries } satisfies WikiLinkMeta),
    );
  }

  function schedule(force = false): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const activeView = currentView;
    // Link-free documents never arm a timer, so ordinary typing pays nothing.
    if (!activeView || uniqueTargets(activeView.state.doc).size === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void lookupMissing(force);
    }, debounceMs);
  }

  function onWindowFocus(): void {
    schedule(true);
  }

  function decorationsFor(state: EditorState): DecorationSet {
    const ps = WIKI_LINK_KEY.getState(state);
    if (!ps) return DecorationSet.empty;
    if (cache && cache.doc === state.doc && cache.resolved === ps.resolved) {
      return cache.set;
    }
    const set = buildWikiLinkDecorations(state.doc, ps.resolved);
    cache = { doc: state.doc, resolved: ps.resolved, set };
    return set;
  }

  const key = WIKI_LINK_KEY;

  return new Plugin<WikiLinkState>({
    key,
    state: {
      init: () => ({ resolved: new Map<string, number | null>() }),
      apply(tr: Transaction, prev: WikiLinkState): WikiLinkState {
        const meta = tr.getMeta(key) as WikiLinkMeta | undefined;
        if (!meta) return prev;
        if (meta.entries.length === 0) return prev;
        const next = new Map(prev.resolved);
        for (const [title, id] of meta.entries) {
          next.set(title, id);
        }
        return { resolved: next };
      },
    },
    props: {
      decorations(state) {
        return decorationsFor(state);
      },
      handleClick(view, pos, event) {
        const mouse = event as MouseEvent;
        if (mouse && mouse.altKey) return false;
        const hit = wikiLinkAt(view.state, pos);
        if (!hit) return false;
        // Resolved navigates; unresolved / still-resolving keeps the caret.
        return openResolved(view, hit);
      },
      handleDOMEvents: {
        // ProseMirror's `handleClick` is not invoked for every plain click
        // (current versions only run it when the pointer-down started inside
        // an existing selection), so the decorated span itself is the reliable
        // click target. Alt-click and drag selections fall through to the
        // editor so the link text stays editable.
        click(view, event) {
          return clickFromEvent(view, event as MouseEvent);
        },
      },
    },
    view(view) {
      currentView = view;
      schedule(false);
      focusTarget = typeof window !== 'undefined' ? window : null;
      focusTarget?.addEventListener('focus', onWindowFocus);
      return {
        update(nextView: EditorView, prevState: EditorState) {
          currentView = nextView;
          if (nextView.state.doc !== prevState.doc) {
            schedule(false);
          }
        },
        destroy() {
          currentView = null;
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          focusTarget?.removeEventListener('focus', onWindowFocus);
          focusTarget = null;
          cache = null;
        },
      };
    },
  });
}
