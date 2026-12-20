import { describe, expect, it } from 'vitest';
import { contextUsageFor, estimateTextTokens, formatTokenCount } from './aiContextUsage';
import { applyAiEvent, createConversation, withUserTurn, type AiConversation } from './aiChatModel';
import type { AiImage } from './aiImages';

function event(kind: string, extra: Record<string, unknown> = {}) {
  return { request_id: 'r', session_id: 's', kind, ...extra } as Parameters<typeof applyAiEvent>[2];
}

const IMAGE: AiImage = { dataUrl: 'data:image/png;base64,AAAA', mime: 'image/png' };

describe('ai context usage ring model', () => {
  it('estimates tokens from conversation text and images when no usage is reported', () => {
    let conversation = createConversation();
    const started = withUserTurn(conversation, '一二三四五六七八', 1000, [IMAGE]);
    conversation = started.conversation;
    const usage = contextUsageFor(conversation, 65_536);
    // 8 chars ≈ 2 tokens + 1 image ≈ 800 tokens + empty streaming assistant.
    expect(usage.used).toBe(802);
    expect(usage.limit).toBe(65_536);
    expect(usage.percent).toBe(1);
    expect(usage.level).toBe('normal');
    expect(usage.label).toBe('上下文已用 802 / 65.5K（1%）');
  });

  it('prefers the latest usage tokens and adds estimates for newer messages', () => {
    let conversation: AiConversation = createConversation();
    const first = withUserTurn(conversation, '第一问', 1000);
    conversation = applyAiEvent(first.conversation, first.assistantId, event('usage', {
      prompt_tokens: 8000, completion_tokens: 234, total_tokens: 8234,
    })).conversation;
    conversation = applyAiEvent(conversation, first.assistantId, event('done', { content: '第一答' })).conversation;
    const usage = contextUsageFor(conversation, 65_536);
    expect(usage.used).toBe(8234);
    expect(usage.label).toBe('上下文已用 8.2K / 65.5K（13%）');

    // Sending a new message updates the estimate immediately (before usage arrives).
    const second = withUserTurn(conversation, '第二问的内容更长一些', 2000);
    conversation = second.conversation;
    const afterSend = contextUsageFor(conversation, 65_536);
    expect(afterSend.used).toBeGreaterThan(8234);
    expect(afterSend.used).toBeLessThan(8300);

    // A new usage event replaces the estimate with the provider-reported total.
    conversation = applyAiEvent(conversation, second.assistantId, event('usage', {
      prompt_tokens: 10_000, completion_tokens: 500, total_tokens: 10_500,
    })).conversation;
    expect(contextUsageFor(conversation, 65_536).used).toBe(10_500);
  });

  it('switches to warning and danger levels near the limit', () => {
    let conversation = createConversation();
    const started = withUserTurn(conversation, '问', 1000);
    conversation = started.conversation;
    const withUsage = (total: number) =>
      contextUsageFor(
        applyAiEvent(conversation, started.assistantId, event('usage', {
          prompt_tokens: total, completion_tokens: 0, total_tokens: total,
        })).conversation,
        10_000,
      );
    expect(withUsage(5_000)).toMatchObject({ level: 'normal', percent: 50 });
    expect(withUsage(7_500)).toMatchObject({ level: 'warning', percent: 75 });
    expect(withUsage(9_000)).toMatchObject({ level: 'danger', percent: 90 });
    const over = withUsage(12_000);
    expect(over.level).toBe('danger');
    expect(over.percent).toBe(100);
    expect(over.fraction).toBe(1);
  });

  it('reports an unknown level when context_length is missing or zero', () => {
    let conversation = createConversation();
    const started = withUserTurn(conversation, '你好', 1000);
    conversation = started.conversation;
    for (const limit of [null, undefined, 0, -1, Number.NaN]) {
      const usage = contextUsageFor(conversation, limit);
      expect(usage.limit).toBe(0);
      expect(usage.level).toBe('unknown');
      expect(usage.fraction).toBe(0);
      expect(usage.label).toContain('未配置上下文长度');
    }
    expect(contextUsageFor(null, 1000)).toMatchObject({ used: 0, limit: 1000, percent: 0, level: 'normal' });
  });

  it('formats token counts with K/M units and plain numbers below 1K', () => {
    expect(formatTokenCount(0)).toBe('0');
    expect(formatTokenCount(850)).toBe('850');
    expect(formatTokenCount(999)).toBe('999');
    expect(formatTokenCount(1000)).toBe('1K');
    expect(formatTokenCount(1200)).toBe('1.2K');
    expect(formatTokenCount(1500)).toBe('1.5K');
    expect(formatTokenCount(8234)).toBe('8.2K');
    expect(formatTokenCount(65_536)).toBe('65.5K');
    expect(formatTokenCount(999_499)).toBe('999.5K');
    expect(formatTokenCount(1_000_000)).toBe('1M');
    expect(formatTokenCount(1_100_000)).toBe('1.1M');
    expect(formatTokenCount(Number.NaN)).toBe('0');
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('abcdefgh')).toBe(2);
    expect(estimateTextTokens('中文四个')).toBe(1);
  });
});
