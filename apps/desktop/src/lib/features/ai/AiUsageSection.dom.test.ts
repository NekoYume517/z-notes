import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { AiUsageSummaryDto } from '../../ipc/bindings';
import type { AiApi } from './aiApi';
import AiUsageSection from './AiUsageSection';

const EMPTY: AiUsageSummaryDto = {
  days: 7,
  start_date: '2026-12-14',
  end_date: '2026-12-20',
  totals: { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  daily: [
    { date: '2026-12-14', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { date: '2026-12-15', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { date: '2026-12-16', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { date: '2026-12-17', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { date: '2026-12-18', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { date: '2026-12-19', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { date: '2026-12-20', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  ],
  by_model: [],
};

const DATA: AiUsageSummaryDto = {
  ...EMPTY,
  totals: { requests: 3, prompt_tokens: 350, completion_tokens: 80, total_tokens: 430 },
  daily: [
    { date: '2026-12-14', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { date: '2026-12-15', requests: 1, prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    { date: '2026-12-16', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { date: '2026-12-17', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { date: '2026-12-18', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { date: '2026-12-19', requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    { date: '2026-12-20', requests: 2, prompt_tokens: 250, completion_tokens: 60, total_tokens: 310 },
  ],
  by_model: [
    { provider: 'deepseek', model: 'deepseek-chat', requests: 2, prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 },
    { provider: 'custom', model: 'gpt-4o', requests: 1, prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 },
  ],
};

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mountSection(api: AiApi) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(createElement(AiUsageSection, { api })));
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return target;
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button ' + text);
  return found;
}

describe('AiUsageSection', () => {
  it('shows zero cards and the empty state when there is no usage', async () => {
    const api = { usageSummary: vi.fn(async () => EMPTY) } as unknown as AiApi;
    const target = mountSection(api);
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-usage-empty"]')).not.toBeNull());
    expect(api.usageSummary).toHaveBeenCalledWith(7);
    expect(target.querySelector('[data-testid="usage-requests"] strong')?.textContent).toBe('0');
    expect(target.querySelector('[data-testid="usage-total"] strong')?.textContent).toBe('0');
    expect(target.querySelector('.ai-usage-chart')).toBeNull();
    expect(target.querySelector('[data-testid="usage-model-row"]')).toBeNull();
  });

  it('renders cards, a daily bar chart and per-model rows with shares', async () => {
    const api = { usageSummary: vi.fn(async () => DATA) } as unknown as AiApi;
    const target = mountSection(api);
    await vi.waitFor(() => expect(target.querySelector('.ai-usage-chart')).not.toBeNull());
    expect(target.querySelector('[data-testid="usage-requests"] strong')?.textContent).toBe('3');
    expect(target.querySelector('[data-testid="usage-prompt"] strong')?.textContent).toBe('350');
    expect(target.querySelector('[data-testid="usage-completion"] strong')?.textContent).toBe('80');
    expect(target.querySelector('[data-testid="usage-total"] strong')?.textContent).toBe('430');

    const bars = target.querySelectorAll('.ai-usage-bar');
    expect(bars).toHaveLength(7);
    const heights = Array.from(bars).map((bar) => (bar as HTMLElement).style.height);
    expect(heights[1]).toBe('46px'); // 120/310*120 ≈ 46
    expect(heights[6]).toBe('120px');
    expect(heights[0]).toBe('2px');
    expect(target.querySelector('.ai-usage-chart figcaption')?.textContent).toContain('2026-12-14');

    const rows = target.querySelectorAll('[data-testid="usage-model-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('deepseek-chat');
    expect(rows[0].textContent).toContain('DeepSeek 官方');
    expect(rows[0].textContent).toContain('41.9%');
    expect(rows[1].textContent).toContain('gpt-4o');
    expect(rows[1].textContent).toContain('自定义 API');
    expect(rows[1].textContent).toContain('58.1%');
  });

  it('switches the range to 30 days and retries after an error', async () => {
    const usageSummary = vi
      .fn()
      .mockRejectedValueOnce(new Error('无法读取用量'))
      .mockResolvedValueOnce(EMPTY)
      .mockResolvedValueOnce({ ...EMPTY, days: 30 });
    const api = { usageSummary } as unknown as AiApi;
    const target = mountSection(api);
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain('无法读取用量'));
    flushSync(() => buttonByText(target, '重试').click());
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-usage-empty"]')).not.toBeNull());
    flushSync(() => buttonByText(target, '近 30 天').click());
    await vi.waitFor(() => expect(usageSummary).toHaveBeenCalledWith(30));
    expect(buttonByText(target, '近 30 天').getAttribute('aria-pressed')).toBe('true');
  });
});
