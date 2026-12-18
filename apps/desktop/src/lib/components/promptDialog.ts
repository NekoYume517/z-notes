// In-app prompt dialogs (N62).
//
// `window.prompt` renders as a native browser input in the desktop webview —
// an OS-looking box titled "localhost:1420 显示" that ignores the design
// tokens, cannot prefill a value portably, and never validates. This module is
// the framework-free model behind `Dialog.svelte`: callers describe the
// question, the component renders it, and everything that can be decided
// without a DOM (defaults, validation, key handling, move targets) lives here
// so it is unit-testable.

import type { TreeEntryDto } from '../ipc/bindings';

/**
 * Text field (names, titles), a choice list (`select`), a colour swatch grid
 * (`swatch` — a palette plus a native custom-colour entry), or a folder tree
 * (`tree` — expandable, indented rows for "move to folder").
 */
export type PromptControl = 'text' | 'select' | 'swatch' | 'tree';

/** One row of a `select` prompt. Values are strings, like native option values. */
export interface PromptOption {
  value: string;
  label: string;
}

/**
 * One row of a folder-tree prompt (`control: 'tree'`).
 *
 * Rows are already in depth-first display order; `depth` drives the indent and
 * `hasChildren` decides whether the expand/collapse chevron is offered. A row
 * with `id: null` is the special "root (top level)" choice (its value is the
 * empty string, matching `parseMoveTarget`); it cannot be collapsed.
 */
export interface FolderTreeNode {
  id: number | null;
  title: string;
  depth: number;
  parentId: number | null;
  hasChildren: boolean;
}

/** An additional text field after the primary one (e.g. link display text). */
export interface PromptFieldConfig {
  label?: string;
  initialValue?: string;
  placeholder?: string;
  /** Optional fields may stay empty; required ones block confirm. */
  optional?: boolean;
}

/** One additional field with every optional setting filled in. */
export interface ResolvedPromptField {
  label: string | null;
  initialValue: string;
  placeholder: string | null;
  optional: boolean;
}

/** What a caller hands to {@link createPromptRequest}. */
export interface PromptDialogConfig {
  /** The question itself, e.g. 「重命名笔记」. Also the dialog's accessible name. */
  title: string;
  /** Field label rendered above the control. */
  label?: string;
  /** Prefilled value; for a `select` it must match one of `options`. */
  initialValue?: string;
  /** The imperative action, e.g. 「重命名」 — never a bare 「确定」. */
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive confirmation: render the confirm button in the danger colour. */
  danger?: boolean;
  placeholder?: string;
  /** Secondary explanation under the field (also exposed via `aria-describedby`). */
  hint?: string;
  /** Present => render a `select`; absent => render a text input. */
  options?: PromptOption[];
  /**
   * Present => render an expandable folder tree instead of a flat select
   * (used by "移动到"). Rows are in depth-first order; `id: null` is the
   * optional root choice (`''` value).
   */
  tree?: FolderTreeNode[];
  /** Extra text fields rendered under the primary one (link address + text). */
  fields?: PromptFieldConfig[];
  /**
   * Suggested colour palette. Present => render swatches (plus a native custom
   * colour entry, so a value outside the palette is still expressible); the
   * empty string is the "no colour" choice.
   */
  swatches?: string[];
}

/** Config with every optional field filled in, as `Dialog.svelte` consumes it. */
export interface ResolvedPromptConfig {
  title: string;
  label: string | null;
  initialValue: string;
  confirmLabel: string;
  cancelLabel: string;
  danger: boolean;
  placeholder: string | null;
  hint: string | null;
  options: PromptOption[] | null;
  tree: FolderTreeNode[] | null;
  control: PromptControl;
  fields: ResolvedPromptField[];
  swatches: string[] | null;
}

/**
 * One open prompt: the caller awaits `promise`, and the host settles it with
 * the submitted string or `null` (cancel / backdrop / Escape).
 */
export interface PromptDialogRequest {
  config: ResolvedPromptConfig;
  resolve: (value: string | null) => void;
}

export const DEFAULT_CONFIRM_LABEL = '确定';
export const DEFAULT_CANCEL_LABEL = '取消';

/** A full or shorthand CSS hex colour (`#rgb` / `#rrggbb`). */
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Whether `value` is a hex colour a tag may store. */
export function isHexColor(value: string): boolean {
  return HEX_COLOR.test(value);
}

/** Root option of the move prompt; `''` is the "no parent" sentinel. */
export const ROOT_OPTION_LABEL = '根节点（顶层）';

/** The string value of a folder-tree row: `''` for the root row, else the id. */
export function treeNodeValue(node: Pick<FolderTreeNode, 'id'>): string {
  return node.id === null ? '' : String(node.id);
}

/** Fill defaults and pick the control kind (tree => tree, options => select, swatches => swatch). */
export function resolvePromptConfig(config: PromptDialogConfig): ResolvedPromptConfig {
  const options = config.options ?? null;
  const swatches = config.swatches ?? null;
  const tree = config.tree ? config.tree.map((node) => ({ ...node })) : null;
  const control: PromptControl = tree
    ? 'tree'
    : options
      ? 'select'
      : swatches
        ? 'swatch'
        : 'text';
  let initialValue = config.initialValue ?? '';
  if (tree) {
    const values = tree.map(treeNodeValue);
    if (!values.includes(initialValue)) {
      // Same rule as select: a prefill that is not a selectable row would be
      // invisible; fall back to the first row (the root row when present).
      initialValue = values[0] ?? '';
    }
  } else if (options) {
    const values = options.map((option) => option.value);
    if (!values.includes(initialValue)) {
      // A prefill that is not selectable would leave the control on a value
      // the user cannot see; fall back to the first option instead.
      initialValue = values[0] ?? '';
    }
  }
  // A swatch prefill outside the palette is kept, not reset: the custom-colour
  // entry represents it, so reopening the prompt on an existing tag does not
  // silently drop the colour the user chose earlier.
  return {
    title: config.title,
    label: config.label ?? null,
    initialValue,
    confirmLabel: config.confirmLabel ?? DEFAULT_CONFIRM_LABEL,
    cancelLabel: config.cancelLabel ?? DEFAULT_CANCEL_LABEL,
    danger: config.danger ?? false,
    placeholder: config.placeholder ?? null,
    hint: config.hint ?? null,
    options,
    tree,
    control,
    fields: (config.fields ?? []).map((field) => ({
      label: field.label ?? null,
      initialValue: field.initialValue ?? '',
      placeholder: field.placeholder ?? null,
      optional: field.optional ?? false,
    })),
    swatches,
  };
}

