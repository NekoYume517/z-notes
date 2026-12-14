/**
 * Editor context-menu model.
 *
 * Pure helpers for the rich-text editor's custom right-click menu: which
 * groups and items appear (mirroring the format toolbar, plus the table
 * structure commands when the caret/selection is inside a table), their
 * checked/disabled state, keyboard stepping over disabled rows, and viewport
 * clamping. The rendered component (`EditorContextMenu.tsx`) and `Editor.tsx`
 * own only DOM wiring and command execution.
 */
import type { Selection } from 'prosemirror-state';
import type { IconName } from '../../design/icon/icons';
import { TABLE_COMMANDS, type TableCommandId } from './tableBar';

/** Commands the editor's own groups can dispatch. */
export type EditorContextCommand =
  | 'undo'
  | 'redo'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'bold'
  | 'italic'
  | 'strike'
  | 'code'
  | 'codeblock'
  | 'quote'
  | 'ordered'
  | 'bullet'
  | 'task'
  | 'table'
  | 'hr'
  | 'link'
  | 'attachment';

/** Any action the menu can dispatch (editor commands + table structure). */
export type EditorContextMenuCommand = EditorContextCommand | TableCommandId;

export type EditorContextMenuGroupId =
  | 'table'
  | 'edit'
  | 'heading'
  | 'mark'
  | 'block'
  | 'list'
  | 'insert';

/** One rendered menu row. */
export interface EditorContextMenuItem {
  id: EditorContextMenuCommand;
  label: string;
  icon: IconName;
  shortcut?: string;
  /** Toggleable command: rendered as `menuitemcheckbox` with `aria-checked`. */
  checkable?: boolean;
  checked?: boolean;
  disabled?: boolean;
  /** Why the command is unavailable; shown as the row's tooltip. */
  disabledReason?: string;
  /** Tooltip text for enabled rows (e.g. the table command's long title). */
  title?: string;
  /** Destructive action (delete table) — rendered in the danger colour. */
  danger?: boolean;
}

/** A group of rows separated from its neighbours by a divider. */
export interface EditorContextMenuGroup {
  id: EditorContextMenuGroupId;
  label: string;
  items: EditorContextMenuItem[];
}

interface MenuItemDefinition {
  id: EditorContextCommand;
  label: string;
  icon: IconName;
  shortcut?: string;
  /** Key in the editor's `active` map; presence makes the row checkable. */
  activeKey?: string;
}

const TABLE_ICONS: Readonly<Record<TableCommandId, IconName>> = {
  'insert-row-above': 'plus',
  'insert-row-below': 'plus',
  'insert-col-left': 'plus',
  'insert-col-right': 'plus',
  'delete-row': 'trash',
  'delete-col': 'trash',
  'delete-table': 'trash',
};

function buildTableGroup(): EditorContextMenuGroup {
  return {
    id: 'table',
    label: '表格',
    items: TABLE_COMMANDS.map((cmd) => ({
      id: cmd.id,
      label: cmd.label,
      icon: TABLE_ICONS[cmd.id],
      title: cmd.title,
      danger: cmd.danger === true,
    })),
  };
}

const MENU_GROUPS: readonly {
  id: Exclude<EditorContextMenuGroupId, 'table'>;
  label: string;
  items: readonly MenuItemDefinition[];
}[] = [
  {
    id: 'edit',
    label: '编辑',
    items: [
      { id: 'undo', label: '撤销', icon: 'undo', shortcut: 'Ctrl+Z' },
      { id: 'redo', label: '重做', icon: 'redo', shortcut: 'Ctrl+Shift+Z' },
    ],
  },
  {
    id: 'heading',
    label: '标题',
    items: [
      { id: 'h1', label: '标题 1', icon: 'h1', activeKey: 'h1' },
      { id: 'h2', label: '标题 2', icon: 'h2', activeKey: 'h2' },
      { id: 'h3', label: '标题 3', icon: 'h3', activeKey: 'h3' },
    ],
  },
  {
    id: 'mark',
    label: '文字样式',
    items: [
      { id: 'bold', label: '粗体', icon: 'bold', shortcut: 'Ctrl+B', activeKey: 'bold' },
      { id: 'italic', label: '斜体', icon: 'italic', shortcut: 'Ctrl+I', activeKey: 'italic' },
      { id: 'strike', label: '删除线', icon: 'strike', shortcut: 'Ctrl+U', activeKey: 'strike' },
      { id: 'code', label: '行内代码', icon: 'inlinecode', activeKey: 'code' },
    ],
  },
  {
    id: 'block',
    label: '块',
    items: [
      { id: 'codeblock', label: '代码块', icon: 'codeblock', activeKey: 'codeblock' },
      { id: 'quote', label: '引用', icon: 'quote', activeKey: 'blockquote' },
    ],
  },
  {
    id: 'list',
    label: '列表',
    items: [
      { id: 'ordered', label: '有序列表', icon: 'ordered', activeKey: 'ordered' },
      { id: 'bullet', label: '无序列表', icon: 'bullet', activeKey: 'bullet' },
      { id: 'task', label: '任务列表', icon: 'task', activeKey: 'task' },
    ],
  },
  {
    id: 'insert',
    label: '插入',
    items: [
      { id: 'table', label: '表格', icon: 'table' },
      { id: 'hr', label: '分割线', icon: 'hr' },
      { id: 'link', label: '链接…', icon: 'link', shortcut: 'Ctrl+K', activeKey: 'link' },
      { id: 'attachment', label: '附件', icon: 'attachment' },
    ],
  },
];

