/**
 * Windowing math for the AI conversation list.
 *
 * Long conversations (and single assistant turns with dozens of tool cards)
 * only mount the items near the viewport. Heights of mounted items are
 * measured by the panel and cached; items that were never measured fall back
 * to deterministic estimates so the spacer heights stay stable between
 * renders. Everything here is pure so the window boundaries are unit tested
 * without a DOM.
 */
import type { AiMessage, AiPart } from './aiChatModel';

/** Conversations with more messages than this render only a window. */
export const AI_VIRTUAL_MESSAGE_THRESHOLD = 12;
/** Assistant turns with more parts than this render only a window of parts. */
export const AI_VIRTUAL_PART_THRESHOLD = 16;
/** Gap between messages (matches `.ai-messages { gap }`). */
export const AI_MESSAGE_GAP = 16;
/** Gap between parts inside an assistant message (matches `.ai-message-body { gap }`). */
export const AI_PART_GAP = 8;
/** Overscan above/below the message viewport, in px. */
export const AI_WINDOW_OVERSCAN = 600;
/** Overscan for parts inside a tall message, in px. */
export const AI_PART_OVERSCAN = 400;
/** Used when the scroll container has no layout yet (jsdom, first mount). */
export const AI_FALLBACK_VIEWPORT_HEIGHT = 600;

export interface VirtualWindow {
  /** First rendered item index (inclusive). */
  start: number;
  /** One past the last rendered item index. */
  end: number;
  /** Space above the first rendered item, including one gap before it. */
  topHeight: number;
  /** Space below the last rendered item, including one gap after it. */
  bottomHeight: number;
}

export interface VirtualWindowInput<T> {
  items: readonly T[];
  heightOf: (item: T, index: number) => number;
  scrollTop: number;
  viewportHeight: number;
  gap: number;
  overscan: number;
  /**
   * Pin the window to the end of the list (auto-follow). The visible band is
   * derived from the total content height so a stale scrollTop never drops the
   * newest message.
   */
  pinnedEnd?: boolean;
}

/** Stable identity for a message part inside one assistant message. */
export function partKeyFor(part: AiPart, index: number): string {
  return part.kind === 'tool' ? `${part.callId}-${index}` : `text-${index}`;
}

export function shouldVirtualizeMessages(count: number): boolean {
  return count > AI_VIRTUAL_MESSAGE_THRESHOLD;
}

export function shouldVirtualizeParts(count: number): boolean {
  return count > AI_VIRTUAL_PART_THRESHOLD;
}

/** Rough height of a Markdown text part at the panel's reading width. */
export function estimateTextHeight(text: string): number {
  if (!text) return 0;
  const lines = text.split('\n');
  let wrapped = 0;
  for (const line of lines) {
    // ~30 CJK/latin mixed characters per line at 13px in the ~300px panel.
    wrapped += Math.max(1, Math.ceil(line.length / 30));
  }
  return Math.max(22, Math.min(12_000, wrapped * 22 + 10));
}

/** Rough height of one part (tool card or Markdown block). */
export function estimatePartHeight(part: AiPart): number {
  if (part.kind === 'text') return estimateTextHeight(part.text);
  let height = 56;
  if (part.summary) height += 20 + Math.min(80, Math.ceil(part.summary.length / 30) * 18);
  if (part.status === 'running' && part.arguments != null) height += 20;
  if (part.mutated && part.status === 'done') height += 24;
  return height;
}

/** Rough height of a whole message (used until it is measured). */
export function estimateMessageHeight(message: AiMessage): number {
  if (message.role === 'user') {
    if (message.compaction) return 64;
    const text = message.content ?? '';
    const lines = Math.max(text ? 1 : 0, Math.ceil(text.length / 30));
    const imageHeight = (message.images?.length ?? 0) > 0 ? 104 : 0;
    return Math.max(42, 26 + imageHeight + Math.min(600, lines * 22));
  }
  let height = 28; // head + gap
  if (message.reasoning) {
    height += 34 + Math.min(400, Math.ceil(message.reasoning.length / 30) * 20);
  }
  if (message.parts.length === 0) {
    if (!message.reasoning) height += 24;
  } else {
    for (const part of message.parts) height += estimatePartHeight(part) + AI_PART_GAP;
  }
  if (message.status === 'cancelled' || message.status === 'error') height += 24;
  if (message.usage) height += 18;
  return Math.max(64, Math.min(20_000, height));
}

/** Compute which items to mount and the spacer heights around them. */
export function computeVirtualWindow<T>(input: VirtualWindowInput<T>): VirtualWindow {
  const { items, heightOf, scrollTop, viewportHeight, gap, overscan, pinnedEnd = false } = input;
  const count = items.length;
  if (count === 0) return { start: 0, end: 0, topHeight: 0, bottomHeight: 0 };

  const heights = new Array<number>(count);
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    const raw = heightOf(items[i], i);
    const height = Math.max(1, Number.isFinite(raw) ? Math.round(raw) : 1);
    heights[i] = height;
    total += height + (i < count - 1 ? gap : 0);
  }

  const viewport = viewportHeight > 0 ? viewportHeight : AI_FALLBACK_VIEWPORT_HEIGHT;
  let bandTop: number;
  let bandBottom: number;
  if (pinnedEnd) {
    bandTop = total - viewport - overscan;
    bandBottom = total + overscan;
  } else {
    bandTop = scrollTop - overscan;
    bandBottom = scrollTop + viewport + overscan;
  }

  let y = 0;
  let start = -1;
  let end = 0;
  for (let i = 0; i < count; i += 1) {
    const top = y;
    const bottom = y + heights[i];
    if (bottom > bandTop && top < bandBottom) {
      if (start === -1) start = i;
      end = i + 1;
    }
    y = bottom + gap;
  }
  if (start === -1) {
    // The band sits above or below the whole list: clamp to the nearest edge.
    if (bandTop <= 0) {
      start = 0;
      end = 1;
    } else {
      start = count - 1;
      end = count;
    }
  }

  let topHeight = 0;
  for (let i = 0; i < start; i += 1) topHeight += heights[i] + gap;
  let bottomHeight = 0;
  for (let i = end; i < count; i += 1) bottomHeight += heights[i] + gap;
  return { start, end, topHeight, bottomHeight };
}