/**
 * Whether the confirm button may fire. Text prompts reject an empty or
 * whitespace-only value; select prompts reject values outside `options`;
 * swatch prompts accept the empty string ("no colour"), a palette entry, or
 * any hex colour chosen through the custom entry.
 */
export function isPromptSubmittable(
  config: Pick<ResolvedPromptConfig, 'control' | 'options' | 'swatches' | 'tree'>,
  value: string,
): boolean {
  if (config.control === 'tree') {
    return (config.tree ?? []).some((node) => treeNodeValue(node) === value);
  }
  if (config.control === 'select') {
    return (config.options ?? []).some((option) => option.value === value);
  }
  if (config.control === 'swatch') {
    return value === '' || (config.swatches ?? []).includes(value) || isHexColor(value);
  }
  return value.trim().length > 0;
}

/**
 * Validation over the whole field list (`values[0]` is the primary value and
 * `values[1..]` line up with `config.fields`). Required extra fields behave
 * like the primary text field; optional ones may stay empty.
 */
export function isPromptValuesSubmittable(
  config: Pick<ResolvedPromptConfig, 'control' | 'options' | 'swatches' | 'tree' | 'fields'>,
  values: readonly string[],
): boolean {
  if (!isPromptSubmittable(config, values[0] ?? '')) {
    return false;
  }
  return config.fields.every(
    (field, index) => field.optional || (values[index + 1] ?? '').trim().length > 0,
  );
}

/** Keyboard contract: Enter submits, Escape cancels, nothing else is ours. */
export type PromptKeyAction = 'confirm' | 'cancel' | 'none';

export function promptKeyAction(key: string): PromptKeyAction {
  if (key === 'Enter') return 'confirm';
  if (key === 'Escape') return 'cancel';
  return 'none';
}

/** Build the awaitable request the host component keeps in reactive state. */
export function createPromptRequest(
  config: PromptDialogConfig,
  resolve: (value: string | null) => void,
): PromptDialogRequest {
  return { config: resolvePromptConfig(config), resolve };
}

/**
 * Request for a prompt with extra fields: the host receives every submitted
 * value (`[primary, ...extra]`) or `null` on cancel. Same rendering contract as
 * {@link PromptDialogRequest}, only the settled value is wider.
 */
export interface PromptFormRequest {
  config: ResolvedPromptConfig;
  resolve: (values: string[] | null) => void;
}

/** Build the awaitable request for a multi-field prompt. */
export function createPromptFormRequest(
  config: PromptDialogConfig,
  resolve: (values: string[] | null) => void,
): PromptFormRequest {
  return { config: resolvePromptConfig(config), resolve };
}

/**
 * Parse the value of the move prompt into a parent id.
 *
 * `null` = move to the root, a positive integer = that folder,
 * `undefined` = not a valid id (the caller keeps the old behaviour: do
 * nothing). Kept for the text fallback and for callers that still pass an id.
 */
export function parseMoveTarget(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return null;
  }
  const value = Number(trimmed);
  return Number.isInteger(value) ? value : undefined;
}

/**
 * Options for "move to folder": the root plus every folder in `entries`,
 * excluding the moving node and its whole subtree (a node cannot become its
 * own ancestor, so those choices would only be rejected by the store).
 *
 * Labels are full paths (`父 / 子`) because a flat `select` otherwise cannot
 * show where a folder lives. Entries are already depth-first ordered.
 */
export function buildMoveOptions(entries: TreeEntryDto[], movingId: number): PromptOption[] {
  const byId = new Map(entries.map((entry) => [entry.node.id, entry]));
  const isWithin = (candidateId: number, ancestorId: number): boolean => {
    const seen = new Set<number>();
    let cursor: number | null = candidateId;
    while (cursor !== null && !seen.has(cursor)) {
      if (cursor === ancestorId) {
        return true;
      }
      seen.add(cursor);
      cursor = byId.get(cursor)?.node.parent_id ?? null;
    }
    return false;
  };
  const pathOf = (entry: TreeEntryDto): string => {
    const parts: string[] = [];
    const seen = new Set<number>();
    let current: TreeEntryDto | undefined = entry;
    while (current && !seen.has(current.node.id)) {
      seen.add(current.node.id);
      parts.unshift(current.node.title.trim() || '未命名');
      const parentId: number | null = current.node.parent_id ?? null;
      current = parentId === null ? undefined : byId.get(parentId);
    }
    return parts.join(' / ');
  };

  const folders = entries
    .filter(
      (entry) =>
        entry.node.node_type === 'folder' &&
        !entry.node.deleted &&
        !isWithin(entry.node.id, movingId),
    )
    .map((entry) => ({ value: String(entry.node.id), label: pathOf(entry) }));

  return [{ value: '', label: ROOT_OPTION_LABEL }, ...folders];
}
