/**
 * Automatic context compaction (Claude Code style auto-compact).
 *
 * When the context window reaches 80% of the configured model limit, the
 * oldest ~30% of the conversation (grouped by user turns so tool calls and
 * their results stay together) is summarised into a single "上下文摘要"
 * message, keeping the most recent ~70% of the context intact. The summary
 * request is a lightweight one-shot backend call (no tools, no tool cards).
 */

import {
  type AiCompactionMeta,
  type AiConversation,
  type AiMessage,
} from './aiChatModel';
import { contextUsageFor, estimateMessageTokens } from './aiContextUsage';

/** Trigger compaction when reported/estimated usage reaches this ratio. */
export const AI_AUTO_COMPACT_RATIO = 0.8;
/** Share of the oldest conversation tokens to compact into the summary. */
export const AI_COMPACT_OLD_RATIO = 0.3;
/** Target max characters for the generated summary. */
export const AI_COMPACTION_MAX_CHARS = 1200;
/** Maximum characters of the transcript sent to the summary model. */
export const AI_COMPACTION_MAX_TRANSCRIPT_CHARS = 60_000;

export interface MessageGroup {
  messages: AiMessage[];
  tokens: number;
}

export interface CompactionPlan {
  groups: MessageGroup[];
  oldMessages: AiMessage[];
  keptMessages: AiMessage[];
  oldGroups: number;
  keptGroups: number;
  oldTokens: number;
  keptTokens: number;
  totalTokens: number;
}

function clipChars(text: string, limit: number): string {
  const trimmed = text.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= limit) return trimmed;
  return `${chars.slice(0, limit).join('')}…`;
}

/** Group contiguous messages into user turns (assistant replies/tools attach to the user turn). */
export function groupMessagesForCompaction(messages: readonly AiMessage[]): MessageGroup[] {
  const groups: AiMessage[][] = [];
  let current: AiMessage[] = [];
  const flush = () => {
    if (current.length > 0) {
      groups.push(current);
      current = [];
    }
  };
  for (const message of messages) {
    if (message.role === 'user') {
      flush();
      current = [message];
    } else if (current.length === 0) {
      current = [message];
    } else {
      current.push(message);
    }
  }
  flush();
  return groups.map((group) => ({
    messages: group,
    tokens: group.reduce((sum, message) => sum + estimateMessageTokens(message), 0),
  }));
}

/** Whether automatic compaction should run for this conversation. */
export function shouldAutoCompact(
  conversation: AiConversation | null | undefined,
  contextLength: number | null | undefined,
): boolean {
  if (!conversation) return false;
  if (typeof contextLength !== 'number' || !Number.isFinite(contextLength) || contextLength <= 0) {
    return false;
  }
  const usage = contextUsageFor(conversation, contextLength);
  if (usage.limit <= 0) return false;
  return usage.used >= usage.limit * AI_AUTO_COMPACT_RATIO;
}

/**
 * Choose the oldest ~30% of the conversation (by estimated tokens) to
 * summarise while keeping the recent ~70% grouped and intact. Returns null
 * when there is no safe split (fewer than two user-turn groups).
 */
export function planCompaction(
  messages: readonly AiMessage[],
  oldRatio: number = AI_COMPACT_OLD_RATIO,
): CompactionPlan | null {
  const groups = groupMessagesForCompaction(messages);
  if (groups.length < 2) return null;
  const totalTokens = groups.reduce((sum, group) => sum + group.tokens, 0);
  if (totalTokens <= 0) return null;
  const target = totalTokens * Math.min(0.5, Math.max(0.1, oldRatio));
  let bestCut = 1;
  let bestDiff = Number.POSITIVE_INFINITY;
  let accumulated = 0;
  for (let cut = 1; cut < groups.length; cut += 1) {
    accumulated += groups[cut - 1].tokens;
    const diff = Math.abs(accumulated - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestCut = cut;
    }
  }
  const oldGroups = groups.slice(0, bestCut);
  const keptGroups = groups.slice(bestCut);
  const oldMessages = oldGroups.flatMap((group) => group.messages);
  const keptMessages = keptGroups.flatMap((group) => group.messages);
  if (oldMessages.length === 0 || keptMessages.length === 0) return null;
  const oldTokens = oldGroups.reduce((sum, group) => sum + group.tokens, 0);
  const keptTokens = keptGroups.reduce((sum, group) => sum + group.tokens, 0);
  return {
    groups,
    oldMessages,
    keptMessages,
    oldGroups: oldGroups.length,
    keptGroups: keptGroups.length,
    oldTokens,
    keptTokens,
    totalTokens,
  };
}

