/**
 * Shared, DOM-free model for Docmost callout types.
 *
 * Kept separate from the node view so the toolbar, context menu, slash menu
 * and command layer can all share the same type list, labels, icons and
 * normalization without importing node-view CSS or DOM helpers.
 */
import type { IconName } from '../../design/icon/icons';
import type { EditorState } from 'prosemirror-state';

export const CALLOUT_TYPES = [
  'default',
  'info',
  'note',
  'success',
  'warning',
  'danger',
] as const;
export type CalloutType = (typeof CALLOUT_TYPES)[number];

/** Display order used by the type picker and the context-menu type row. */
export const CALLOUT_MENU_TYPES: readonly CalloutType[] = [
  'info',
  'note',
  'success',
  'warning',
  'danger',
  'default',
];

export const CALLOUT_LABELS: Readonly<Record<CalloutType, string>> = {
  default: '默认',
  info: '信息',
  note: '笔记',
  success: '成功',
  warning: '警告',
  danger: '危险',
};

export const CALLOUT_ICONS: Readonly<Record<CalloutType, IconName>> = {
  default: 'callout-default',
  info: 'callout-info',
  note: 'callout-note',
  success: 'callout-success',
  warning: 'callout-warning',
  danger: 'callout-danger',
};

/** Map any Docmost callout type token onto the visual palette. */
export function normalizeCalloutType(value: unknown): CalloutType {
  const raw = String(value ?? '').trim().toLowerCase();
  return (CALLOUT_TYPES as readonly string[]).includes(raw)
    ? (raw as CalloutType)
    : 'default';
}

export interface CalloutTypeOption {
  type: CalloutType;
  label: string;
  icon: IconName;
}

/** The type picker's buttons, in display order. */
export const CALLOUT_TYPE_OPTIONS: readonly CalloutTypeOption[] = CALLOUT_MENU_TYPES.map(
  (type) => ({ type, label: CALLOUT_LABELS[type], icon: CALLOUT_ICONS[type] }),
);

function calloutTypeOfNode(node: { type: { name: string }; attrs: Record<string, unknown> }): string | null {
  if (node.type.name !== 'callout') return null;
  return String(node.attrs.type ?? 'info');
}

/** The raw callout type around the current selection, or `null`. */
export function calloutTypeAtSelection(state: EditorState): string | null {
  const $from = state.selection.$from;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const type = calloutTypeOfNode($from.node(depth));
    if (type !== null) return type;
  }
  return null;
}

/** The raw callout type around a document position (right-click coordinates). */
export function calloutTypeAtPosition(state: EditorState, pos: number): string | null {
  const size = state.doc.content.size;
  const clamped = Math.max(0, Math.min(size, Number.isFinite(pos) ? Math.trunc(pos) : size));
  try {
    const $pos = state.doc.resolve(clamped);
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      const type = calloutTypeOfNode($pos.node(depth));
      if (type !== null) return type;
    }
    if ($pos.nodeAfter) {
      const type = calloutTypeOfNode($pos.nodeAfter);
      if (type !== null) return type;
    }
    if ($pos.nodeBefore) {
      const type = calloutTypeOfNode($pos.nodeBefore);
      if (type !== null) return type;
    }
  } catch {
    // Out-of-range or stale coordinates: fall back to "not in a callout".
  }
  return null;
}
