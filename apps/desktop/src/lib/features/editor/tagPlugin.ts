/**
 * Inline `#tag` autocomplete for the rich editor (N79).
 *
 * Tags live in the note body as plain `#tag` / `#parent/child` text; the save
 * path (`crates/znotes-core`) turns them into real tag assignments. This module
 * adds the missing authoring affordance: typing `#` opens a popup of the tags
 * already defined in the vault (the same catalogue `TagsPanel` renders) and
 * Enter inserts `#tag `.
 *
 * It is deliberately layered the same way as `linkPlugin.ts` (N76), and reuses
 * that module's shared pieces — the `CompletionTarget` shape, the
 * `suggestionKeyAction` key map and the debounce constant — so the two popups
 * behave identically. Only the trigger scan (`#` instead of `[[`) and the
 * candidate source differ. The plugin renders nothing: `Editor.svelte`
 * subscribes to `TagSuggestionState` snapshots and draws the popup itself.
 *
 * Loaded with `import()` from `Editor.svelte`, so its code (and the tags API it
 * pulls in) stays out of the editor's first mount path.
 */
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import type { TagEntryDto } from '../../ipc/bindings';
import { tagsApi, type TagsApi } from '../tags/tagsApi';
import {
  DEFAULT_DEBOUNCE_MS,
  suggestionKeyAction,
  type CompletionTarget,
} from './linkPlugin';

/** Placeholder emitted for inline leaf nodes so offsets stay 1:1 with positions. */
const LEAF_PLACEHOLDER = '￼';

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                                */
/* -------------------------------------------------------------------------- */

/** Whether `ch` may appear inside an inline tag body (letters/digits/CJK/_//). */
export function isTagBodyChar(ch: string): boolean {
  return ch === '_' || ch === '/' || /[\p{L}\p{N}]/u.test(ch);
}

/** True when the caret sits inside an inline `code` mark (tags are literal there). */
function caretInInlineCode(state: EditorState): boolean {
  const marks = state.storedMarks ?? state.selection.$from.marks();
  return marks.some((mark) => mark.type.name === 'code');
}

/**
 * Locate the open `#query` fragment around a collapsed caret, in absolute doc
 * positions, or `null`.
 *
 * Mirrors the recognition rules of `extract_inline_tags` so the popup only
 * appears where the saved body would actually produce a tag: the `#` must start
 * the textblock or follow whitespace, the query is a run of body characters,
 * and code blocks / inline code are excluded.
 */
export function tagCompletionTargetAt(state: EditorState): CompletionTarget | null {
  const { selection } = state;
  if (!selection.empty) {
    return null;
  }
  const $from = selection.$from;
  const parent = $from.parent;
  if (!parent.isTextblock || parent.type.name === 'code_block') {
    return null;
  }
  if (caretInInlineCode(state)) {
    return null;
  }
  const before = parent.textBetween(0, $from.parentOffset, '\n', LEAF_PLACEHOLDER);
  const chars = Array.from(before);
  let hash = -1;
  for (let index = chars.length - 1; index >= 0; index -= 1) {
    const ch = chars[index];
    if (isTagBodyChar(ch)) continue;
    if (ch === '#') hash = index;
    break;
  }
  if (hash === -1) {
    return null;
  }
  if (hash > 0 && !/\s/.test(chars[hash - 1])) {
    return null;
  }
  const query = chars.slice(hash + 1).join('');
  return { from: $from.start() + hash, to: $from.pos, query };
}

/**
 * Rank the tag catalogue against the typed `query`.
 *
 * Exact names win, then name prefixes, then path prefixes, then substring hits;
 * ties fall back to path order so the list is stable. An empty query keeps the
 * catalogue order (which the backend returns depth-first).
 */
