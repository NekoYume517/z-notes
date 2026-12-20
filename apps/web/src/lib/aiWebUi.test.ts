import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

import { clearSession, saveSession, type Session } from './auth';
import { configureBridge, invoke } from './bridge';
import { MemoryCache } from './cache';
import { listen } from '../shims/event';
import { createAiApi } from '../../../desktop/src/lib/features/ai/aiApi';
import AiSettingsSection from '../../../desktop/src/lib/features/ai/AiSettingsSection';
import AiUsageSection from '../../../desktop/src/lib/features/ai/AiUsageSection';
import AiPanel from '../../../desktop/src/lib/features/ai/AiPanel';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'u@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

function seedSession(): void {
  saveSession({ ...SESSION });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function rpcOk(data: unknown): Response {
  return jsonResponse({ status: 'ok', data });
}

function prefsDto(overrides: Record<string, unknown> = {}) {
  return {
    theme: 'dark',
    editor: { autosave_delay_ms: 500, snapshot_interval_ms: 5000, first_line_indent: false },
    ai: {
      provider: 'deepseek',
      base_url: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      context_length: 65536,
      supports_images: false,
      temperature: null,
      api_key_set: true,
      api_key_hint: '••••1234',
      updated_at: '2026-12-20T00:00:00.000Z',
      ...(overrides.ai as Record<string, unknown> | undefined),
    },
    updated_at: '2026-12-20T00:00:00.000Z',
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== 'ai')),
  };
}

function bridgeBindings() {
  const envelope = async <T>(run: () => Promise<T>) => {
    try {
      return { status: 'ok' as const, data: await run() };
    } catch (error) {
      if (error instanceof Error) throw error;
      return { status: 'error' as const, error: error as never };
    }
  };
  return {
    preferencesGet: () => envelope(() => invoke('preferences_get', {})),
    preferencesUpdate: (input: unknown) => envelope(() => invoke('preferences_update', { input })),
    aiConfigUpdate: (input: unknown) => envelope(() => invoke('ai_config_update', { input })),
    aiListModels: (input: unknown) => envelope(() => invoke('ai_list_models', { input })),
    aiChat: (request: unknown) => envelope(() => invoke('ai_chat', { request })),
    aiSummarize: (request: unknown) => envelope(() => invoke('ai_summarize', { request })),
    aiCancel: (requestId: string) => invoke<boolean>('ai_cancel', { requestId }),
    aiUsageSummary: (days: number) => envelope(() => invoke('ai_usage_summary', { days })),
  } as unknown as typeof import('../../../desktop/src/lib/ipc/bindings').commands;
}

/** The shared AI API wired exactly like the browser build (bindings → shim → bridge). */
function webAiApi() {
  return createAiApi(bridgeBindings(), listen as never);
}

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mount(element: ReturnType<typeof createElement>) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(element));
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return target;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  flushSync(() => {
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
  flushSync(() => {
    if (setter) setter.call(textarea, value);
    else textarea.value = value;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button with text ' + text);
  return found;
}

function controlledStream(): {
  response: Response;
  push(text: string): void;
  close(): void;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  const encoder = new TextEncoder();
  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    push(text: string) {
      controller.enqueue(encoder.encode(text));
    },
    close() {
      controller.close();
    },
  };
}

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  clearSession();
  vi.restoreAllMocks();
});

