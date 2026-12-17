/**
 * Format toolbar configuration and render planning.
 *
 * The visual order of the tools lives here so `Editor.tsx` only wires the
 * commands; overflow planning and slot measuring are pure helpers shared with
 * the toolbar component.
 */
import type { Command } from 'prosemirror-state';
import { undo, redo } from 'prosemirror-history';
import type { IconName } from '../../design/icon/icons';
import { editorSchema } from './schema';
import { setHeading, toggleBlockquote, toggleCodeBlock, insertHr, insertTable, toggleCallout, insertDetails, insertMath } from './commands/block';
import { toggleBold, toggleItalic, toggleStrike, toggleInlineCode } from './commands/marks';
import { toggleBulletList, toggleOrderedList, toggleTaskList } from './commands/lists';
import { indentBlock, outdentBlock } from './commands/indent';
import { setTextAlignmentCommand } from './commands/align';
import { TEXT_ALIGN_OPTIONS } from './alignment';
import { TOOLBAR_EDGE_MARGIN, type ToolbarBounds, type ToolbarOrientation, type ToolbarPosition } from './toolbarPosition';
import { planToolbarOverflow } from './toolbarOverflow';

export interface ToolbarItem {
  key: IconName;
  label: string;
  /** Run the tool; `anchor` is the clicked button (popover tools use it). */
  run: (anchor?: HTMLElement) => void;
  active?: () => boolean;
  disabled?: () => boolean;
  disabledReason?: string | (() => string | undefined);
  /** Extra class for specialized buttons (e.g. the comment toggle). */
  extraClass?: string;
  /** Small numeric badge displayed beside the icon (e.g. thread count). */
  badge?: number;
  /** Keep clickable in a read-only collaboration session (e.g. comment panel). */
  allowReadonly?: boolean;
}

/** Resolve a static or state-dependent disabled reason for tooltips. */
export function toolbarDisabledReason(item: ToolbarItem): string | undefined {
  return typeof item.disabledReason === 'function'
    ? item.disabledReason()
    : item.disabledReason;
}

export interface ToolbarGroup {
  label: string;
  items: ToolbarItem[];
}

/**
 * Internal importance weights for the format toolbar. Visual order is fixed by
 * `toolbarGroups`; when the bar shrinks, the lowest-weight tools move into the
 * "更多" menu first. Ties (and unknown keys) fall back to hiding later tools.
 */
export const TOOLBAR_TOOL_WEIGHTS: Partial<Record<IconName, number>> = {
  undo: 100,
  redo: 96,
  bold: 92,
  italic: 88,
  bullet: 84,
  ordered: 82,
  h1: 80,
  h2: 78,
  link: 74,
  inlinecode: 68,
  h3: 64,
  task: 60,
  outdent: 58,
  indent: 57,
  strike: 56,
  'align-left': 67,
  'align-center': 66,
  'align-right': 65,
  'table-align': 63,
  quote: 52,
  codeblock: 48,
  table: 44,
  callout: 42,
  'details-toggle': 40,
  math: 62,
  attachment: 30,
  hr: 20,
  comment: 76,
  'comment-add': 75,
};

export interface ToolbarCommentsDeps {
  /** Connected writer: only then is "添加评论" offered. */
  canAdd: boolean;
  panelOpen: boolean;
  count: number;
  add: () => void;
  toggle: () => void;
}

export interface ToolbarGroupsDeps {
  exec: (command: Command) => void;
  /** Reads the latest active-mark snapshot (reassigned on every refresh). */
  getActive: () => Record<string, boolean>;
  runLink: () => void;
  pickAttachment: () => void;
  /** Open the 3×3 table-cell alignment popover anchored to the clicked button. */
  openTableAlign?: (anchor: HTMLElement) => void;
  /** Collaboration comments, appended as the last group before "更多". */
  comments?: ToolbarCommentsDeps | null;
}

