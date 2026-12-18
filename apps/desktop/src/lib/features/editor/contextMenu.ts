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
import type { EditorState, Selection } from 'prosemirror-state';
import type { IconName } from '../../design/icon/icons';
import { editorSchema } from './schema';
import { indentUnavailableReason, outdentUnavailableReason } from './commands/indent';
import { alignUnavailableReason } from './commands/align';
import { TABLE_COMMANDS, type TableCommandId } from './tableCommands';
import {
  TEXT_ALIGN_OPTIONS,
  VERTICAL_ALIGN_OPTIONS,
  type AlignCommandId,
  type TableAlignCommandId,
  type ValignCommandId,
} from './alignment';
import {
  CALLOUT_TYPE_OPTIONS,
  normalizeCalloutType,
  type CalloutType,
} from './calloutModel';

/** One of the six callout-type buttons in the context menu's top row. */
export type CalloutTypeCommand = `callout-${CalloutType}`;

/** Commands the editor's own groups can dispatch. */
export type EditorContextCommand =
  | 'copy'
  | 'cut'
  | 'paste'
  | 'select-all'
  | 'undo'
  | 'redo'
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'edit-link'
  | 'remove-link'
  | 'bold'
  | 'italic'
  | 'strike'
  | 'code'
  | 'codeblock'
  | 'quote'
  | 'callout'
  | 'details'
  | 'math-inline'
  | 'math-block'
  | CalloutTypeCommand
  | AlignCommandId
  | ValignCommandId
  | 'ordered'
  | 'bullet'
  | 'task'
  | 'outdent'
  | 'indent'
  | 'table'
  | 'hr'
  | 'link'
  | 'attachment';

/** Any action the menu can dispatch (editor commands + table structure). */
export type EditorContextMenuCommand =
  | EditorContextCommand
  | TableCommandId
  | TableAlignCommandId;

export type EditorContextMenuGroupId =
  | 'callout'
  | 'table'
  | 'table-align'
  | 'edit'
  | 'link'
  | 'heading'
  | 'mark'
  | 'align'
  | 'block'
  | 'list'
  | 'insert';

/**
 * How a group is laid out: `row` is a horizontal strip of icon-only buttons
 * (with hover tooltips) and `list` is a vertical stack of full menu rows
 * showing icon + label + shortcut.
 */
export type EditorContextMenuLayout = 'row' | 'list';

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
  layout: EditorContextMenuLayout;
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
  'insert-row-above': 'row-add-above',
  'insert-row-below': 'row-add-below',
  'insert-col-left': 'col-add-left',
  'insert-col-right': 'col-add-right',
  'toggle-header': 'table',
  'delete-row': 'row-delete',
  'delete-col': 'col-delete',
  'delete-table': 'table-delete',
};

function buildTableGroup(active: Readonly<Record<string, boolean>>): EditorContextMenuGroup {
  return {
    id: 'table',
    label: '表格',
    layout: 'row',
    items: TABLE_COMMANDS.map((cmd) => ({
      id: cmd.id,
      label: cmd.label,
      icon: TABLE_ICONS[cmd.id],
      title: cmd.title,
      danger: cmd.danger === true,
      ...(cmd.id === 'toggle-header'
        ? { checkable: true, checked: active['table-header'] === true }
        : {}),
    })),
  };
}

/** Link actions shown when the caret/selection is inside a link. */
function buildLinkGroup(): EditorContextMenuGroup {
  return {
    id: 'link',
    label: '链接',
    layout: 'list',
    items: [
      { id: 'edit-link', label: '编辑链接…', icon: 'link' },
      { id: 'remove-link', label: '移除链接', icon: 'close' },
    ],
  };
}

/** Six-button alignment row shown when right-clicking inside a table. */
function buildTableAlignGroup(
  active: Readonly<Record<string, boolean>>,
): EditorContextMenuGroup {
  // The two axes are independent: three horizontal alignments (left / centre /
  // right) plus three vertical row alignments (top / middle / bottom), laid out
  // as one horizontal strip of icon buttons. Every button carries the shortcut
  // its tooltip shows.
  return {
    id: 'table-align',
    label: '表格对齐',
    layout: 'row',
    items: [
      ...TEXT_ALIGN_OPTIONS.map((option) => ({
        id: option.id,
        label: `表格${option.label}`,
        title: `表格${option.label}`,
        icon: option.icon,
        ...(option.shortcut !== undefined ? { shortcut: option.shortcut } : {}),
        checkable: true,
        checked: active[`align-${option.align}`] === true,
      })),
      ...VERTICAL_ALIGN_OPTIONS.map((option) => ({
        id: option.id,
        label: option.title,
        title: option.title,
        icon: option.icon,
        shortcut: option.shortcut,
        checkable: true,
        checked: active[`valign-${option.valign}`] === true,
      })),
    ],
  };
}

