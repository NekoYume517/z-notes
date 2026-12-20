import { describe, expect, it } from 'vitest';
import type { AiUsageSummaryDto } from '../../ipc/bindings';
import {
  dailyBars,
  formatCompactTokens,
  formatTokens,
  hasUsage,
  maxDailyTotal,
  modelShareRows,
  providerLabel,
} from './usageModel';

function summary(overrides: Partial<AiUsageSummaryDto> = {}): AiUsageSummaryDto {
  return {
    days: 7,
    start_date: '2026-12-14',
    end_date: '2026-12-20',
    totals: { requests: 3, prompt_tokens: 350, completion_tokens: 80, total_tokens: 430 },
    daily: [
      { date: '2026-12-14', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      { date: '2026-12-15', requests: 1, prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      { date: '2026-12-16', requests: 2, prompt_tokens: 250, completion_tokens: 60, total_tokens: 310 },
    ],
    by_model: [
      { provider: 'deepseek', model: 'deepseek-chat', requests: 2, prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 },
      { provider: 'custom', model: 'gpt-4o', requests: 1, prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 },
    ],
    ...overrides,
  };
}

describe('usage model helpers', () => {
  it('formats token counts with separators and compact labels', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1000)).toBe('1,000');
    expect(formatTokens(1234567)).toBe('1,234,567');
    expect(formatTokens(Number.NaN)).toBe('0');
    expect(formatCompactTokens(999)).toBe('999');
    expect(formatCompactTokens(1000)).toBe('1K');
    expect(formatCompactTokens(1200)).toBe('1.2K');
    expect(formatCompactTokens(1500)).toBe('1.5K');
    expect(formatCompactTokens(2000)).toBe('2K');
    expect(formatCompactTokens(3_400_000)).toBe('3.4M');
  });

  it('builds daily bars with a zero baseline and proportional heights', () => {
    const bars = dailyBars(summary(), 120);
    expect(bars).toHaveLength(3);
    expect(bars[0]).toMatchObject({ date: '2026-12-14', label: '12-14', totalTokens: 0, height: 2, ratio: 0 });
    expect(bars[2].height).toBe(120);
    expect(bars[1].height).toBe(Math.max(3, Math.round((120 / 310) * 120)));
    expect(bars[2].label).toBe('12-16');
    expect(maxDailyTotal(summary())).toBe(310);
    // Empty summary still yields baseline bars.
    const empty = dailyBars(summary({ daily: [{ date: '2026-12-20', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }] }));
    expect(empty[0].height).toBe(2);
    expect(empty[0].ratio).toBe(0);
  });

  it('computes per-model shares and provider labels', () => {
    const rows = modelShareRows(summary());
    expect(rows[0]).toMatchObject({ model: 'deepseek-chat', provider: 'deepseek', percent: 41.9 });
    expect(rows[1]).toMatchObject({ model: 'gpt-4o', percent: 58.1 });
    expect(providerLabel('deepseek')).toBe('DeepSeek 官方');
    expect(providerLabel('custom')).toBe('自定义 API');
    expect(providerLabel('other')).toBe('other');
    // Token-less data falls back to request shares.
    const byRequests = modelShareRows({
      by_model: [
        { provider: 'deepseek', model: 'a', requests: 1, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        { provider: 'deepseek', model: 'b', requests: 3, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      ],
    });
    expect(byRequests[0].percent).toBe(25);
    expect(byRequests[1].percent).toBe(75);
  });

  it('detects whether a summary has usage', () => {
    expect(hasUsage(summary())).toBe(true);
    expect(hasUsage({ totals: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })).toBe(false);
  });
});