export function createToolbarGroups({
  exec,
  getActive,
  runLink,
  pickAttachment,
  openTableAlign,
  comments,
}: ToolbarGroupsDeps): ToolbarGroup[] {
  const groups: ToolbarGroup[] = [
    {
      label: '文本样式',
      items: [
        { key: 'undo', label: '撤销 (Ctrl+Z)', run: () => exec(undo) },
        { key: 'redo', label: '重做 (Ctrl+Shift+Z)', run: () => exec(redo) },

        {
          key: 'h1',
          label: '标题 1',
          run: () => exec(setHeading(editorSchema, 1)),
          active: () => getActive().h1 === true,
        },
        {
          key: 'h2',
          label: '标题 2',
          run: () => exec(setHeading(editorSchema, 2)),
          active: () => getActive().h2 === true,
        },
        {
          key: 'h3',
          label: '标题 3',
          run: () => exec(setHeading(editorSchema, 3)),
          active: () => getActive().h3 === true,
        },

        {
          key: 'bold',
          label: '粗体 (Ctrl+B)',
          run: () => exec(toggleBold(editorSchema)),
          active: () => getActive().bold === true,
        },
        {
          key: 'italic',
          label: '斜体 (Ctrl+I)',
          run: () => exec(toggleItalic(editorSchema)),
          active: () => getActive().italic === true,
        },
        {
          key: 'strike',
          label: '删除线 (Ctrl+U)',
          run: () => exec(toggleStrike(editorSchema)),
          active: () => getActive().strike === true,
        },
        {
          key: 'inlinecode',
          label: '行内代码',
          run: () => exec(toggleInlineCode(editorSchema)),
          active: () => getActive().code === true,
        },

        {
          key: 'codeblock',
          label: '代码块',
          run: () => exec(toggleCodeBlock(editorSchema)),
          active: () => getActive().codeblock === true,
        },
        {
          key: 'quote',
          label: '引用',
          run: () => exec(toggleBlockquote(editorSchema)),
          active: () => getActive().blockquote === true,
        },
      ],
    },
    {
      label: '列表',
      items: [
        {
          key: 'ordered',
          label: '有序列表',
          run: () => exec(toggleOrderedList(editorSchema)),
          active: () => getActive().ordered === true,
        },
        {
          key: 'bullet',
          label: '无序列表',
          run: () => exec(toggleBulletList(editorSchema)),
          active: () => getActive().bullet === true,
        },
        {
          key: 'task',
          label: '任务列表',
          run: () => exec(toggleTaskList(editorSchema)),
          active: () => getActive().task === true,
        },
        {
          key: 'outdent',
          label: '减少缩进 (Ctrl+[)',
          run: () => exec(outdentBlock(editorSchema)),
          disabled: () => getActive().canOutdent !== true,
          disabledReason: () =>
            getActive().inList === true ? '当前无法减少缩进' : '仅在列表中可用',
        },
        {
          key: 'indent',
          label: '增加缩进 (Ctrl+])',
          run: () => exec(indentBlock(editorSchema)),
          disabled: () => getActive().canIndent !== true,
          disabledReason: () =>
            getActive().inList === true ? '第一项无法缩进' : '仅在列表中可用',
        },
      ],
    },
    {
      label: '对齐',
      items: [
        ...TEXT_ALIGN_OPTIONS.map((option) => ({
          key: option.icon,
          label: option.shortcut ? `${option.label} (${option.shortcut})` : option.label,
          run: () => exec(setTextAlignmentCommand(option.align)),
          active: () => getActive()[`align-${option.align}`] === true,
          disabled: () => getActive()['can-align'] !== true,
          disabledReason: () => '当前内容不支持对齐',
        })),
        ...(getActive()['in-table'] === true
          ? [
              {
                key: 'table-align' as const,
                label: '表格对齐（9 种）',
                run: (anchor?: HTMLElement) => {
                  if (anchor) openTableAlign?.(anchor);
                },
              },
            ]
          : []),
      ],
    },
    {
      label: '插入',
      items: [
        { key: 'table', label: '表格', run: () => exec(insertTable(editorSchema)) },
        {
          key: 'callout',
          label: '提示框',
          run: () => exec(toggleCallout(editorSchema)),
          active: () => getActive().callout === true,
        },
        { key: 'details-toggle', label: '折叠块', run: () => exec(insertDetails(editorSchema)) },
        {
          key: 'math',
          label: '公式',
          run: () => exec(insertMath(editorSchema)),
          active: () => getActive().math === true,
        },
        { key: 'hr', label: '分割线', run: () => exec(insertHr(editorSchema)) },
        { key: 'link', label: '链接 (Ctrl+K)', run: runLink, active: () => getActive().link === true },
        { key: 'attachment', label: '附件', run: pickAttachment },
      ],
    },
  ];
  if (comments) {
    const items: ToolbarItem[] = [];
    if (comments.canAdd) {
      items.push({ key: 'comment-add', label: '添加评论', run: comments.add });
    }
    items.push({
      key: 'comment',
      label: '评论',
      run: comments.toggle,
      active: () => comments.panelOpen,
      extraClass: 'collab-toggle',
      badge: comments.count > 0 ? comments.count : undefined,
      allowReadonly: true,
    });
    if (items.length > 0) groups.push({ label: '评论', items });
  }
  return groups;
}

