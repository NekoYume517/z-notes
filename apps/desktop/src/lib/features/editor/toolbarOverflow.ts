/**
 * Toolbar overflow planning.
 *
 * The format toolbar keeps a fixed visual order. Each tool also has an
 * internal importance weight: when the bar is too narrow (horizontal) or too
 * short (vertical), the lowest-weight tools move into the "更多" menu first,
 * while the remaining tools keep their original relative order. Hidden tools
 * stay mounted in the DOM (with a `collapsed` state handled by CSS) so the
 * layout can animate smoothly whenever the visible set changes.
 */

import type { ToolbarOrientation } from './toolbarPosition';

/** Main-axis size of one tool or the overflow trigger (square, px). */
export const TOOLBAR_TOOL_SIZE = 32;

/** Separator cost between tool groups (horizontal: gap + border + padding). */
export const TOOLBAR_H_SEPARATOR = 9;

/** Separator cost between tool groups (vertical: gap + border + padding). */
export const TOOLBAR_V_SEPARATOR = 8;

export interface ToolbarOverflowGroup<Item> {
  label: string;
  items: Item[];
}

export interface ToolbarOverflowPlan<Group> {
  /** Groups with the tools that stay directly on the bar (original order). */
  visibleGroups: Group[];
  /** Groups with the tools collapsed into the "更多" menu (original order). */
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
 *
 * When everything does not fit, room is reserved for the 32px "更多" trigger
 * (plus one separator when at least one tool stays visible). Then tools are
 * moved into the hidden set in ascending `weightOf` order — ties hide the
 * later tool first — until the visible subset plus the trigger fits. Visible
 * and hidden groups both preserve the original item order.
 */
export function planToolbarOverflow<Item, Group extends { label: string; items: Item[] }>(
  groups: readonly Group[],
  orientation: ToolbarOrientation,
  available: number,
  weightOf?: (item: Item) => number,
): ToolbarOverflowPlan<Group> {
  const nonEmpty = groups.filter((group) => group.items.length > 0);
  const allCount = nonEmpty.reduce((sum, group) => sum + group.items.length, 0);
  const allVisible = (): ToolbarOverflowPlan<Group> => ({
    visibleGroups: groups
      .filter((group) => group.items.length > 0)
      .map((group) => ({ ...group, items: [...group.items] })),
    hiddenGroups: [],
    hiddenCount: 0,
  });
  if (allCount === 0 || available <= 0) return allVisible();

  const sep = separator(orientation);
  const weight = weightOf ?? (() => 0);
  // Flat entries in original visual order.
  const entries: Array<{ item: Item; groupIndex: number; index: number; weight: number }> = [];
  groups.forEach((group, groupIndex) => {
    group.items.forEach((item, index) => {
      entries.push({ item, groupIndex, index, weight: weight(item) });
    });
  });

  const costOf = (flags: boolean[]): { cost: number; visible: number } => {
    let visible = 0;
    let visibleGroups = 0;
    let groupOpen = false;
    let groupHasVisible = false;
    for (let i = 0; i < entries.length; i += 1) {
      const { groupIndex } = entries[i];
      if (groupIndex !== entries[i - 1]?.groupIndex) {
        if (groupHasVisible) visibleGroups += 1;
        groupHasVisible = false;
        groupOpen = false;
      }
      groupOpen = true;
      if (flags[i]) {
        visible += 1;
        groupHasVisible = true;
      }
    }
    if (groupOpen && groupHasVisible) visibleGroups += 1;
    return {
      cost: visible * TOOLBAR_TOOL_SIZE + Math.max(0, visibleGroups - 1) * sep,
      visible,
    };
  };

  const visibleFlags = entries.map(() => true);
  const full = costOf(visibleFlags);
  if (full.cost <= available) return allVisible();

  // Overflow: reserve the More trigger (plus a separator when tools remain).
  const fitsWithMore = (): boolean => {
    const { cost, visible } = costOf(visibleFlags);
    const moreCost = TOOLBAR_TOOL_SIZE + (visible > 0 ? sep : 0);
    return cost + moreCost <= available;
  };

  const removalOrder = entries
    .map((entry, index) => ({ index, weight: entry.weight }))
    .sort((a, b) => a.weight - b.weight || b.index - a.index);
  for (const { index } of removalOrder) {
    visibleFlags[index] = false;
    if (fitsWithMore()) break;
  }

  const visibleGroups: Group[] = [];
  const hiddenGroups: Group[] = [];
  let cursor = 0;
  for (const group of groups) {
    const visible: Item[] = [];
    const hidden: Item[] = [];
    for (const item of group.items) {
      if (visibleFlags[cursor]) visible.push(item);
      else hidden.push(item);
      cursor += 1;
    }
    if (visible.length > 0) visibleGroups.push({ ...group, items: visible });
    if (hidden.length > 0) hiddenGroups.push({ ...group, items: hidden });
  }
  return {
    visibleGroups,
    hiddenGroups,
    hiddenCount: allCount - visibleGroups.reduce((sum, group) => sum + group.items.length, 0),
  };
}
