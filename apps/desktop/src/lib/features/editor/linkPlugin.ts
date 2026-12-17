/**
 * Wiki-link autocomplete and hover-preview helpers for the rich editor (N76).
 *
 * Wiki links live in the editor document as plain `[[Title]]` text — the
 * Markdown <-> editor bridge (`md/toEditor.ts`) keeps them as text, so nothing
 * here creates a `link` mark (those are reserved for URL links and would be
 * serialized as `[text](url)`).
 *
 * Layout:
 *   * pure string / ProseMirror helpers (`completionTargetAt`,
 *     `completionTransaction`, `wikiLinkSpan`, `wikiLinkAt`, …) — directly
 *     unit-tested, no plugin or DOM involved;
 *   * `createLinkPlugin` — a ProseMirror plugin that turns the helpers into a
 *     debounced, race-safe suggestion popup. It renders nothing: the editor
 *     subscribes to `LinkSuggestionState` snapshots and draws the popup itself.
 *
 * This module is loaded with `import()` from `Editor.svelte`, so its code (and
 * the links API it pulls in) stays out of the editor's first mount path.
 */
import type { Node as PMNode } from 'prosemirror-model';
import {
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Transaction,
} from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import type { LinkCompletionDto } from '../../ipc/bindings';
import { findLinkTrigger, parseWikiLinkInner, rankCompletions } from '../links/linkLogic';
import { linksApi, type LinksApi } from '../links/linksApi';

/** Placeholder emitted for inline leaf nodes so offsets stay 1:1 with positions. */
const LEAF_PLACEHOLDER = '￼';

/** Default backend page size for the suggestion list. */
export const DEFAULT_SUGGESTION_LIMIT = 8;

/** Keystroke debounce before a candidate request leaves the UI. */
export const DEFAULT_DEBOUNCE_MS = 110;

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                                */
/* -------------------------------------------------------------------------- */

/** The open `[[query` fragment around the caret, in absolute doc positions. */
export interface CompletionTarget {
  /** Position of the opening `[[`. */
  from: number;
  /** Caret position (end of the query). */
  to: number;
  /** Text typed after `[[`, without brackets. */
  query: string;
}

/** Text of a textblock, with every inline leaf counted as one character. */
function textblockOf(node: PMNode): string {
  return node.textBetween(0, node.content.size, '\n', LEAF_PLACEHOLDER);
}

/**
 * Locate the `[[` autocomplete trigger at a collapsed caret.
 *
 * Returns `null` when the selection is not a caret, the caret is not in a text
 * block, the caret sits in a code block (wiki links are literal there), or the
 * fragment is already closed / on another line.
 */
export function completionTargetAt(state: EditorState): CompletionTarget | null {
  const { selection } = state;
  if (!selection.empty) {
    return null;
  }
  const $from = selection.$from;
  const parent = $from.parent;
  if (!parent.isTextblock || parent.type.name === 'code_block') {
    return null;
  }
  const before = parent.textBetween(0, $from.parentOffset, '\n', LEAF_PLACEHOLDER);
  const trigger = findLinkTrigger(before, before.length);
  if (!trigger) {
    return null;
  }
  // `[[[[` (and longer runs): `findLinkTrigger` keeps the last `[[`, but
  // replacing only that would leave the preceding `[[` unclosed. Consume the
  // whole run of openers (a leading `!` embed marker stays outside it).
  let start = trigger.start;
  while (start >= 2 && before.slice(start - 2, start) === '[[') {
    start -= 2;
  }
  return { from: $from.start() + start, to: $from.pos, query: trigger.query };
}

/**
 * Make a candidate title safe to wrap in `[[…]]`.
 *
 * The implementation lives in the dependency-free `features/explorer/linkTitle`
 * module so the "复制链接" menu action shares the exact same rules without
 * pulling this plugin (and its ProseMirror runtime) into the tree/list bundle.
 * Re-exported here because the editor's own insert path is this module's API.
 */
import { sanitizeLinkTitle } from '../explorer/linkTitle';
export { sanitizeLinkTitle };