function argumentSummary(args: unknown): string {
  if (args == null) return '';
  try {
    const text = JSON.stringify(args);
    return typeof text === 'string' ? clipChars(text, 500) : '';
  } catch {
    return '';
  }
}

/** Plain-text transcript of the old conversation slice for the summary model. */
export function buildCompactionTranscript(messages: readonly AiMessage[]): string {
  const chunks: string[] = [];
  for (const message of messages) {
    if (message.compaction) {
      const summary = message.compaction.summary?.trim();
      if (summary) chunks.push(`[此前上下文摘要]\n${clipChars(summary, 4000)}`);
      continue;
    }
    if (message.role === 'user') {
      const content = clipChars(message.content ?? '', 4000);
      const imageNote = message.images?.length
        ? `[用户发送了 ${message.images.length} 张图片]`
        : '';
      const body = [content, imageNote].filter(Boolean).join('\n');
      if (body) chunks.push(`[用户]\n${body}`);
      continue;
    }
    if (message.reasoning) {
      chunks.push(`[助手思考]\n${clipChars(message.reasoning, 800)}`);
    }
    for (const part of message.parts) {
      if (part.kind === 'text') {
        const text = clipChars(part.text, 4000);
        if (text) chunks.push(`[助手]\n${text}`);
      } else {
        const args = argumentSummary(part.arguments);
        const result = clipChars(part.summary || (part.status === 'running' ? '执行中' : part.status), 500);
        const mutated = part.mutated ? '\n（已修改笔记）' : '';
        chunks.push(
          `[工具调用] ${part.label || part.name}（${part.name}）\n参数：${args || '（无）'}\n结果：${result}${mutated}`,
        );
      }
    }
  }
  const transcript = chunks.join('\n\n').trim();
  if (Array.from(transcript).length <= AI_COMPACTION_MAX_TRANSCRIPT_CHARS) return transcript;
  return `${Array.from(transcript).slice(0, AI_COMPACTION_MAX_TRANSCRIPT_CHARS).join('')}\n\n…（后续内容较长，已省略）`;
}

function stripUsage(messages: readonly AiMessage[]): AiMessage[] {
  return messages.map((message) => {
    if (!message.usage) return message;
    const { usage: _usage, ...rest } = message;
    return rest;
  });
}

export interface ApplyCompactionOptions {
  now?: number;
  /** Summary call failed: trim the old slice without a model summary. */
  fallback?: boolean;
  error?: string;
}

/**
 * Build the compacted conversation: a new "上下文摘要" message at the start
 * (new context anchor) followed by the kept recent messages. Usage counters
 * on kept historical messages are cleared so the context ring recomputes
 * from the compacted conversation instead of reusing stale pre-compaction
 * prompt counts.
 */
export function applyCompaction(
  conversation: AiConversation,
  plan: CompactionPlan,
  summary: string,
  options: ApplyCompactionOptions = {},
): AiConversation {
  const now = options.now ?? Date.now();
  const fallback = options.fallback === true;
  const summaryText = fallback ? '' : summary.trim();
  const kept = stripUsage(plan.keptMessages);
  const baseMeta = (tokensAfter: number): AiCompactionMeta => ({
    kind: 'compaction',
    summary: summaryText,
    compactedAt: now,
    compactedMessages: plan.oldMessages.length,
    keptMessages: kept.length,
    tokensBefore: plan.totalTokens,
    tokensAfter,
    ...(fallback ? { fallback: true } : {}),
    ...(fallback && options.error ? { error: options.error } : {}),
  });
  const makeMessage = (tokensAfter: number): AiMessage => ({
    id: `msg-compact-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    role: 'user',
    content: fallback ? '' : summaryText,
    parts: [],
    compaction: baseMeta(tokensAfter),
  });
  const provisional = makeMessage(0);
  const tokensAfter =
    estimateMessageTokens(provisional) +
    kept.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  const summaryMessage = makeMessage(tokensAfter);
  return {
    ...conversation,
    messages: [summaryMessage, ...kept],
    updatedAt: now,
  };
}

/** Human-readable notice for a compaction failure / anti-repeat state. */
export function compactionFailureNotice(count: number): string {
  return `上下文摘要生成失败，已仅裁剪最早的 ${count} 条消息以继续`;
}