export interface EditorContextMenuOptions {
  /** True when the selection/caret is inside a table — prepends the table group. */
  inTable?: boolean;
}

/**
 * Build the grouped menu rows for the current editing state.
 *
 * `active` mirrors the editor's format-toolbar state map (`refresh`), and
 * `disabled` maps a command id to the reason it is unavailable. Checkable
 * rows carry both `checkable` and `checked` so the renderer can emit
 * `menuitemcheckbox` + `aria-checked` and a visual check mark.
 */
export function buildEditorContextMenu(
  active: Readonly<Record<string, boolean>> = {},
  disabled: Partial<Record<EditorContextMenuCommand, string>> = {},
  options: EditorContextMenuOptions = {},
): EditorContextMenuGroup[] {
  const groups: EditorContextMenuGroup[] = [];
  if (options.inTable) {
    groups.push(buildTableGroup());
  }
  for (const group of MENU_GROUPS) {
    groups.push({
      id: group.id,
      label: group.label,
      items: group.items.map((item) => {
        const activeKey = item.activeKey;
        const checkable = activeKey !== undefined;
        const reason = disabled[item.id];
        return {
          id: item.id,
          label: item.label,
          icon: item.icon,
          ...(item.shortcut !== undefined ? { shortcut: item.shortcut } : {}),
          ...(checkable ? { checkable: true, checked: active[activeKey] === true } : {}),
          ...(reason !== undefined ? { disabled: true, disabledReason: reason } : {}),
        };
      }),
    });
  }
  return groups;
}

/**
 * Commands unavailable for the current selection.
 *
 * Link insertion is disabled for cross-block selections: wrapping multiple
 * paragraphs in one link would replace the block structure with a single text
 * run (the same guard `runLink` enforces for the Ctrl+K shortcut).
 */
export function contextMenuDisabledForSelection(
  selection: Selection,
): Partial<Record<EditorContextMenuCommand, string>> {
  if (!selection.empty && !selection.$from.sameParent(selection.$to)) {
    return { link: '跨段落选区暂不支持添加链接' };
  }
  return {};
}

/** Flatten grouped rows into keyboard-navigation order. */
export function flattenEditorContextMenu(
  groups: readonly EditorContextMenuGroup[],
): EditorContextMenuItem[] {
  const items: EditorContextMenuItem[] = [];
  for (const group of groups) {
    items.push(...group.items);
  }
  return items;
}

/** Index of the first enabled row, or -1 when there is none. */
export function firstEnabledItemIndex(items: readonly EditorContextMenuItem[]): number {
  return items.findIndex((item) => !item.disabled);
}

/**
 * Step to the next/previous enabled row, wrapping around the menu.
 *
 * Disabled rows are skipped. When every row is disabled the current index is
 * returned unchanged; an empty menu yields -1.
 */
export function nextEnabledItemIndex(
  items: readonly EditorContextMenuItem[],
  current: number,
  direction: 1 | -1,
): number {
  const count = items.length;
  if (count === 0) {
    return -1;
  }
  // From "nothing selected", ArrowDown starts at the top and ArrowUp at the
  // bottom instead of landing one short of the edge.
  let index = current < 0 ? (direction > 0 ? -1 : 0) : current;
  for (let step = 0; step < count; step += 1) {
    index = (index + direction + count) % count;
    if (!items[index]?.disabled) {
      return index;
    }
  }
  return current;
}

/** Keyboard intent for the menu. */
export type ContextMenuKeyAction = 'next' | 'prev' | 'activate' | 'close' | 'none';

/** Map a keydown key to a menu action (Tab closes the menu like Escape). */
export function contextMenuKeyAction(key: string): ContextMenuKeyAction {
  switch (key) {
    case 'ArrowDown':
      return 'next';
    case 'ArrowUp':
      return 'prev';
    case 'Enter':
    case ' ':
      return 'activate';
    case 'Escape':
    case 'Tab':
      return 'close';
    default:
      return 'none';
  }
}

/** A screen position for the menu popup. */
export interface ContextMenuPosition {
  left: number;
  top: number;
}

/**
 * Keep a menu of the given size inside the viewport.
 *
 * Each axis is clamped to `[margin, viewport - size - margin]`; when the menu
 * is larger than the viewport the `Math.max` floor keeps it pinned at
 * `margin` instead of letting the upper bound go negative. Pure so the
 * branch is unit-tested.
 */
export function clampContextMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 4,
): ContextMenuPosition {
  const maxLeft = Math.max(margin, viewportWidth - menuWidth - margin);
  const maxTop = Math.max(margin, viewportHeight - menuHeight - margin);
  return {
    left: Math.max(margin, Math.min(x, maxLeft)),
    top: Math.max(margin, Math.min(y, maxTop)),
  };
}

/** Fallback menu width before layout (and in jsdom). */
export const EDITOR_CONTEXT_MENU_WIDTH = 224;
/** Fallback menu height before layout (and in jsdom). */
export const EDITOR_CONTEXT_MENU_FALLBACK_HEIGHT = 320;