/** Top row shown when right-clicking inside a callout: quick type switch. */
function buildCalloutGroup(type: string): EditorContextMenuGroup {
  const current = normalizeCalloutType(type);
  return {
    id: 'callout',
    label: '提示框类型',
    layout: 'row',
    items: CALLOUT_TYPE_OPTIONS.map((option) => ({
      id: `callout-${option.type}` as CalloutTypeCommand,
      label: option.label,
      icon: option.icon,
      checkable: true,
      checked: current === option.type,
    })),
  };
}

/** The callout type a `callout-<type>` context command switches to. */
export function calloutTypeFromCommand(id: string): CalloutType | null {
  if (!id.startsWith('callout-')) return null;
  const value = id.slice('callout-'.length);
  for (const option of CALLOUT_TYPE_OPTIONS) {
    if (option.type === value) return option.type;
  }
  return null;
}

const MENU_GROUPS: readonly {
  id: Exclude<EditorContextMenuGroupId, 'table' | 'table-align'>;
  label: string;
  layout: EditorContextMenuLayout;
  items: readonly MenuItemDefinition[];
}[] = [
  {
    id: 'edit',
    label: '编辑',
    layout: 'row',
    items: [
      { id: 'copy', label: '复制', icon: 'copy', shortcut: 'Ctrl+C' },
      { id: 'cut', label: '剪切', icon: 'cut', shortcut: 'Ctrl+X' },
      { id: 'paste', label: '粘贴', icon: 'paste', shortcut: 'Ctrl+V' },
      { id: 'select-all', label: '全选', icon: 'select-all', shortcut: 'Ctrl+A' },
      { id: 'undo', label: '撤销', icon: 'undo', shortcut: 'Ctrl+Z' },
      { id: 'redo', label: '重做', icon: 'redo', shortcut: 'Ctrl+Shift+Z' },
    ],
  },
  {
    id: 'heading',
    label: '标题',
    layout: 'row',
    items: [
      { id: 'paragraph', label: '正文', icon: 'paragraph', activeKey: 'paragraph' },
      { id: 'h1', label: '标题 1', icon: 'h1', activeKey: 'h1' },
      { id: 'h2', label: '标题 2', icon: 'h2', activeKey: 'h2' },
      { id: 'h3', label: '标题 3', icon: 'h3', activeKey: 'h3' },
      { id: 'h4', label: '标题 4', icon: 'h4', activeKey: 'h4' },
      { id: 'h5', label: '标题 5', icon: 'h5', activeKey: 'h5' },
      { id: 'h6', label: '标题 6', icon: 'h6', activeKey: 'h6' },
    ],
  },
  {
    id: 'mark',
    label: '文字样式',
    layout: 'row',
    items: [
      { id: 'bold', label: '粗体', icon: 'bold', shortcut: 'Ctrl+B', activeKey: 'bold' },
      { id: 'italic', label: '斜体', icon: 'italic', shortcut: 'Ctrl+I', activeKey: 'italic' },
      { id: 'strike', label: '删除线', icon: 'strike', shortcut: 'Ctrl+U', activeKey: 'strike' },
      { id: 'code', label: '行内代码', icon: 'inlinecode', activeKey: 'code' },
    ],
  },
  {
    id: 'align',
    label: '对齐',
    layout: 'row',
    items: [
      { id: 'align-left', label: '左对齐', icon: 'align-left', shortcut: 'Ctrl+Shift+L', activeKey: 'align-left' },
      { id: 'align-center', label: '居中', icon: 'align-center', shortcut: 'Ctrl+Shift+E', activeKey: 'align-center' },
      { id: 'align-right', label: '右对齐', icon: 'align-right', shortcut: 'Ctrl+Shift+R', activeKey: 'align-right' },
    ],
  },
  {
    id: 'block',
    label: '块',
    layout: 'list',
    items: [
      { id: 'codeblock', label: '代码块', icon: 'codeblock', activeKey: 'codeblock' },
      { id: 'quote', label: '引用', icon: 'quote', activeKey: 'blockquote' },
      { id: 'callout', label: '提示框', icon: 'callout', activeKey: 'callout' },
      { id: 'details', label: '折叠块', icon: 'details-toggle' },
    ],
  },
  {
    id: 'list',
    label: '列表',
    layout: 'row',
    items: [
      { id: 'ordered', label: '有序列表', icon: 'ordered', activeKey: 'ordered' },
      { id: 'bullet', label: '无序列表', icon: 'bullet', activeKey: 'bullet' },
      { id: 'task', label: '任务列表', icon: 'task', activeKey: 'task' },
      { id: 'outdent', label: '减少缩进', icon: 'outdent', shortcut: 'Ctrl+[' },
      { id: 'indent', label: '增加缩进', icon: 'indent', shortcut: 'Ctrl+]' },
    ],
  },
  {
    id: 'insert',
    label: '插入',
    layout: 'list',
    items: [
      { id: 'table', label: '表格', icon: 'table' },
      { id: 'math-inline', label: '行内公式', icon: 'math-inline' },
      { id: 'math-block', label: '公式块', icon: 'math-block' },
      { id: 'hr', label: '分割线', icon: 'hr' },
      { id: 'link', label: '链接…', icon: 'link', shortcut: 'Ctrl+K', activeKey: 'link' },
      { id: 'attachment', label: '附件', icon: 'attachment' },
    ],
  },
];