export function filterTagCompletions(entries: TagEntryDto[], query: string): TagEntryDto[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) {
    return entries.slice();
  }
  const rank = (entry: TagEntryDto): number => {
    const name = entry.name.toLowerCase();
    const path = entry.path.toLowerCase();
    if (name === needle) return 0;
    if (name.startsWith(needle)) return 1;
    if (path.startsWith(needle)) return 2;
    if (name.includes(needle)) return 3;
    if (path.includes(needle)) return 4;
    return -1;
  };
  return entries
    .map((entry) => ({ entry, score: rank(entry) }))
    .filter((item) => item.score >= 0)
    .sort((a, b) => a.score - b.score || a.entry.path.localeCompare(b.entry.path))
    .map((item) => item.entry);
}

/**
 * One transaction that replaces the open `#query` with `#path ` (trailing space
 * so the next word starts cleanly) and parks the caret after it. A single doc
 * change keeps the insert as one undo step.
 */
export function tagCompletionTransaction(
  state: EditorState,
  target: CompletionTarget,
  path: string,
): Transaction {
  const label = `#${path} `;
  const tr = state.tr.insertText(label, target.from, target.to);
  tr.setSelection(TextSelection.create(tr.doc, target.from + label.length));
  return tr;
}

/* -------------------------------------------------------------------------- */
/* ProseMirror plugin                                                          */
/* -------------------------------------------------------------------------- */

/** Popup view model the editor renders; `open` implies `items.length > 0`. */
export interface TagSuggestionState {
  open: boolean;
  items: TagEntryDto[];
  active: number;
  /** Client coordinates of the `#` fragment (for `position: fixed`). */
  anchor: { left: number; top: number; bottom: number } | null;
}

const EMPTY_ITEMS: TagEntryDto[] = [];
const EMPTY_SNAPSHOT: TagSuggestionState = {
  open: false,
  items: EMPTY_ITEMS,
  active: 0,
  anchor: null,
};

/** Plugin state: the trigger, the cached catalogue and the race token. */
interface TagPluginState {
  target: CompletionTarget | null;
  /** Every defined tag, fetched once and reused across queries. */
  all: TagEntryDto[];
  items: TagEntryDto[];
  active: number;
  /** Bumped on every trigger change / dismissal; stale responses are dropped. */
  seq: number;
  /** Whether the catalogue has been fetched at least once. */
  loaded: boolean;
  /** `from:query` the user dismissed with Esc (reopens when the query moves). */
  suppressed: string | null;
}

type TagMeta =
  | { kind: 'catalogue'; seq: number; items: TagEntryDto[] }
  | { kind: 'active'; active: number }
  | { kind: 'close' };

/** Options for `createTagPlugin`. */
export interface TagPluginOptions {
  /** Vault index database path; the plugin stays inert without one. */
  dbPath: string;
  /** Backend accessor; defaults to the real Tauri commands. */
  api?: Pick<TagsApi, 'listTags'>;
  /** Debounce before the catalogue is fetched. */
  debounceMs?: number;
  /** Called with every new popup snapshot (assign to Svelte state). */
  onChange?: (state: TagSuggestionState) => void;
  /** Called after a completion was inserted. */
  onAccept?: (item: TagEntryDto) => void;
}

/** Handle the editor keeps for the popup. */
export interface TagCompletionController {
  /** Install this in the editor state (before the keymap plugin). */
  plugin: Plugin<TagPluginState>;
  /** Latest snapshot (mostly for tests). */
  snapshot(): TagSuggestionState;
  /** Insert `items[index]`; returns whether the popup had that item. */
  accept(index: number): boolean;
  /** Dismiss the popup, if open. */
  close(): boolean;
}

function targetKey(target: CompletionTarget): string {
  return `${target.from}:${target.query}`;
}

