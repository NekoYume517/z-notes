/**
 * Note-type switching rules (node N36) — the frontend mirror of the core
 * `znotes_core::db::note_type` planner.
 *
 * The backend owns the actual content migration; this module decides, before a
 * request is sent, whether a switch is allowed (the whiteboard guard) and
 * whether it is lossy enough that the UI must ask for confirmation first. It is
 * pure, so the rules are unit-tested without a WebView or IPC.
 */

import { NOTE_TYPE_META, type NoteType } from './types';

/** The minimal block shape the rules read (a subset of the editor's block DTO). */
export interface SwitchBlock {
  block_type: string;
  props?: string | null;
}

/** One warning about a lossy switch, matching the Rust `SwitchWarning`. */
export interface SwitchWarning {
  /** Stable key, e.g. `order_lost`. */
  code: string;
  /** Human sentence shown in the confirmation dialog. */
  message: string;
}

/** What the UI should do for a proposed switch. */
export interface SwitchDecision {
  /** `false` when the target is blocked (e.g. whiteboard without headings). */
  allowed: boolean;
  /** Why a switch is blocked (only set when `allowed` is false). */
  reason: string | null;
  /** `true` when the switch is lossy and must be confirmed first. */
  requiresConfirmation: boolean;
  /** The warning to show, when `requiresConfirmation` is true. */
  warning: SwitchWarning | null;
}

/** The warning text for the lossy board grouping — kept in sync with the core. */
export const ORDER_LOST_WARNING: SwitchWarning = {
  code: 'order_lost',
  message:
    '看板按完成状态分列（未完成 / 已完成），任务的手写顺序会被打乱；切回任务后无法恢复原来的排列。',
};

/** The reason a whiteboard switch is blocked without headings. */
export const WHITEBOARD_NEEDS_HEADINGS =
  '白板视图仅对含标题结构的笔记开放（至少需要一个标题块）。';

/** Whether a block set has any heading structure the whiteboard can use. */
export function hasHeadingStructure(blocks: readonly SwitchBlock[]): boolean {
  return blocks.some(
    (block) => block.block_type === 'heading' || propsLevel(block.props) > 0,
  );
}

/** Read `level` out of a props JSON string (`{"level":2}` → 2), tolerantly. */
function propsLevel(raw: string | null | undefined): number {
  if (!raw) return 0;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const level = (parsed as { level?: unknown }).level;
      return typeof level === 'number' && Number.isFinite(level) ? level : 0;
    }
  } catch {
    // A malformed props blob degrades to "no level" instead of throwing.
  }
  return 0;
}

/** Decide what a switch from `current` to `target` requires. */
export function planSwitch(
  target: NoteType,
  current: NoteType,
  blocks: readonly SwitchBlock[],
): SwitchDecision {
  if (target === current) {
    return {
      allowed: true,
      reason: null,
      requiresConfirmation: false,
      warning: null,
    };
  }
  if (target === 'whiteboard' && !hasHeadingStructure(blocks)) {
    return {
      allowed: false,
      reason: WHITEBOARD_NEEDS_HEADINGS,
      requiresConfirmation: false,
      warning: null,
    };
  }
  if (target === 'board') {
    return {
      allowed: true,
      reason: null,
      requiresConfirmation: true,
      warning: ORDER_LOST_WARNING,
    };
  }
  return {
    allowed: true,
    reason: null,
    requiresConfirmation: false,
    warning: null,
  };
}

/** The imperative verb for confirming a switch to `target` (e.g. 「切换为看板」). */
export function switchConfirmLabel(target: NoteType): string {
  return `切换为${NOTE_TYPE_META[target].label}`;
}