/**
 * One transaction that replaces the open fragment with `[[title]]` and parks
 * the caret after the closing brackets. A single doc-changing transaction is a
 * single undo step, so the insert sits cleanly in the history.
 */
export function completionTransaction(
  state: EditorState,
  target: CompletionTarget,
  title: string,
): Transaction {
  // Sanitised here as well as at the accept site so every caller (plugin,
  // host code, tests) can never write an unclosed or split `[[…]]` span.
  const label = `[[${sanitizeLinkTitle(title)}]]`;
  // Accepting a completion after a leading `!` creates a live embed atom
  // (the same atom the Markdown conversion produces from `![[…]]`).
  if (
    target.from > 0 &&
    state.schema.nodes.wiki_embed &&
    state.doc.textBetween(target.from - 1, target.from, '\n', '￼') === '!'
  ) {
    const raw = `!${label}`;
    const node = state.schema.nodes.wiki_embed.create({ raw });
    const tr = state.tr.replaceWith(target.from - 1, target.to, node);
    tr.setSelection(TextSelection.create(tr.doc, target.from - 1 + node.nodeSize));
    return tr;
  }
  const tr = state.tr.insertText(label, target.from, target.to);
  tr.setSelection(TextSelection.create(tr.doc, target.from + label.length));
  return tr;
}

/** A `[[…]]` span found in a textblock string. */
export interface WikiLinkSpan {
  /** Raw text between the brackets, e.g. `Title`, `Title|alias`, `Title#h`. */
  inner: string;
  /** Offset of the first `[`. */
  start: number;
  /** Offset just past the closing `]]`. */
  end: number;
}

/**
 * Find the `[[…]]` span whose brackets enclose `offset` on one line.
 *
 * Nested brackets and spans that cross a newline are rejected; the nearest
 * preceding `[[` wins when several candidates exist.
 */
export function wikiLinkSpan(text: string, offset: number): WikiLinkSpan | null {
  let limit = Math.min(offset, text.length);
  while (limit >= 0) {
    const open = text.lastIndexOf('[[', limit);
    if (open === -1) {
      return null;
    }
    if (open + 2 <= offset) {
      const close = text.indexOf(']]', open + 2);
      if (close !== -1 && offset <= close) {
        const inner = text.slice(open + 2, close);
        if (!inner.includes('\n') && !inner.includes('[[') && !inner.includes(']]')) {
          return { inner, start: open, end: close + 2 };
        }
      }
    }
    limit = open - 1;
  }
  return null;
}

/** The note title a bracket payload points at (`alias` and `#heading` dropped). */
export function linkTarget(inner: string): string {
  return parseWikiLinkInner(inner).target;
}

/** A wiki link under a document position. */
export interface WikiLinkHit {
  /** Raw bracket payload. */
  inner: string;
  /** Note title to resolve (`Title` from `[[Title|alias#h]]`). */
  title: string;
  /** Display alias after `|`, or `null`. */
  alias: string | null;
  /** Heading anchor after `#`, or `null`. */
  heading: string | null;
  /** Block id after `#^`, or `null`. */
  block: string | null;
  /** True when written as `![[embed]]`. */
  embed: boolean;
  /** Absolute doc position of the opening `[[`. */
  from: number;
  /** Absolute doc position just past the closing `]]`. */
  to: number;
}

/**
 * Find the wiki link containing a document position, or `null`.
 *
 * The position usually comes from `view.posAtCoords`, so a hit means "the
 * pointer is over a `[[…]]` span". Links inside code blocks or inline code
 * marks are literal text and never match.
 */
export function wikiLinkAt(state: EditorState, pos: number): WikiLinkHit | null {
  const clamped = Math.max(0, Math.min(pos, state.doc.content.size));
  const $pos = state.doc.resolve(clamped);
  const parent = $pos.parent;
  if (!parent.isTextblock || parent.type.name === 'code_block') {
    return null;
  }
  if ($pos.marks().some((mark) => mark.type.name === 'code')) {
    return null;
  }
  const span = wikiLinkSpan(textblockOf(parent), $pos.parentOffset);
  if (!span) {
    return null;
  }
  const parts = parseWikiLinkInner(span.inner);
  if (parts.target.length === 0) {
    return null;
  }
  const start = $pos.start();
  return {
    inner: span.inner,
    title: parts.target,
    alias: parts.alias,
    heading: parts.heading,
    block: parts.block,
    embed: span.start > 0 && textblockOf(parent)[span.start - 1] === '!',
    from: start + span.start,
    to: start + span.end,
  };
}