export interface ToolbarOverflowMenuGroup {
  label: string;
  items: Array<{
    key: IconName;
    label: string;
    active: boolean | undefined;
    disabled?: boolean;
    disabledReason?: string;
    badge?: number;
  }>;
}

export interface ToolbarRenderPlan {
  hiddenToolKeys: Set<IconName>;
  hasHiddenTools: boolean;
  groupHasVisible: boolean[];
  anyVisibleGroup: boolean;
  resetOverflow: boolean;
  overflowMenuGroups: ToolbarOverflowMenuGroup[];
}

/** Compute the visible/hidden split and overflow menu payload for one render. */
export function planEditorToolbar(input: {
  groups: ToolbarGroup[];
  orientation: ToolbarOrientation;
  available: number;
  overflowOpen: boolean;
}): ToolbarRenderPlan {
  const { groups, orientation, available, overflowOpen } = input;
  const toolbarPlan = planToolbarOverflow(
    groups,
    orientation,
    available,
    (item: ToolbarItem) => TOOLBAR_TOOL_WEIGHTS[item.key] ?? 0,
  );
  const hiddenToolbarItems = toolbarPlan.hiddenGroups.flatMap((group) => group.items);
  const hiddenToolKeys = new Set(hiddenToolbarItems.map((item) => item.key));
  const hasHiddenTools = hiddenToolbarItems.length > 0;
  const groupHasVisible = groups.map((group) =>
    group.items.some((item) => !hiddenToolKeys.has(item.key)),
  );
  const anyVisibleGroup = groupHasVisible.some(Boolean);
  const overflowMenuGroups = toolbarPlan.hiddenGroups.map((group) => ({
    label: group.label,
    items: group.items.map((item) => ({
      key: item.key,
      label: item.label,
      active: item.active ? item.active() === true : undefined,
      disabled: item.disabled?.() === true,
      disabledReason: toolbarDisabledReason(item),
      badge: item.badge,
    })),
  }));
  return {
    hiddenToolKeys,
    hasHiddenTools,
    groupHasVisible,
    anyVisibleGroup,
    resetOverflow: !hasHiddenTools && overflowOpen,
    overflowMenuGroups,
  };
}

/**
 * Space available to tool groups along the main axis (content box, excluding
 * the toolbar's own padding and move handle). 0 means "not measured yet":
 * every tool stays visible (jsdom / first paint).
 */
export function toolbarAvailableLengthFor(input: {
  orientation: ToolbarOrientation;
  height: number | null;
  position: ToolbarPosition | null;
  width: number | null;
  hostBounds: () => ToolbarBounds | null;
  dockedWidth: () => number;
}): number {
  const { orientation, height, position, width, hostBounds, dockedWidth } = input;
  if (orientation === 'vertical') {
    const host = hostBounds();
    if (!host) return height !== null ? Math.max(0, height - 20) : 0;
    const top = position?.top ?? host.top;
    const hostMax = host.bottom - TOOLBAR_EDGE_MARGIN - top - 20;
    const chosen = height !== null ? height - 20 : hostMax;
    const available = hostMax > 0 ? Math.min(chosen, hostMax) : chosen;
    return available > 0 ? available : 0;
  }
  // Docked: the toolbar can never exceed the single-line header slot, even
  // if a larger floating width is remembered. Floating: no upper limit.
  if (!position) {
    const slotWidth = dockedWidth();
    const wrapWidth = width !== null ? Math.min(width, slotWidth) : slotWidth;
    if (wrapWidth <= 0) return 0;
    return Math.max(0, wrapWidth - 28);
  }
  if (width === null) return Number.POSITIVE_INFINITY;
  return Math.max(0, width - 28);
}
