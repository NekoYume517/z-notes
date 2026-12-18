// Context-menu model for the explorer tree and note list (N22).
//
// The menu itself is a dumb renderer over a list of items; every decision that
// can be made without a DOM (which items appear, whether "copy link" applies to
// a folder, keyboard stepping over disabled rows, which key does what) lives
// here so it is unit-tested.

import type { NoteSummaryDto, TreeEntryDto } from '../../ipc/bindings';
import { sanitizeLinkTitle } from './linkTitle';

/** Actions a context menu can dispatch. */
export type ContextActionId =
  | 'open'
  | 'rename'
  | 'move'
  | 'delete'
  | 'copy-link'
  | 'tag'
  | 'new-note'
  | 'new-folder'
  | 'import'
  | 'export'
  | 'export-library'
  | 'export-folder';

/** One rendered menu row. */
export interface ContextMenuItem {
  id: ContextActionId;
  label: string;
  shortcut?: string;
  /** Destructive action — rendered with the danger colour. */
  danger?: boolean;
  disabled?: boolean;
}

/** The minimal node shape a menu needs, so tree rows and note rows share it. */
export interface MenuNode {
  id: number;
  title: string;
  nodeType: string;
}

/** Project a tree row into the menu's node shape. */
export function menuNodeFromEntry(entry: TreeEntryDto): MenuNode {
  return {
    id: entry.node.id,
    title: entry.node.title,
    nodeType: entry.node.node_type,
  };
}

/** Project a note-list row into the menu's node shape. */
export function menuNodeFromNote(note: NoteSummaryDto): MenuNode {
  return { id: note.id, title: note.title, nodeType: 'note' };
}

/**
 * The single-row menu.
 *
 * Folders lead with "new note / new folder inside this folder"; notes open in
 * place. The destructive "删除" row is always last and marked `danger` so it is
 * rendered in red.
 */
export function buildSingleMenuItems(node: MenuNode): ContextMenuItem[] {
  const isFolder = node.nodeType === 'folder';
  if (isFolder) {
    return [
      { id: 'new-note', label: '新建笔记' },
      { id: 'new-folder', label: '新建文件夹' },
      { id: 'rename', label: '重命名', shortcut: 'F2' },
      { id: 'move', label: '移动到…' },
      { id: 'import', label: '导入到此处…' },
      { id: 'export', label: '导出此文件夹…' },
      { id: 'copy-link', label: '复制链接', disabled: true },
      { id: 'delete', label: '删除', shortcut: 'Del', danger: true },
    ];
  }
  return [
    { id: 'new-note', label: '新建笔记' },
    { id: 'new-folder', label: '新建文件夹' },
    { id: 'open', label: '打开' },
    { id: 'rename', label: '重命名', shortcut: 'F2' },
    { id: 'move', label: '移动到…' },
    { id: 'import', label: '导入到此处…' },
    { id: 'export', label: '导出此笔记…' },
    { id: 'copy-link', label: '复制链接', disabled: false },
    { id: 'delete', label: '删除', shortcut: 'Del', danger: true },
  ];
}

/** Menu shown when right-clicking blank space in the file browser. */
export function buildBlankMenuItems(options: { currentFolder?: boolean } = {}): ContextMenuItem[] {
  const items: ContextMenuItem[] = [
    { id: 'new-note', label: '新建笔记' },
    { id: 'new-folder', label: '新建文件夹' },
    { id: 'import', label: '导入…' },
  ];
  if (options.currentFolder) {
    items.push({ id: 'export-folder', label: '导出当前文件夹…' });
  }
  items.push({ id: 'export-library', label: '导出笔记库…' });
  return items;
}

/** The batch menu shown when several rows are selected. */
export function buildBatchMenuItems(count: number): ContextMenuItem[] {
  return [
    { id: 'move', label: `移动 ${count} 项` },
    { id: 'tag', label: `给 ${count} 项加标签…` },
    { id: 'export', label: `导出选中的 ${count} 项…` },
    { id: 'delete', label: `删除 ${count} 项`, danger: true },
  ];
}

/** Build the menu for a selection of one or more rows. */
export function buildMenuItems(nodes: readonly MenuNode[]): ContextMenuItem[] {
  if (nodes.length === 0) {
    return [];
  }
  if (nodes.length === 1) {
    return buildSingleMenuItems(nodes[0]);
  }
  return buildBatchMenuItems(nodes.length);
}

/**
 * The wiki-link text copied by "复制链接". Notes copy as `[[title]]`; folders
 * have no link target, so they return `null` (the menu item is disabled too).
 *
 * The title goes through the same `sanitizeLinkTitle` the editor uses for inline
 * `[[…]]` insertion, so a title containing `[[` / `]]` / a line break cannot
 * produce a link that fails to round-trip. A title that sanitises to nothing
 * falls back to `未命名`.
 */
export function buildCopyLink(node: MenuNode): string | null {
  if (node.nodeType === 'folder') {
    return null;
  }
  const title = sanitizeLinkTitle(node.title);
  return `[[${title === '' ? '未命名' : title}]]`;
}

/**
 * Step to the next/previous enabled item, wrapping around the menu.
 *
 * Disabled rows are skipped. When every row is disabled the current index is
 * returned unchanged.
 */
export function nextEnabledIndex(
  items: readonly ContextMenuItem[],
  current: number,
  direction: 1 | -1,
): number {
  const count = items.length;
  if (count === 0) {
    return -1;
  }
  let index = current;
  for (let step = 0; step < count; step += 1) {
    index = (index + direction + count) % count;
    if (!items[index]?.disabled) {
      return index;
    }
  }
  return current;
}

/** A screen position for the menu popup. */
export interface MenuPosition {
  left: number;
  top: number;
}

/**
 * Keep a menu of the given size inside the viewport.
 *
 * The popup is `position: fixed` at the cursor, so a right-click near the
 * bottom/right edge would otherwise render it off-screen. This clamps each axis
 * to `[margin, viewport - size - margin]`; when the menu is larger than the
 * viewport the `Math.max` floor keeps it pinned at `margin` instead of letting
 * the upper bound go negative. Pure so the branch is unit-tested.
 */
export function clampMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 4,
): MenuPosition {
  const maxLeft = Math.max(margin, viewportWidth - menuWidth - margin);
  const maxTop = Math.max(margin, viewportHeight - menuHeight - margin);
  return {
    left: Math.max(margin, Math.min(x, maxLeft)),
    top: Math.max(margin, Math.min(y, maxTop)),
  };
}

/** Keyboard intent for the menu. */
export type MenuKeyAction = 'next' | 'prev' | 'activate' | 'close' | 'none';

/** Map a keydown key to a menu action. */
export function menuKeyAction(key: string): MenuKeyAction {
  switch (key) {
    case 'ArrowDown':
      return 'next';
    case 'ArrowUp':
      return 'prev';
    case 'Enter':
    case ' ':
      return 'activate';
    case 'Escape':
      return 'close';
    default:
      return 'none';
  }
}