/** What a suggestion-list key press should do, or `null` when it is not ours. */
export type SuggestionAction = 'next' | 'prev' | 'accept' | 'dismiss' | null;

/** Map a keyboard key to a suggestion action while the popup is open. */
export function suggestionKeyAction(key: string, open: boolean): SuggestionAction {
  if (!open) {
    return null;
  }
  switch (key) {
    case 'ArrowDown':
      return 'next';
    case 'ArrowUp':
      return 'prev';
    case 'Enter':
    case 'Tab':
      return 'accept';
    case 'Escape':
      return 'dismiss';
    default:
      return null;
  }
}

/* -------------------------------------------------------------------------- */
/* ProseMirror plugin                                                          */
/* -------------------------------------------------------------------------- */

/** Popup view model the editor renders; `open` implies `items.length > 0`. */
export interface LinkSuggestionState {
  open: boolean;
  items: LinkCompletionDto[];
  active: number;
  /** Client coordinates of the `[[` fragment (for `position: fixed`). */
  anchor: { left: number; top: number; bottom: number } | null;
}

const EMPTY_ITEMS: LinkCompletionDto[] = [];
const EMPTY_SNAPSHOT: LinkSuggestionState = {
  open: false,
  items: EMPTY_ITEMS,
  active: 0,
  anchor: null,
};

/** Plugin state: the trigger, the last fetched page and the race token. */
export interface LinkPluginState {
  target: CompletionTarget | null;
  items: LinkCompletionDto[];
  active: number;
  /** Bumped on every query change / dismissal; stale responses are dropped. */
  seq: number;
  /** `from:query` the user dismissed with Esc (reopens when the query moves). */
  suppressed: string | null;
}

type LinkMeta =
  | { kind: 'items'; seq: number; items: LinkCompletionDto[] }
  | { kind: 'active'; active: number }
  | { kind: 'close' };

/** Options for `createLinkPlugin`. */
export interface LinkPluginOptions {
  /** Vault index database path; the plugin stays inert without one. */
  dbPath: string;
  /** Backend accessor; defaults to the real Tauri commands. */
  api?: Pick<LinksApi, 'completeLinks'>;
  /** Page size for candidate requests. */
  limit?: number;
  /** Keystroke debounce before a request is sent. */
  debounceMs?: number;
  /** Called with every new popup snapshot (assign to Svelte state). */
  onChange?: (state: LinkSuggestionState) => void;
  /** Called after a completion was inserted. */
  onAccept?: (item: LinkCompletionDto) => void;
}

/** Handle the editor keeps for the popup and hover previews. */
export interface LinkCompletionController {
  /** Install this in the editor state (before the keymap plugin). */
  plugin: Plugin<LinkPluginState>;
  /** Latest snapshot (mostly for tests). */
  snapshot(): LinkSuggestionState;
  /** Insert `items[index]`; returns whether the popup had that item. */
  accept(index: number): boolean;
  /** Dismiss the popup, if open. */
  close(): boolean;
  /** Resolve a wiki-link title to a note id (hover preview), or `null`. */
  resolveTitle(title: string): Promise<number | null>;
}

function targetKey(target: CompletionTarget): string {
  return `${target.from}:${target.query}`;
}

function sameSnapshot(a: LinkSuggestionState, b: LinkSuggestionState): boolean {
  if (a.open !== b.open || a.active !== b.active || a.items !== b.items) {
    return false;
  }
  if (a.anchor === null || b.anchor === null) {
    return a.anchor === b.anchor;
  }
  return (
    a.anchor.left === b.anchor.left &&
    a.anchor.top === b.anchor.top &&
    a.anchor.bottom === b.anchor.bottom
  );
}

/**
 * Build the wiki-link autocomplete plugin.
 *
 * Candidate requests are debounced per keystroke, and every query change bumps
 * a sequence token so a slow response for an older query can never overwrite
 * the list for the current one. The plugin never touches the document until a
 * completion is accepted.
 */
