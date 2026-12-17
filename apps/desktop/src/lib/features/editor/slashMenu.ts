/**
 * `/` slash menu for the rich editor (N95).
 *
 * Typing `/` at the start of an empty paragraph (or line) opens a command menu;
 * continuing to type filters it, ↑/↓ move, Enter runs, Esc dismisses. The menu
 * mirrors the toolbar's actions in one keyboard-first surface and shares the
 * same token styling, so it lines up with the text's left edge.
 *
 * Layout mirrors `linkPlugin` / `tagPlugin`: pure helpers (target detection,
 * filtering, execution) are unit-tested without a DOM, and `createSlashMenu`
 * wraps them in a ProseMirror plugin whose only job is key handling and
 * snapshot publishing — the editor draws the list itself.
 *
 * Nothing here is copied from any other editor; it is built on our own schema
 * and commands.
 */
import type { IconName } from '../../design/icon/icons';
import type { Node as PMNode, ResolvedPos } from 'prosemirror-model';
import {
  Plugin,
  PluginKey,
  type EditorState,
  type Transaction,
} from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import { buildBlockTransform, type BlockTarget } from './blockTransform';
import { findTableContext } from './commands/table';
import { markStructuralMotion } from './motionMeta';
import {
  TABLE_ALIGN_OPTIONS,
  TEXT_ALIGN_OPTIONS,
  normalizeCellAlign,
  normalizeTextAlign,
  normalizeValign,
  type AlignCommandId,
  type TableAlignCommandId,
  type TableValign,
  type TextAlign,
} from './alignment';

/** Identity of a slash-menu command. */
export type SlashItemId =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'code'
  | 'quote'
  | 'callout'
  | 'details'
  | 'math-block'
  | 'math-inline'
  | 'table'
  | 'hr'
  | 'link'
  | 'image'
  | 'attachment'
  | AlignCommandId
  | TableAlignCommandId;

/** One menu entry. */
export interface SlashItem {
  id: SlashItemId;
  label: string;
  /** Extra search terms (English + pinyin-ish) so filtering is forgiving. */
  keywords: readonly string[];
  icon: IconName;
  /**
   * A block target reshapes the paragraph; `link` / `image` / `attachment` hand
   * off to the host (its dialog / file picker); `align` removes the `/query`
   * and aligns the current paragraph/heading or table cell.
   */
  kind: 'block' | 'link' | 'image' | 'attachment' | 'align';
  /** Present only for `kind === 'block'`. */
  target?: BlockTarget;
  /** Present only for `kind === 'align'` text alignment entries. */
  textAlign?: TextAlign;
  /** Present only for `kind === 'align'` table-cell alignment entries. */
  tableAlign?: { align: TextAlign; valign: TableValign };
}