function sameSnapshot(a: TagSuggestionState, b: TagSuggestionState): boolean {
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
 * Build the `#tag` autocomplete plugin.
 *
 * The full tag catalogue is fetched once per editor session (debounced) and
 * cached; typing more of the query merely re-filters that cache, so candidates
 * appear without a request per keystroke. A sequence token drops any response
 * for a query that has since changed. The plugin never touches the document
 * until a completion is accepted.
 */
export function createTagPlugin(options: TagPluginOptions): TagCompletionController {
  const { dbPath, api = tagsApi, debounceMs = DEFAULT_DEBOUNCE_MS, onChange, onAccept } = options;

  const key = new PluginKey<TagPluginState>('znotes-inline-tag');
  let view: EditorView | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let current: TagSuggestionState = EMPTY_SNAPSHOT;

  // IME tracking, aligned with `linkPlugin.ts` / `components/Dialog.svelte`.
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
    let anchor: TagSuggestionState['anchor'] = null;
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
    const next: TagSuggestionState = {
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

  /** Debounced catalogue fetch; `seq` guards against a stale response. */
  function scheduleLoad(seq: number): void {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void api
        .listTags(dbPath)
        .then((items) => {
          const target = view;
          if (!target) return;
          target.dispatch(
            target.state.tr.setMeta(key, { kind: 'catalogue', seq, items } satisfies TagMeta),
          );
        })
        .catch(() => {
          const target = view;
          if (!target) return;
          target.dispatch(
            target.state.tr.setMeta(key, { kind: 'catalogue', seq, items: [] } satisfies TagMeta),
          );
        });
    }, debounceMs);
  }

  function acceptItem(target: EditorView, item: TagEntryDto | undefined): boolean {
    if (!item) {
      return false;
    }
    const ps = key.getState(target.state);
    if (!ps?.target) {
      return false;
    }
    target.dispatch(tagCompletionTransaction(target.state, ps.target, item.path));
    onAccept?.(item);
    target.focus();
    return true;
  }

  const plugin = new Plugin<TagPluginState>({
    key,
    state: {
      init: () => ({ target: null, all: [], items: [], active: 0, seq: 0, loaded: false, suppressed: null }),
      apply(tr: Transaction, prev: TagPluginState, _old, next: EditorState) {
        const meta = tr.getMeta(key) as TagMeta | undefined;
        if (meta) {
          if (meta.kind === 'catalogue') {
            // A response for an older query than the current one is dropped.
            if (meta.seq !== prev.seq) return prev;
            const query = prev.target?.query ?? '';
            return {
              ...prev,
              all: meta.items,
              items: filterTagCompletions(meta.items, query),
              active: 0,
              loaded: true,
            };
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

        const target = tagCompletionTargetAt(next);
        if (!target) {
          if (prev.target === null && prev.items.length === 0 && prev.suppressed === null) {
            return prev;
          }
          return { ...prev, target: null, items: [], active: 0, seq: prev.seq + 1, suppressed: null };
        }

        const nextKey = targetKey(target);
        if (prev.target && targetKey(prev.target) === nextKey) {
          return prev;
        }
        if (prev.suppressed === nextKey) {
          // Esc was pressed for this exact query; stay closed until it changes.
          return { ...prev, target, items: [], active: 0, suppressed: nextKey };
        }
        // The catalogue is already cached: refilter in place (same trigger
        // location with a longer query, or a fresh one elsewhere).
        if (prev.loaded) {
          return {
            ...prev,
            target,
            items: filterTagCompletions(prev.all, target.query),
            active: 0,
            suppressed: null,
          };
        }
        const seq = prev.seq + 1;
        scheduleLoad(seq);
        return { ...prev, target, items: [], active: 0, seq, suppressed: null };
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
        if (event.isComposing || event.keyCode === 229) return false;
        const ps = key.getState(target.state);
        if (!ps || ps.items.length === 0) return false;
        const action = suggestionKeyAction(event.key, true);
        if (!action) return false;
        if (compositionGraceActive()) {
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
          target.dispatch(target.state.tr.setMeta(key, { kind: 'close' } satisfies TagMeta));
        } else {
          target.dispatch(
            target.state.tr.setMeta(key, {
              kind: 'active',
              active: ps.active + (action === 'next' ? 1 : -1),
            } satisfies TagMeta),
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
      target.dispatch(target.state.tr.setMeta(key, { kind: 'close' } satisfies TagMeta));
      return true;
    },
  };
}
