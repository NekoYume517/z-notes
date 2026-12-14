/**
 * Floating table toolbar — command list and anchor geometry.
 *
 * The toolbar appears just above the table that contains the selection and
 * exposes every structural table command without stealing the ProseMirror
 * selection (buttons cancel mousedown like the text-selection toolbar). Pure
 * anchor helpers live here so they can be tested without a mounted editor.
 */
import type { EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import { findTableContext } from './commands/table';

export type TableCommandId =
  | 'insert-row-above'
  | 'insert-row-below'
  | 'insert-col-left'
  | 'insert-col-right'
  | 'delete-row'
  | 'delete-col'
  | 'delete-table';

export interface TableCommandItem {
  id: TableCommandId;
  label: string;
  title: string;
  group: 'row' | 'column' | 'table';
  danger?: boolean;
}

export const TABLE_COMMANDS: readonly TableCommandItem[] = [
  { id: 'insert-row-above', label: '上方插行', title: '在上方插入行', group: 'row' },
  { id: 'insert-row-below', label: '下方插行', title: '在下方插入行', group: 'row' },
  { id: 'insert-col-left', label: '左侧插列', title: '在左侧插入列', group: 'column' },
  { id: 'insert-col-right', label: '右侧插列', title: '在右侧插入列', group: 'column' },
  { id: 'delete-row', label: '删除行', title: '删除当前行', group: 'table' },
  { id: 'delete-col', label: '删除列', title: '删除当前列', group: 'table' },
  { id: 'delete-table', label: '删除表格', title: '删除整个表格', group: 'table', danger: true },
];

/** Approximate toolbar size, used to keep it inside the viewport. */
export const TABLE_BAR_WIDTH = 430;
export const TABLE_BAR_HEIGHT = 34;
export const TABLE_BAR_GAP = 6;
export const TABLE_BAR_EDGE = 8;

export interface TableBarAnchor {
  left: number;
  top: number;
}

/** Viewport anchor for the toolbar, or null when the selection is outside a table. */
export function tableBarAnchor(
  view: EditorView,
  state: EditorState,
  viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth,
  viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight,
): TableBarAnchor | null {
  const ctx = findTableContext(state);
  if (!ctx) return null;
  let rect: DOMRect | null = null;
  try {
    const dom = view.nodeDOM(ctx.tablePos);
    if (dom instanceof HTMLElement) rect = dom.getBoundingClientRect();
  } catch {
    rect = null;
  }
  // No layout (jsdom / detached view): still expose the toolbar, anchored at
  // the safe corner so it is reachable in tests and keyboard-only flows.
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    return { left: TABLE_BAR_EDGE, top: TABLE_BAR_EDGE };
  }
  const maxLeft = Math.max(TABLE_BAR_EDGE, viewportWidth - TABLE_BAR_WIDTH - TABLE_BAR_EDGE);
  const left = Math.max(TABLE_BAR_EDGE, Math.min(rect.left, maxLeft));
  let top = rect.top - TABLE_BAR_HEIGHT - TABLE_BAR_GAP;
  if (top < TABLE_BAR_EDGE) {
    top = Math.min(
      rect.bottom + TABLE_BAR_GAP,
      Math.max(TABLE_BAR_EDGE, viewportHeight - TABLE_BAR_HEIGHT - TABLE_BAR_EDGE),
    );
  }
  return { left, top };
}