describe('AI settings on the web build', () => {
  it('loads masked preferences, fetches models and saves the AI config through the server', async () => {
    seedSession();
    const calls: Array<{ command: string; body: any }> = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      const command = url.split('/api/web/rpc/')[1] ?? '';
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ command, body });
      if (command === 'preferences_get') return rpcOk(prefsDto());
      if (command === 'ai_list_models') {
        return rpcOk({
          models: [
            { id: 'deepseek-chat', owned_by: 'deepseek', context_length: 65536, supports_images: false, capability_source: 'inferred' },
            { id: 'deepseek-reasoner', owned_by: 'deepseek', context_length: 65536, supports_images: false, capability_source: 'inferred' },
          ],
          fetched: true,
          notice: null,
        });
      }
      if (command === 'ai_config_update') {
        const input = body.input ?? {};
        return rpcOk(
          prefsDto({
            ai: {
              provider: input.provider,
              base_url: input.base_url,
              model: input.model,
              context_length: input.context_length,
              supports_images: input.supports_images,
              temperature: input.temperature,
            },
          }),
        );
      }
      return rpcOk(null);
    };
    configureBridge({ fetchImpl, cache: new MemoryCache(), origin: SESSION.serverUrl });

    const target = mount(createElement(AiSettingsSection, { api: webAiApi() }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-settings"]')).not.toBeNull());
    const baseUrl = target.querySelector('input[aria-label="服务地址"]') as HTMLInputElement;
    const model = target.querySelector('input[aria-label="模型"]') as HTMLInputElement;
    expect(baseUrl.value).toBe('https://api.deepseek.com');
    expect(model.value).toBe('deepseek-chat');
    expect(target.querySelector('[data-testid="ai-key-state"]')?.textContent).toContain('••••1234');
    expect(target.textContent).not.toContain('sk-');

    flushSync(() => (target.querySelector('[data-testid="ai-fetch-models"]') as HTMLButtonElement).click());
    await vi.waitFor(() => expect(calls.some((call) => call.command === 'ai_list_models')).toBe(true));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-model-select"]')).not.toBeNull());
    expect(target.textContent).toContain('按模型推断');
    expect(calls.find((call) => call.command === 'ai_list_models')?.body).toEqual({
      input: { provider: 'deepseek', base_url: 'https://api.deepseek.com', api_key: null },
    });

    setInputValue(model, 'deepseek-reasoner');
    setInputValue(target.querySelector('input[aria-label="温度"]') as HTMLInputElement, '0.2');
    flushSync(() => (target.querySelector('[data-testid="ai-save-config"]') as HTMLButtonElement).click());
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-save-status"]')).not.toBeNull());
    expect(target.querySelector('[data-testid="ai-save-status"]')?.textContent).toBe('已保存 AI 配置');
    const savedInput = calls.find((call) => call.command === 'ai_config_update')?.body.input;
    expect(savedInput).toMatchObject({
      provider: 'deepseek',
      base_url: 'https://api.deepseek.com',
      model: 'deepseek-reasoner',
      context_length: 65536,
      supports_images: false,
      temperature: 0.2,
      api_key: null,
    });
  });

  it('shows the usage page with server-recorded totals and switches to 30 days', async () => {
    seedSession();
    const requestedDays: number[] = [];
    const summaryFor = (days: number) => {
      const daily = Array.from({ length: days }, (_, index) => ({
        date: `2026-12-${String(Math.min(30, index + 1)).padStart(2, '0')}`,
        requests: index === 0 ? 3 : 0,
        prompt_tokens: index === 0 ? 350 : 0,
        completion_tokens: index === 0 ? 80 : 0,
        total_tokens: index === 0 ? 430 : 0,
      }));
      return {
        days,
        start_date: daily[0].date,
        end_date: daily[daily.length - 1].date,
        totals: { requests: 3, prompt_tokens: 350, completion_tokens: 80, total_tokens: 430 },
        daily,
        by_model: [
          { provider: 'deepseek', model: 'deepseek-chat', requests: 2, prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 },
          { provider: 'custom', model: 'gpt-4o', requests: 1, prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 },
        ],
      };
    };
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith('/rpc/ai_usage_summary')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        requestedDays.push(Number(body.days));
        return rpcOk(summaryFor(Number(body.days)));
      }
      return rpcOk(null);
    };
    configureBridge({ fetchImpl, cache: new MemoryCache(), origin: SESSION.serverUrl });

    const target = mount(createElement(AiUsageSection, { api: webAiApi() }));
    await vi.waitFor(() => expect(target.querySelector('.ai-usage-chart')).not.toBeNull());
    expect(target.querySelector('[data-testid="usage-requests"] strong')?.textContent).toBe('3');
    expect(target.querySelector('[data-testid="usage-total"] strong')?.textContent).toBe('430');
    const rows = target.querySelectorAll('[data-testid="usage-model-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('deepseek-chat');
    expect(rows[1].textContent).toContain('gpt-4o');
    expect(requestedDays).toEqual([7]);

    flushSync(() => buttonByText(target, '近 30 天').click());
    await vi.waitFor(() => expect(requestedDays).toEqual([7, 30]));
    await vi.waitFor(() => expect(target.querySelectorAll('.ai-usage-bar')).toHaveLength(30));
  });
});