/** Base block/host entries, in display order (before alignment entries). */
const BASE_SLASH_ITEMS: readonly SlashItem[] = [
  { id: 'h1', label: '标题 1', keywords: ['h1', 'heading', 'title', 'biaoti'], icon: 'h1', kind: 'block', target: 'h1' },
  { id: 'h2', label: '标题 2', keywords: ['h2', 'heading', 'title', 'biaoti'], icon: 'h2', kind: 'block', target: 'h2' },
  { id: 'h3', label: '标题 3', keywords: ['h3', 'heading', 'title', 'biaoti'], icon: 'h3', kind: 'block', target: 'h3' },
  { id: 'h4', label: '标题 4', keywords: ['h4', 'heading', 'title', 'biaoti'], icon: 'h4', kind: 'block', target: 'h4' },
  { id: 'h5', label: '标题 5', keywords: ['h5', 'heading', 'title', 'biaoti'], icon: 'h5', kind: 'block', target: 'h5' },
  { id: 'h6', label: '标题 6', keywords: ['h6', 'heading', 'title', 'biaoti'], icon: 'h6', kind: 'block', target: 'h6' },
  { id: 'bullet', label: '无序列表', keywords: ['bullet', 'list', 'ul', 'wuxu'], icon: 'bullet', kind: 'block', target: 'bullet' },
  { id: 'ordered', label: '有序列表', keywords: ['ordered', 'list', 'ol', 'number', 'youxu'], icon: 'ordered', kind: 'block', target: 'ordered' },
  { id: 'task', label: '任务列表', keywords: ['task', 'todo', 'check', 'renwu'], icon: 'task', kind: 'block', target: 'task' },
  { id: 'code', label: '代码块', keywords: ['code', 'codeblock', 'daima'], icon: 'codeblock', kind: 'block', target: 'code' },
  { id: 'quote', label: '引用', keywords: ['quote', 'blockquote', 'yinyong'], icon: 'quote', kind: 'block', target: 'quote' },
  { id: 'callout', label: '提示框', keywords: ['callout', 'info', 'tishi', 'tishikuang', '提示框', '信息框'], icon: 'callout', kind: 'block', target: 'callout' },
  { id: 'details', label: '折叠块', keywords: ['details', 'toggle', 'zhedie', '折叠', '折叠块', '收起'], icon: 'details-toggle', kind: 'block', target: 'details' },
  { id: 'math-block', label: '公式块', keywords: ['math', 'latex', 'formula', 'equation', 'gongshi', '公式', '公式块'], icon: 'math-block', kind: 'block', target: 'math-block' },
  { id: 'math-inline', label: '行内公式', keywords: ['math', 'latex', 'inline', 'formula', 'gongshi', '公式', '行内公式'], icon: 'math-inline', kind: 'block', target: 'math-inline' },
  { id: 'table', label: '表格', keywords: ['table', 'biaoge'], icon: 'table', kind: 'block', target: 'table' },
  { id: 'hr', label: '分割线', keywords: ['hr', 'divider', 'rule', 'fengexian'], icon: 'hr', kind: 'block', target: 'hr' },
  { id: 'link', label: '链接', keywords: ['link', 'url', 'lianjie'], icon: 'link', kind: 'link' },
  { id: 'image', label: '图片', keywords: ['image', 'picture', 'img', 'photo', 'tupian', '图片'], icon: 'image', kind: 'image' },
  { id: 'attachment', label: '附件', keywords: ['attachment', 'file', 'upload', 'fujian'], icon: 'attachment', kind: 'attachment' },
];

/** Slash entries for body-text alignment (3 options, used outside tables). */
export const TEXT_ALIGN_SLASH_ITEMS: readonly SlashItem[] = TEXT_ALIGN_OPTIONS.map((option) => ({
  id: option.id,
  label: option.align === 'left' ? '左对齐' : option.align === 'center' ? '居中' : '右对齐',
  keywords: [
    'align',
    'alignment',
    'duiqi',
    option.align,
    option.align === 'left' ? 'zuoduiqi' : option.align === 'center' ? 'juzhong' : 'youduiqi',
    option.label,
    '对齐',
    '段落对齐',
  ],
  icon: option.icon,
  kind: 'align',
  textAlign: option.align,
}));

/** Slash entries for table-cell alignment (9 options, used inside a table). */
export const TABLE_ALIGN_SLASH_ITEMS: readonly SlashItem[] = TABLE_ALIGN_OPTIONS.map((option) => ({
  id: option.id,
  label: option.label,
  keywords: [
    'align',
    'alignment',
    'table',
    'cell',
    'biaoge',
    'duiqi',
    '对齐',
    '表格对齐',
    option.align,
    option.valign,
    option.label,
    option.title,
  ],
  icon: option.icon,
  kind: 'align',
  tableAlign: { align: option.align, valign: option.valign },
}));

// Insert the alignment entries before the two host entries (link /
// attachment). `SLASH_ITEMS` is the non-table menu; inside a table cell the
// menu swaps the 3 text alignments for the 9 cell alignments.
const HOST_TAIL = [{ id: 'link' as const }, { id: 'image' as const }, { id: 'attachment' as const }];
const BASE_ITEMS: readonly SlashItem[] = BASE_SLASH_ITEMS.filter(
  (item) => item.id !== 'link' && item.id !== 'image' && item.id !== 'attachment',
);
const HOST_ITEMS: readonly SlashItem[] = BASE_SLASH_ITEMS.filter((item) =>
  HOST_TAIL.some((tail) => tail.id === item.id),
);

/** The non-table menu, in display order (base + 3 text alignments). */
export const SLASH_ITEMS: readonly SlashItem[] = [
  ...BASE_ITEMS,
  ...TEXT_ALIGN_SLASH_ITEMS,
  ...HOST_ITEMS,
];

