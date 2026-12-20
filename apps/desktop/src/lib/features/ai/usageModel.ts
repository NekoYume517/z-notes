/**
 * Pure presentation helpers for the settings "用量" page. No chart library:
 * the daily token chart is rendered as inline SVG bars from these numbers.
 */

import type { AiUsageSummaryDto } from '../../ipc/bindings';

/** Format an integer token count with thousands separators. */
export function formatTokens(value: number): string {
  const rounded = Math.max(0, Math.round(Number.isFinite(value) ? value : 0));
  const digits = String(rounded);
  let out = '';
  for (let i = 0; i < digits.length; i += 1) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ',';
    out += digits[i];
  }
  return out;
}

/** Compact token label for chart axes (`0`, `1.2k`, `3.4M`). */
export function formatCompactTokens(value: number): string {
  const n = Math.max(0, Number.isFinite(value) ? value : 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

/** Whether the summary has any recorded requests. */
export function hasUsage(summary: Pick<AiUsageSummaryDto, 'totals'>): boolean {
  return (summary.totals?.requests ?? 0) > 0;
}

export interface DailyBar {
  date: string;
  /** Short axis label (`MM-DD`). */
  label: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Bar height in pixels for the given chart height. */
  height: number;
  /** 0..1 ratio against the busiest day. */
  ratio: number;
}

/**
 * Daily bar model for the token chart. Zero-usage days keep a small baseline
 * (2px when the range has data) so the axis still reads as a calendar.
 */
export function dailyBars(
  summary: Pick<AiUsageSummaryDto, 'daily'>,
  chartHeight = 120,
): DailyBar[] {
  const daily = Array.isArray(summary.daily) ? summary.daily : [];
  const max = daily.reduce((peak, day) => Math.max(peak, Number(day.total_tokens) || 0), 0);
  return daily.map((day) => {
    const total = Math.max(0, Number(day.total_tokens) || 0);
    const ratio = max > 0 ? total / max : 0;
    const height = max > 0 ? (total > 0 ? Math.max(3, Math.round(ratio * chartHeight)) : 2) : 2;
    const label = day.date.length >= 10 ? day.date.slice(5) : day.date;
    return {
      date: day.date,
      label,
      requests: Number(day.requests) || 0,
      promptTokens: Number(day.prompt_tokens) || 0,
      completionTokens: Number(day.completion_tokens) || 0,
      totalTokens: total,
      height,
      ratio,
    };
  });
}

export interface ModelShareRow {
  provider: string;
  model: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Share of total tokens (or of requests when tokens are all zero), 0..100. */
  percent: number;
}

/** Per-model rows with percentage shares (sorted as received). */
export function modelShareRows(summary: Pick<AiUsageSummaryDto, 'by_model'>): ModelShareRow[] {
  const rows = Array.isArray(summary.by_model) ? summary.by_model : [];
  const totalTokens = rows.reduce((sum, row) => sum + (Number(row.total_tokens) || 0), 0);
  const totalRequests = rows.reduce((sum, row) => sum + (Number(row.requests) || 0), 0);
  return rows.map((row) => {
    const tokens = Math.max(0, Number(row.total_tokens) || 0);
    const requests = Math.max(0, Number(row.requests) || 0);
    const percent =
      totalTokens > 0
        ? (tokens / totalTokens) * 100
        : totalRequests > 0
          ? (requests / totalRequests) * 100
          : 0;
    return {
      provider: row.provider,
      model: row.model || '未知模型',
      requests,
      promptTokens: Math.max(0, Number(row.prompt_tokens) || 0),
      completionTokens: Math.max(0, Number(row.completion_tokens) || 0),
      totalTokens: tokens,
      percent: Math.round(percent * 10) / 10,
    };
  });
}

/** Provider display label used in the usage table. */
export function providerLabel(provider: string): string {
  if (provider === 'deepseek') return 'DeepSeek 官方';
  if (provider === 'custom') return '自定义 API';
  return provider || '未知服务商';
}

/** Max bar value (for the chart's top axis label). */
export function maxDailyTotal(summary: Pick<AiUsageSummaryDto, 'daily'>): number {
  return (summary.daily ?? []).reduce((max, day) => Math.max(max, Number(day.total_tokens) || 0), 0);
}