export function createLinkPlugin(options: LinkPluginOptions): LinkCompletionController {
  const {
    dbPath,
    api = linksApi,
    limit = DEFAULT_SUGGESTION_LIMIT,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    onChange,
    onAccept,
  } = options;

  const key = new PluginKey<LinkPluginState>('znotes-wiki-link');
  let view: EditorView | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let current: LinkSuggestionState = EMPTY_SNAPSHOT;
  const resolved = new Map<string, number>();

  // IME tracking, aligned with `components/Dialog.svelte`: WebKit can report the
  // Enter that commits a composition with `isComposing === false`, so Enter is
  // ignored for a short grace period after `compositionend`, and the legacy
  // `keyCode === 229` signal is honoured as well.
  const COMPOSITION_GRACE_MS = 50;
  let composing = false;
  let ignoreKeysUntil = 0;

  function compositionGraceActive(): boolean {
    return composing || Date.now() < ignoreKeysUntil;
  }

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  /** Publish the popup snapshot (only when something visible changed). */
  function publish(target: EditorView | null): void {
    const ps = target ? key.getState(target.state) : undefined;
    const open = Boolean(ps?.target && ps.items.length > 0);
    let anchor: LinkSuggestionState['anchor'] = null;
    if (open && target && ps?.target) {
      try {
        const start = target.coordsAtPos(ps.target.from);
        const end = target.coordsAtPos(ps.target.to);
        anchor = {
          left: Math.min(start.left, end.left),
          top: Math.min(start.top, end.top),
          bottom: end.bottom,
        };
      } catch {
        anchor = null;
      }
    }
    const next: LinkSuggestionState = {
      open,
      items: open && ps ? ps.items : EMPTY_ITEMS,
      active: open && ps ? ps.active : 0,
      anchor,
    };
    if (sameSnapshot(current, next)) {
      return;
    }
    current = next;
    onChange?.(next);
  }

  /** Debounced candidate request; `seq` guards against stale responses. */
  function schedule(query: string, seq: number): void {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void api
        .completeLinks(dbPath, query, limit)
        .then((items) => {
          const target = view;
          if (!target) return;
          target.dispatch(
            target.state.tr.setMeta(key, {
              kind: 'items',
              seq,
              items: rankCompletions(items, query),
            } satisfies LinkMeta),
          );
        })
        .catch(() => {
          const target = view;
          if (!target) return;
          target.dispatch(
            target.state.tr.setMeta(key, { kind: 'items', seq, items: [] } satisfies LinkMeta),
          );
        });
    }, debounceMs);
  }

  function acceptItem(target: EditorView, item: LinkCompletionDto | undefined): boolean {
    if (!item) {
      return false;
    }
    const ps = key.getState(target.state);
    if (!ps?.target) {
      return false;
    }
    // A title made only of brackets / whitespace would insert `[[]]`; refuse it
    // rather than write a link the Markdown scanner can never resolve.
    if (sanitizeLinkTitle(item.title).length === 0) {
      return false;
    }
    // One transaction: the replacement and the caret move undo together.
    target.dispatch(completionTransaction(target.state, ps.target, item.title));
    onAccept?.(item);
    target.focus();
    return true;
  }

  const plugin = new Plugin<LinkPluginState>({
    key,
    state: {
      init: () => ({ target: null, items: [], active: 0, seq: 0, suppressed: null }),
      apply(tr: Transaction, prev: LinkPluginState, _old, next: EditorState) {
        const meta = tr.getMeta(key) as LinkMeta | undefined;
        if (meta) {
          if (meta.kind === 'items') {
            // A response for an older query than the current one is dropped.
            if (meta.seq !== prev.seq) return prev;
            return { ...prev, items: meta.items, active: 0 };
          }
          if (meta.kind === 'active') {
            if (prev.items.length === 0) return prev;
            const wrapped = ((meta.active % prev.items.length) + prev.items.length) % prev.items.length;
            return wrapped === prev.active ? prev : { ...prev, active: wrapped };
          }
          // close: bump the token so an in-flight response cannot reopen it.
          return {
            ...prev,
            items: [],
            active: 0,
            seq: prev.seq + 1,
            suppressed: prev.target ? targetKey(prev.target) : null,
          };
        }

        const target = completionTargetAt(next);
        if (!target) {
          if (prev.target === null && prev.items.length === 0 && prev.suppressed === null) {
            return prev;
          }
          return { target: null, items: [], active: 0, seq: prev.seq + 1, suppressed: null };
        }

        const nextKey = targetKey(target);
        if (prev.target && targetKey(prev.target) === nextKey) {
          return prev;
        }
        if (prev.suppressed === nextKey) {
          // Esc was pressed for this exact query; stay closed until it changes.
          return { target, items: [], active: 0, seq: prev.seq + 1, suppressed: nextKey };
        }
        const seq = prev.seq + 1;
        schedule(target.query, seq);
        return { target, items: [], active: 0, seq, suppressed: null };
      },
    },
    props: {
      handleDOMEvents: {
        compositionstart() {
          composing = true;
          return false;
        },
        compositionend() {
          composing = false;
          ignoreKeysUntil = Date.now() + COMPOSITION_GRACE_MS;
          return false;
        },
      },
      handleKeyDown(target: EditorView, event: KeyboardEvent): boolean {
        // IME candidates (Chinese/Japanese input) own Enter/Escape while
        // composing. `keyCode === 229` is the legacy signal, honoured like
        // `components/Dialog.svelte` does, for webviews that omit isComposing.
        if (event.isComposing || event.keyCode === 229) return false;
        const ps = key.getState(target.state);
        if (!ps || ps.items.length === 0) return false;
        const action = suggestionKeyAction(event.key, true);
        if (!action) return false;
        if (compositionGraceActive()) {
          // WebKit can report the Enter that commits a composition as
          // `isComposing === false`. Swallow our keys for a short grace period
          // so that Enter neither accepts the suggestion nor falls through to
          // the editor (which would insert a newline after the committed text).
          event.preventDefault();
          return true;
        }
        // Enter/Tab with a modifier belongs to the editor (hard break, …).
        if (action === 'accept' && (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)) {
          return false;
        }
        event.preventDefault();
        if (action === 'accept') {
          acceptItem(target, ps.items[ps.active]);
        } else if (action === 'dismiss') {
          target.dispatch(target.state.tr.setMeta(key, { kind: 'close' } satisfies LinkMeta));
        } else {
          target.dispatch(
            target.state.tr.setMeta(key, {
              kind: 'active',
              active: ps.active + (action === 'next' ? 1 : -1),
            } satisfies LinkMeta),
          );
        }
        return true;
      },
    },
    view(target: EditorView) {
      view = target;
      publish(target);
      return {
        update(next: EditorView) {
          view = next;
          publish(next);
        },
        destroy() {
          view = null;
          composing = false;
          ignoreKeysUntil = 0;
          clearTimer();
          if (current.open || current.items.length > 0) {
            current = EMPTY_SNAPSHOT;
            onChange?.(current);
          }
        },
      };
    },
  });

  return {
    plugin,
    snapshot: () => current,
    accept(index: number): boolean {
      const target = view;
      if (!target) return false;
      const ps = key.getState(target.state);
      if (!ps) return false;
      return acceptItem(target, ps.items[index]);
    },
    close(): boolean {
      const target = view;
      if (!target) return false;
      const ps = key.getState(target.state);
      if (!ps || ps.items.length === 0) return false;
      target.dispatch(target.state.tr.setMeta(key, { kind: 'close' } satisfies LinkMeta));
      return true;
    },
    async resolveTitle(title: string): Promise<number | null> {
      const needle = title.trim().toLowerCase();
      if (needle.length === 0) return null;
      const cached = resolved.get(needle);
      if (cached !== undefined) return cached;
      try {
        const items = await api.completeLinks(dbPath, title.trim(), 16);
        const exact = items.find((item) => item.title.trim().toLowerCase() === needle);
        if (!exact) return null;
        resolved.set(needle, exact.note_id);
        return exact.note_id;
      } catch {
        return null;
      }
    },
  };
}