/** All slash entries for the table-cell menu (base + 9 cell alignments). */
export const TABLE_SLASH_ITEMS: readonly SlashItem[] = [
  ...BASE_ITEMS,
  ...TABLE_ALIGN_SLASH_ITEMS,
  ...HOST_ITEMS,
];

/** Every slash entry regardless of context (for id lookups). */
const EVERY_SLASH_ITEM: readonly SlashItem[] = [...SLASH_ITEMS, ...TABLE_ALIGN_SLASH_ITEMS];

/** The open `/query` fragment around the caret, in absolute doc positions. */
export interface SlashTarget {
  /** Position of the `/` (start of the paragraph content). */
  from: number;
  /** Caret position (end of the query). */
  to: number;
  /** Text typed after `/`, without the slash. */
  query: string;
}

/**
 * Detect an active slash trigger at a collapsed caret.
 *
 * Requires: a caret at the end of a paragraph whose whole content is `/` plus a
 * space-free query. Anything else (mid-sentence slash, text after the caret, a
 * code block) is not a trigger.
 */
export function slashTargetAt(state: EditorState): SlashTarget | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const $from = selection.$from;
  const parent = $from.parent;
  // Paragraphs and headings can be reshaped by the block entries. A paragraph
  // that IS a list / task item can't be replaced by a non-paragraph block
  // (their schema requires a leading paragraph), so don't offer a dead menu
  // there; headings, blockquotes and table cells all accept the transforms.
  const isParagraph = parent.type.name === 'paragraph';
  const isHeading = parent.type.name === 'heading';
  if (!parent.isTextblock || (!isParagraph && !isHeading)) return null;
  if (isParagraph) {
    const container = $from.depth >= 2 ? $from.node($from.depth - 1) : null;
    if (container && (container.type.name === 'list_item' || container.type.name === 'task_item')) {
      return null;
    }
  }
  if ($from.parentOffset !== parent.content.size) return null;
  const before = parent.textBetween(0, $from.parentOffset, '\n', '￼');
  if (!before.startsWith('/')) return null;
  const query = before.slice(1);
  if (/\s/.test(query)) return null;
  return { from: $from.start(), to: $from.pos, query };
}

/** Context that decides which alignment entries the slash menu offers. */
export interface SlashFilterContext {
  /** True when the caret is inside a table cell (offers the 9 cell alignments). */
  inTable?: boolean;
}

/** All entries available in the given editing context. */
export function slashItemsFor(context: SlashFilterContext = {}): readonly SlashItem[] {
  return context.inTable === true ? TABLE_SLASH_ITEMS : SLASH_ITEMS;
}

/** Filter menu entries by a query (case-insensitive substring of label or keywords). */
export function filterSlashItems(
  query: string,
  context: SlashFilterContext = {},
): readonly SlashItem[] {
  const source = slashItemsFor(context);
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return source;
  return source.filter(
    (item) =>
      item.label.toLowerCase().includes(needle) ||
      item.id.includes(needle) ||
      item.keywords.some((k) => k.toLowerCase().includes(needle)),
  );
}

/** Host hooks for the two entries that are not pure block transforms. */
export interface SlashHostHooks {
  /** Open the insert-link dialog (the `/query` has already been removed). */
  onLink?: () => void;
  /** Open the image picker (the `/query` has already been removed). */
  onImage?: () => void;
  /** Open the attachment picker (the `/query` has already been removed). */
  onAttachment?: () => void;
}

/** The table cell / header containing the selection start, if any. */
function enclosingCell($from: ResolvedPos): { pos: number; node: PMNode } | null {
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const node = $from.node(depth);
    if (node.type.name === 'table_cell' || node.type.name === 'table_header') {
      return { pos: $from.before(depth), node };
    }
  }
  return null;
}

/**
 * Remove the `/query` fragment and run one menu entry.
 *
 * Block entries reshape the paragraph in a single transaction; alignment
 * entries drop the fragment and set the block's or cell's alignment attrs;
 * link / attachment remove the fragment, then hand off to the host. Returns
 * whether it ran.
 */