describe('AI panel on the web build', () => {
  it('streams an answer through the server and renders tool cards', async () => {
    seedSession();
    const stream = controlledStream();
    let chatBody: any = null;
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith('/api/ai/chat')) {
        chatBody = JSON.parse(String(init?.body ?? '{}'));
        return stream.response;
      }
      if (url.endsWith('/rpc/preferences_get')) return rpcOk(prefsDto());
      return rpcOk(null);
    };
    configureBridge({ fetchImpl, cache: new MemoryCache(), origin: SESSION.serverUrl });

    const storage = (() => {
      const data = new Map<string, string>();
      return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => {
          data.set(key, value);
        },
      };
    })();

    const target = mount(
      createElement(AiPanel, {
        api: webAiApi(),
        storage,
        open: true,
        activeNote: { id: 7, title: '周报' },
        getNoteMarkdown: () => '# 周报\n\n本周内容',
      }),
    );
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="ai-context-ring"]')?.getAttribute('aria-label')).toContain('上下文已用'),
    );
    expect(target.textContent).not.toContain('deepseek-chat');
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    setTextareaValue(textarea, '帮我看一下周报');
    flushSync(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await vi.waitFor(() => expect(chatBody).not.toBeNull());
    expect(chatBody.messages).toEqual([{ role: 'user', content: '帮我看一下周报', images: [] }]);
    expect(chatBody.note_context).toEqual({
      note_id: 7,
      title: '周报',
      markdown: '# 周报\n\n本周内容',
    });

    const requestId = String(chatBody.request_id);
    stream.push(
      `data: ${JSON.stringify({ kind: 'reasoning_delta', text: '先读取笔记' })}\n\n`,
    );
    stream.push(
      `data: ${JSON.stringify({ kind: 'tool_started', call_id: 'c1', name: 'read_note', label: '读取笔记范围', arguments: { uid: 'n-1' } })}\n\n`,
    );
    stream.push(
      `data: ${JSON.stringify({ kind: 'tool_finished', call_id: 'c1', name: 'read_note', label: '读取笔记范围', ok: true, summary: '读取笔记《周报》', mutated: false, note_id: 7, note_ids: [7] })}\n\n`,
    );
    stream.push(`data: ${JSON.stringify({ kind: 'text_delta', text: '周报内容已看完。' })}\n\n`);
    stream.push(`data: ${JSON.stringify({ kind: 'usage', step: 0, model: 'deepseek-chat', prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 })}\n\n`);
    stream.push(`data: ${JSON.stringify({ kind: 'done', content: '周报内容已看完。' })}\n\n`);
    stream.close();

    await vi.waitFor(() => expect(target.textContent).toContain('周报内容已看完。'), { timeout: 3000 });
    expect(target.querySelector('[data-testid="ai-tool-card"]')?.textContent).toContain('读取笔记范围');
    expect(target.querySelector('[data-testid="ai-tool-card"]')?.textContent).toContain('读取笔记《周报》');
    expect(target.textContent).toContain('先读取笔记');
    expect(target.querySelector('[data-testid="ai-thinking"]')).toBeNull();
    expect(requestId).toBeTruthy();
    await tick();
  });
});
