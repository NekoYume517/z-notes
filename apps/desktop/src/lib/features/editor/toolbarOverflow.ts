/**
 * Toolbar overflow planning.
 *
 * The format toolbar keeps every tool in a fixed order and hides the trailing
 * ones only when the bar is too narrow (horizontal) or too short (vertical).
 * Hidden tools collapse into a single "更多" trigger whose popup is rendered
 * with the same context-menu UI and reveal motion as the right-click menu.
 *
 * Layout is uniform: every tool button is 28px along the main axis; separate
 * groups cost a small separator. Everything here is pure and unit tested.
 */

import type { ToolbarOrientation } from './toolbarPosition';

/** Main-axis size of one tool or the overflow trigger (px). */
export const TOOLBAR_TOOL_SIZE = 28;

/** Separator cost between tool groups (horizontal: gap + border + padding). */
export const TOOLBAR_H_SEPARATOR = 9;

/** Separator cost between tool groups (vertical: gap + border + padding). */
export const TOOLBAR_V_SEPARATOR = 8;

export interface ToolbarOverflowGroup<Item> {
  label: string;
  items: Item[];
}

export interface ToolbarOverflowPlan<Group> {
  /** Groups with the tools that stay directly on the bar. */
  visibleGroups: Group[];
  /** Groups with the tools collapsed into the "更多" menu (empty when all fit). */
  hiddenGroups: Group[];
  hiddenCount: number;
}

function separator(orientation: ToolbarOrientation): number {
  return orientation === 'vertical' ? TOOLBAR_V_SEPARATOR : TOOLBAR_H_SEPARATOR;
}

/**
 * Split `groups` into visible and hidden tools.
 *
 * `available` is the space along the main axis (content box, excluding the
 * toolbar's own move handle / padding). A non-positive value means the layout
 * has not been measured yet (jsdom / first paint): every tool stays visible.
 * When everything does not fit, room is reserved for the 28px "更多" trigger
 * (plus one group separator when at least one tool remains visible).
 */
export function planToolbarOverflow<Group extends ToolbarOverflowGroup<unknown>>(
  groups: readonly Group[],
  orientation: ToolbarOrientation,
  available: number,
): ToolbarOverflowPlan<Group> {
  const nonEmpty = groups.filter((group) => group.items.length > 0);
  const allCount = nonEmpty.reduce((sum, group) => sum + group.items.length, 0);
  const allVisible = (): ToolbarOverflowPlan<Group> => ({
    visibleGroups: groups
      .filter((group) => group.items.length > 0)
      .map((group) => ({
        ...group,
        items: [...group.items],
      })),
    hiddenGroups: [],
    hiddenCount: 0,
  });
  if (allCount === 0 || available <= 0) return allVisible();

  const sep = separator(orientation);
  const fullWidth =
    allCount * TOOLBAR_TOOL_SIZE + Math.max(0, nonEmpty.length - 1) * sep;
  if (fullWidth <= available) return allVisible();

  // Overflow: reserve the trigger button, plus the separator before its group
  // only when at least one tool stays visible before it.
  let remaining = available - TOOLBAR_TOOL_SIZE;
  let visibleCount = 0;
  for (const group of nonEmpty) {
    let groupTaken = 0;
    for (let index = 0; index < group.items.length; index += 1) {
      const needsSeparator = visibleCount > 0 && groupTaken === 0 ? sep : 0;
      if (TOOLBAR_TOOL_SIZE + needsSeparator > remaining) break;
      remaining -= TOOLBAR_TOOL_SIZE + needsSeparator;
      visibleCount += 1;
      groupTaken += 1;
    }
    if (groupTaken < group.items.length) break;
  }

  const visibleGroups: Group[] = [];
  const hiddenGroups: Group[] = [];
  let cursor = 0;
  for (const group of groups) {
    const visible: unknown[] = [];
    const hidden: unknown[] = [];
    for (const item of group.items) {
      if (cursor < visibleCount) {
        visible.push(item);
        cursor += 1;
      } else {
        hidden.push(item);
      }
    }
    if (visible.length > 0) {
      visibleGroups.push({ ...group, items: visible as Group['items'] });
    }
    if (hidden.length > 0) {
      hiddenGroups.push({ ...group, items: hidden as Group['items'] });
    }
  }
  return {
    visibleGroups,
    hiddenGroups,
    hiddenCount: allCount - visibleCount,
  };
}