export function applySlashItem(
  id: SlashItemId,
  state: EditorState,
  dispatch: (tr: Transaction) => void,
  hooks: SlashHostHooks = {},
): boolean {
  const target = slashTargetAt(state);
  if (!target) return false;
  const item = EVERY_SLASH_ITEM.find((entry) => entry.id === id);
  if (!item) return false;

  if (item.kind === 'block' && item.target) {
    const tr = buildBlockTransform(state, target.from, target.to, item.target, state.schema);
    if (!tr) return false;
    dispatch(tr);
    return true;
  }

  if (item.kind === 'align') {
    const $from = state.selection.$from;
    const tr = state.tr.delete(target.from, target.to);
    if (item.tableAlign) {
      const cell = enclosingCell($from);
      if (!cell) return false;
      tr.setNodeMarkup(cell.pos, undefined, {
        ...cell.node.attrs,
        align: normalizeCellAlign(item.tableAlign.align),
        valign: normalizeValign(item.tableAlign.valign),
      });
      dispatch(tr);
      return true;
    }
    if (item.textAlign) {
      const cell = enclosingCell($from);
      if (cell) {
        // A text-align entry used from a table cell aligns the cell
        // horizontally and keeps its vertical alignment.
        tr.setNodeMarkup(cell.pos, undefined, {
          ...cell.node.attrs,
          align: normalizeCellAlign(item.textAlign),
        });
        markStructuralMotion(tr, 'align');
        dispatch(tr);
        return true;
      }
      const parent = $from.parent;
      if (parent.type.name !== 'paragraph' && parent.type.name !== 'heading') return false;
      tr.setNodeMarkup($from.before($from.depth), undefined, {
        ...parent.attrs,
        align: normalizeTextAlign(item.textAlign),
      });
      markStructuralMotion(tr, 'align');
      dispatch(tr);
      return true;
    }
    return false;
  }

  // link / image / attachment: drop the `/query` then let the host act.
  dispatch(state.tr.delete(target.from, target.to));
  if (item.kind === 'link') hooks.onLink?.();
  else if (item.kind === 'image') hooks.onImage?.();
  else hooks.onAttachment?.();
  return true;
}

/* -------------------------------------------------------------------------- */
/* ProseMirror plugin                                                          */
/* -------------------------------------------------------------------------- */

/** Snapshot the editor renders. `open` implies `items.length > 0`. */
export interface SlashSuggestionState {
  open: boolean;
  query: string;
  items: readonly SlashItem[];
  active: number;
  /** Client coordinates of the `/` (for `position: fixed`). */
  anchor: { left: number; top: number; bottom: number } | null;
}

const EMPTY_ITEMS: readonly SlashItem[] = [];
const EMPTY_SNAPSHOT: SlashSuggestionState = {
  open: false,
  query: '',
  items: EMPTY_ITEMS,
  active: 0,
  anchor: null,
};

interface SlashPluginState {
  target: SlashTarget | null;
  query: string;
  items: readonly SlashItem[];
  active: number;
  /** `from:query` dismissed with Esc; stays closed until the query moves. */
  suppressed: string | null;
}

type SlashMeta = { kind: 'active'; active: number } | { kind: 'close' };

export interface SlashMenuOptions {
  onChange?: (state: SlashSuggestionState) => void;
  hooks?: SlashHostHooks;
}

export interface SlashMenuController {
  plugin: Plugin<SlashPluginState>;
  snapshot(): SlashSuggestionState;
  /** Run `items[index]`; returns whether it ran. */
  accept(index: number): boolean;
  /** Move the highlight by `delta` (wraps). */
  move(delta: number): void;
  /** Dismiss the menu, if open. */
  close(): boolean;
}

function key(target: SlashTarget): string {
  return `${target.from}:${target.query}`;
}

function sameSnapshot(a: SlashSuggestionState, b: SlashSuggestionState): boolean {
  if (a.open !== b.open || a.active !== b.active || a.items !== b.items || a.query !== b.query) {
    return false;
  }
  if (a.anchor === null || b.anchor === null) return a.anchor === b.anchor;
  return a.anchor.left === b.anchor.left && a.anchor.top === b.anchor.top && a.anchor.bottom === b.anchor.bottom;
}

