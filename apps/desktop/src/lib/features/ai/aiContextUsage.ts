/**
 * Context-window usage for the AI composer ring: prefers the most recent
 * request's reported `usage` tokens and adds a rough estimate for messages
 * sent after that usage; falls back to estimating the whole conversation.
 */

import type { AiConversation, AiMessage } from './aiChatModel';

export type AiContextLevel = 'normal' | 'warning' | 'danger' | 'unknown';

export interface AiContextUsage {
  used: number;
  limit: number;
  /** Integer percentage (0–100). */
  percent: number;
  /** Clamped 0–1 fraction used for the SVG ring dash. */
  fraction: number;
  level: AiContextLevel;
  /** Accessible label / tooltip, e.g. `上下文已用 8.2K / 65.5K（13%）`. */
  label: string;
}

export const AI_CONTEXT_WARNING_RATIO = 0.75;
export const AI_CONTEXT_DANGER_RATIO = 0.9;
/** Rough token cost of one attached image in the context window. */
export const AI_IMAGE_TOKEN_ESTIMATE = 800;

function compactScaled(value: number, unit: 'K' | 'M'): string {
  const scaled = value / (unit === 'M' ? 1_000_000 : 1_000);
  return `${scaled.toFixed(1).replace(/\.0$/, '')}${unit}`;
}

/** Compact token count: below 1K plain (`850`), then K/M (`1.2K`, `65.5K`, `1.1M`). */
export function formatTokenCount(value: number): string {
  const n = Math.max(0, Number.isFinite(value) ? Math.round(value) : 0);
  if (n >= 1_000_000) return compactScaled(n, 'M');
  if (n >= 1_000) {
    const k = Number((n / 1_000).toFixed(1));
    if (k >= 1_000) return compactScaled(k * 1_000, 'M');
    return `${k.toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(n);
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const chars = Array.from(text).length;
  return chars === 0 ? 0 : Math.ceil(chars / 4);
}

export function estimateMessageTokens(message: AiMessage): number {
  if (message.compaction) {
    return estimateTextTokens(message.compaction.summary ?? '');
  }
  if (message.role === 'user') {
    let tokens = estimateTextTokens(message.content ?? '');
    tokens += (message.images?.length ?? 0) * AI_IMAGE_TOKEN_ESTIMATE;
    return tokens;
  }
  let tokens = 0;
  if (message.reasoning) tokens += estimateTextTokens(message.reasoning);
  for (const part of message.parts) {
    if (part.kind === 'text') tokens += estimateTextTokens(part.text);
    else {
      tokens += 24;
      try {
        if (part.arguments != null) tokens += estimateTextTokens(JSON.stringify(part.arguments));
        if (part.summary) tokens += estimateTextTokens(part.summary);
      } catch {
        /* ignore unserialisable tool arguments */
      }
    }
  }
  return tokens;
}

export function contextUsageFor(
  conversation: AiConversation | null | undefined,
  contextLength: number | null | undefined,
): AiContextUsage {
  const limit =
    typeof contextLength === 'number' && Number.isFinite(contextLength) && contextLength > 0
      ? Math.floor(contextLength)
      : 0;
  const messages = conversation?.messages ?? [];
  let used = 0;
  let usageIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'assistant' || !message.usage) continue;
    const total =
      message.usage.totalTokens
      || message.usage.promptTokens + message.usage.completionTokens;
    if (total > 0) {
      used = total;
      usageIndex = index;
      break;
    }
  }
  if (usageIndex >= 0) {
    for (let index = usageIndex + 1; index < messages.length; index += 1) {
      const message = messages[index];
      if (message.role === 'user') {
        used += estimateMessageTokens(message);
      } else if (message.status === 'streaming') {
        // Count partial streamed text so the ring moves while a reply streams.
        used += estimateMessageTokens(message);
      }
    }
  } else {
    for (const message of messages) {
      if (message.role === 'user') used += estimateMessageTokens(message);
      else if (message.status !== 'error') used += estimateMessageTokens(message);
    }
  }
  used = Math.max(0, Math.round(used));
  if (limit <= 0) {
    return {
      used,
      limit: 0,
      percent: 0,
      fraction: 0,
      level: 'unknown',
      label: `上下文已用约 ${formatTokenCount(used)} tokens（未配置上下文长度）`,
    };
  }
  const ratio = used / limit;
  const percent = Math.min(100, Math.round(ratio * 100));
  const level: AiContextLevel =
    ratio >= AI_CONTEXT_DANGER_RATIO
      ? 'danger'
      : ratio >= AI_CONTEXT_WARNING_RATIO
        ? 'warning'
        : 'normal';
  return {
    used,
    limit,
    percent,
    fraction: Math.max(0, Math.min(1, ratio)),
    level,
    label: `上下文已用 ${formatTokenCount(used)} / ${formatTokenCount(limit)}（${percent}%）`,
  };
}