export interface EditorContextMenuOptions {
  /** True when the selection/caret is inside a table — prepends the table group. */
  inTable?: boolean;
  /** Callout type at the click point; adds the type-switch row at the very top. */
  calloutType?: string | null;
  /** True when the selection/caret is inside a link — adds the link actions. */
  inLink?: boolean;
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
  if (options.calloutType !== undefined && options.calloutType !== null) {
    groups.push(buildCalloutGroup(options.calloutType));
  }
  if (options.inTable) {
    groups.push(buildTableGroup(active));
    groups.push(buildTableAlignGroup(active));
  }
  for (const group of MENU_GROUPS) {
    // Inside a table the six-button cell-alignment row replaces the body-text alignment.
    if (options.inTable && group.id === 'align') continue;
    groups.push({
      id: group.id,
      label: group.label,
      layout: group.layout,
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
    if (group.id === 'edit' && options.inLink) groups.push(buildLinkGroup());
  }
  return groups;
}

/** Accessible name for an icon-only row (long table title when present). */
export function contextMenuItemName(item: EditorContextMenuItem): string {
  return item.title ?? item.label;
}

/**
 * Hover / keyboard tooltip text for one menu item.
 *
 * Icon rows show their name with the keyboard shortcut in parentheses, e.g.
 * 「粗体（Ctrl+B）」. A disabled row appends its reason inside the same
 * parentheses: 「复制（Ctrl+C，请先选择内容）」; rows without a shortcut keep
 * the plain 「名称（原因）」 shape.
 */
export function contextMenuItemTooltip(item: EditorContextMenuItem): string {
  const name = contextMenuItemName(item);
  const shortcut = item.shortcut;
  const reason = item.disabled ? item.disabledReason : undefined;
  if (reason) {
    return `${name}（${shortcut ? `${shortcut}，${reason}` : reason}）`;
  }
  return shortcut ? `${name}（${shortcut}）` : name;
}

/**
 * Turn a display shortcut (`Ctrl+Shift+Z`) into an `aria-keyshortcuts` value
 * (`Control+Shift+Z`).
 */
export function ariaKeyShortcuts(shortcut: string): string {
  return shortcut
    .split('+')
    .map((part) => (part === 'Ctrl' ? 'Control' : part))
    .join('+');
}

/**
 * Commands unavailable for the current selection.
 *
 * Link insertion is disabled for cross-block selections: wrapping multiple
 * paragraphs in one link would replace the block structure with a single text
 * run (the same guard `runLink` enforces for the Ctrl+K shortcut).
 */
export function contextMenuDisabledForSelection(
  state: EditorState,
): Partial<Record<EditorContextMenuCommand, string>> {
  const selection: Selection = state.selection;
  const disabled: Partial<Record<EditorContextMenuCommand, string>> = {};
  if (selection.empty) {
    disabled.copy = '请先选择内容';
    disabled.cut = '请先选择内容';
  }
  if (!selection.empty && !selection.$from.sameParent(selection.$to)) {
    disabled.link = '跨段落选区暂不支持添加链接';
  }
  const indentReason = indentUnavailableReason(state, editorSchema);
  if (indentReason) disabled.indent = indentReason;
  const outdentReason = outdentUnavailableReason(state, editorSchema);
  if (outdentReason) disabled.outdent = outdentReason;
  const alignReason = alignUnavailableReason(state);
  if (alignReason) {
    disabled['align-left'] = alignReason;
    disabled['align-center'] = alignReason;
    disabled['align-right'] = alignReason;
  }
  return disabled;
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

/** Arrow direction for the context menu. */
export type ContextMenuDirection = 'left' | 'right' | 'up' | 'down';

interface VisualRowCell {
  flatIndex: number;
  item: EditorContextMenuItem;
}

/**
 * Build the menu's visual rows for keyboard navigation: a `row`-layout group
 * is one horizontal row, while every item of a `list`-layout group is its own
 * visual row.
 */
function buildVisualRows(
  groups: readonly EditorContextMenuGroup[],
): { cells: VisualRowCell[] }[] {
  const rows: { cells: VisualRowCell[] }[] = [];
  let flatIndex = 0;
  for (const group of groups) {
    if (group.layout === 'row') {
      const cells = group.items.map((item) => ({ flatIndex: flatIndex++, item }));
      if (cells.length > 0) rows.push({ cells });
    } else {
      for (const item of group.items) {
        rows.push({ cells: [{ flatIndex: flatIndex++, item }] });
      }
    }
  }
  return rows;
}

/**
 * Move keyboard focus through the mixed-layout menu.
 *
 * Left/Right move inside a horizontal icon row (wrapping, skipping disabled
 * cells); on a vertical single-item row they keep the current item. Up/Down
 * move between visual rows (wrapping): each vertical item is its own row and
 * each horizontal icon group is one row. Moving into a horizontal row keeps
 * the column when possible (clamped to that row's width), otherwise lands on
 * the first enabled cell; disabled cells/rows are skipped. Returns the flat
 * item index in row-major group order, or the current index if no move is
 * possible; an invalid current index falls back to the first enabled item.
 */
export function moveContextMenuFocus(
  groups: readonly EditorContextMenuGroup[],
  current: number,
  direction: ContextMenuDirection,
): number {
  const rows = buildVisualRows(groups);
  if (rows.length === 0) {
    return -1;
  }
  let rowIndex = -1;
  let colIndex = -1;
  for (let r = 0; r < rows.length; r += 1) {
    const col = rows[r].cells.findIndex((cell) => cell.flatIndex === current);
    if (col >= 0) {
      rowIndex = r;
      colIndex = col;
      break;
    }
  }
  if (rowIndex < 0 || colIndex < 0) {
    return firstEnabledItemIndex(flattenEditorContextMenu(groups));
  }

  const row = rows[rowIndex].cells;
  if (direction === 'left' || direction === 'right') {
    if (row.length <= 1) return current;
    const step = direction === 'right' ? 1 : -1;
    for (let offset = 1; offset <= row.length; offset += 1) {
      const col = (colIndex + step * offset + row.length * 1000) % row.length;
      const cell = row[col];
      if (!cell.item.disabled) return cell.flatIndex;
    }
    return current;
  }

  const rowStep = direction === 'down' ? 1 : -1;
  const rowCount = rows.length;
  for (let offset = 1; offset < rowCount; offset += 1) {
    const nextRow = rows[(rowIndex + rowStep * offset + rowCount * 1000) % rowCount].cells;
    if (nextRow.length === 0) continue;
    const preferred = nextRow.length === 1 ? 0 : Math.min(colIndex, nextRow.length - 1);
    for (let step = 0; step < nextRow.length; step += 1) {
      const col = (preferred + step) % nextRow.length;
      const cell = nextRow[col];
      if (!cell.item.disabled) return cell.flatIndex;
    }
  }
  return current;
}

/** Keyboard intent for the menu. */
export type ContextMenuKeyAction =
  | 'left'
  | 'right'
  | 'up'
  | 'down'
  | 'activate'
  | 'close'
  | 'none';

/** Map a keydown key to a menu action (Tab closes the menu like Escape). */
export function contextMenuKeyAction(key: string): ContextMenuKeyAction {
  switch (key) {
    case 'ArrowLeft':
      return 'left';
    case 'ArrowRight':
      return 'right';
    case 'ArrowUp':
      return 'up';
    case 'ArrowDown':
      return 'down';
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

/**
 * Fallback menu width before layout (and in jsdom).
 *
 * The widest row is the table group: 8 × 32px cells + 7 × 2px gaps = 270px
 * content, plus 2 × 6px padding and 1px borders on each side = 284px. The
 * heading row (7 cells) measures 250px and the mixed menu's min-width is
 * 200px (vertical rows stretch inside it or to the widest row).
 */
export const EDITOR_CONTEXT_MENU_WIDTH = 284;
/**
 * Fallback menu height before layout (and in jsdom).
 *
 * Tallest case (inside a table): callout row 32 + table row 32 + alignment row
 * 32 + edit row 32 + heading row 32 + mark row 32 + block list 4 × 30 + 3 = 123
 * + list row 32 + insert list 6 × 30 + 5 = 185 = 532px content, plus eight 7px
 * dividers (56), 12px padding and 2px borders = 602px, rounded up to 602px.
 */
export const EDITOR_CONTEXT_MENU_FALLBACK_HEIGHT = 602;

/** Fallback tooltip size before layout (and in jsdom). */
export const EDITOR_CONTEXT_MENU_TOOLTIP_WIDTH = 160;
export const EDITOR_CONTEXT_MENU_TOOLTIP_HEIGHT = 24;
/** Gap between the hovered cell and its tooltip. */
export const EDITOR_CONTEXT_MENU_TOOLTIP_GAP = 6;
/** Keep tooltips this far from the viewport edges. */
export const EDITOR_CONTEXT_MENU_TOOLTIP_EDGE = 8;

export interface ContextMenuTooltipPosition {
  left: number;
  top: number;
  placement: 'top' | 'bottom';
}

/**
 * Position a tooltip above (preferred) or below an anchor cell, centred on
 * it and clamped inside the viewport on both axes.
 */
export function placeContextMenuTooltip(
  anchor: { left: number; top: number; width: number; height: number },
  tooltipWidth: number,
  tooltipHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  gap = EDITOR_CONTEXT_MENU_TOOLTIP_GAP,
  edge = EDITOR_CONTEXT_MENU_TOOLTIP_EDGE,
): ContextMenuTooltipPosition {
  const center = anchor.left + anchor.width / 2;
  const maxLeft = Math.max(edge, viewportWidth - tooltipWidth - edge);
  const left = Math.max(edge, Math.min(center - tooltipWidth / 2, maxLeft));

  const anchorBottom = anchor.top + anchor.height;
  const aboveTop = anchor.top - tooltipHeight - gap;
  const belowTop = anchorBottom + gap;
  const fitsAbove = aboveTop >= edge;
  const fitsBelow = belowTop + tooltipHeight <= viewportHeight - edge;
  let placement: 'top' | 'bottom';
  if (fitsAbove) {
    placement = 'top';
  } else if (fitsBelow) {
    placement = 'bottom';
  } else {
    const spaceAbove = anchor.top - edge;
    const spaceBelow = viewportHeight - edge - anchorBottom;
    placement = spaceAbove >= spaceBelow ? 'top' : 'bottom';
  }
  const rawTop = placement === 'top' ? aboveTop : belowTop;
  const maxTop = Math.max(edge, viewportHeight - tooltipHeight - edge);
  const top = Math.max(edge, Math.min(rawTop, maxTop));
  return { left, top, placement };
}

export interface ContextMenuSideTooltipPosition {
  left: number;
  top: number;
  placement: 'right' | 'left';
}

/**
 * Place the hover label beside the menu, vertically centred on the hovered
 * icon button — never covering the neighbouring menu rows. Prefers the right
 * side and flips to the left when there is no room, always clamped inside the
 * viewport.
 */
export function placeContextMenuTooltipBeside(
  anchor: { left: number; top: number; width: number; height: number },
  menu: { left: number; top: number; right: number; bottom: number },
  tooltipWidth: number,
  tooltipHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  gap = EDITOR_CONTEXT_MENU_TOOLTIP_GAP,
  edge = EDITOR_CONTEXT_MENU_TOOLTIP_EDGE,
): ContextMenuSideTooltipPosition {
  const rightLeft = menu.right + gap;
  const leftLeft = menu.left - tooltipWidth - gap;
  let placement: 'right' | 'left';
  let left: number;
  if (rightLeft + tooltipWidth <= viewportWidth - edge) {
    placement = 'right';
    left = rightLeft;
  } else if (leftLeft >= edge) {
    placement = 'left';
    left = leftLeft;
  } else {
    placement = 'right';
    left = Math.max(edge, Math.min(rightLeft, viewportWidth - tooltipWidth - edge));
  }
  const centered = anchor.top + anchor.height / 2 - tooltipHeight / 2;
  const maxTop = Math.max(edge, viewportHeight - tooltipHeight - edge);
  const top = Math.max(edge, Math.min(centered, maxTop));
  return { left, top, placement };
}