export function createSlashMenu(options: SlashMenuOptions = {}): SlashMenuController {
  const keyName = new PluginKey<SlashPluginState>('znotes-slash-menu');
  let view: EditorView | null = null;
  let current: SlashSuggestionState = EMPTY_SNAPSHOT;
  let composing = false;

  function publish(target: EditorView | null): void {
    const ps = target ? keyName.getState(target.state) : undefined;
    const open = Boolean(ps?.target && ps.items.length > 0);
    let anchor: SlashSuggestionState['anchor'] = null;
    if (open && target && ps?.target) {
      try {
        const at = target.coordsAtPos(ps.target.from);
        anchor = { left: at.left, top: at.top, bottom: at.bottom };
      } catch {
        anchor = null;
      }
    }
    const next: SlashSuggestionState = {
      open,
      query: open && ps ? ps.query : '',
      items: open && ps ? ps.items : EMPTY_ITEMS,
      active: open && ps ? ps.active : 0,
      anchor,
    };
    if (sameSnapshot(current, next)) return;
    current = next;
    options.onChange?.(next);
  }

  function run(target: EditorView, index: number): boolean {
    const ps = keyName.getState(target.state);
    const item = ps?.items[index];
    if (!item) return false;
    return applySlashItem(item.id, target.state, (tr) => target.dispatch(tr), options.hooks);
  }

  const plugin = new Plugin<SlashPluginState>({
    key: keyName,
    state: {
      init: () => ({ target: null, query: '', items: EMPTY_ITEMS, active: 0, suppressed: null }),
      apply(tr: Transaction, prev: SlashPluginState, _old, next: EditorState): SlashPluginState {
        const meta = tr.getMeta(keyName) as SlashMeta | undefined;
        if (meta) {
          if (meta.kind === 'close') {
            const target = slashTargetAt(next);
            return { ...prev, items: EMPTY_ITEMS, active: 0, suppressed: target ? key(target) : null };
          }
          // active
          if (prev.items.length === 0) return prev;
          const wrapped = ((meta.active % prev.items.length) + prev.items.length) % prev.items.length;
          return wrapped === prev.active ? prev : { ...prev, active: wrapped };
        }

        const target = slashTargetAt(next);
        if (!target) {
          if (prev.target === null && prev.items.length === 0 && prev.suppressed === null) return prev;
          return { target: null, query: '', items: EMPTY_ITEMS, active: 0, suppressed: null };
        }

        const nextKey = key(target);
        if (prev.target && key(prev.target) === nextKey) return prev;
        if (prev.suppressed === nextKey) {
          return { target, query: target.query, items: EMPTY_ITEMS, active: 0, suppressed: nextKey };
        }
        const items = filterSlashItems(target.query, {
          inTable: findTableContext(next) !== null,
        });
        return {
          target,
          query: target.query,
          items,
          active: 0,
          suppressed: items.length === 0 ? null : prev.suppressed,
        };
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
          return false;
        },
      },
      handleKeyDown(target: EditorView, event: KeyboardEvent): boolean {
        if (event.isComposing || event.keyCode === 229 || composing) return false;
        const ps = keyName.getState(target.state);
        if (!ps || ps.items.length === 0) return false;
        switch (event.key) {
          case 'ArrowDown':
          case 'ArrowUp': {
            event.preventDefault();
            const delta = event.key === 'ArrowDown' ? 1 : -1;
            target.dispatch(
              target.state.tr.setMeta(keyName, {
                kind: 'active',
                active: ps.active + delta,
              } satisfies SlashMeta),
            );
            return true;
          }
          case 'Enter':
          case 'Tab': {
            if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
            event.preventDefault();
            run(target, ps.active);
            return true;
          }
          case 'Escape': {
            event.preventDefault();
            target.dispatch(target.state.tr.setMeta(keyName, { kind: 'close' } satisfies SlashMeta));
            return true;
          }
          default:
            return false;
        }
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
          if (current.open) {
            current = EMPTY_SNAPSHOT;
            options.onChange?.(current);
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
      return run(target, index);
    },
    move(delta: number): void {
      const target = view;
      if (!target) return;
      const ps = keyName.getState(target.state);
      if (!ps || ps.items.length === 0) return;
      target.dispatch(target.state.tr.setMeta(keyName, { kind: 'active', active: ps.active + delta } satisfies SlashMeta));
    },
    close(): boolean {
      const target = view;
      if (!target) return false;
      const ps = keyName.getState(target.state);
      if (!ps || ps.items.length === 0) return false;
      target.dispatch(target.state.tr.setMeta(keyName, { kind: 'close' } satisfies SlashMeta));
      return true;
    },
  };
}
