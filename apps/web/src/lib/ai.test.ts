import { beforeEach, describe, expect, it, vi } from 'vitest';

import { clearSession, loadSession, saveSession, type FetchLike, type Session } from './auth';
import { configureBridge, invoke } from './bridge';
import { MemoryCache } from './cache';
import { createAiClient, type AiChatRequest, type AiClientHost, type AiStreamEvent } from './ai';
import { listen, type UnlistenFn } from '../shims/event';
import { createAiApi } from '../../../desktop/src/lib/features/ai/aiApi';
import type { AiEventPayload } from '../../../desktop/src/lib/features/ai/aiApi';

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

const TOKENS = {
  access_token: 'za1.fresh',
  refresh_token: 'zr1.fresh',
  token_type: 'Bearer',
  expires_in: 900,
  user_id: 'user-1',
  device_id: 'web-device',
};

interface ControlledStream {
  response: Response;
  push(text: string): void;
  close(): void;
}

function controlledStream(status = 200, headers: Record<string, string> = {}): ControlledStream {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  const encoder = new TextEncoder();
  return {
    response: new Response(stream, {
      status,
      headers: { 'content-type': 'text/event-stream', ...headers },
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

function chatRequest(overrides: Partial<AiChatRequest> = {}): AiChatRequest {
  return {
    request_id: 'req-1',
    session_id: 'sess-1',
    messages: [{ role: 'user', content: '你好' }],
    note_context: { note_id: 7, title: '周报', markdown: '# 周报' },
    ...overrides,
  };
}

function hostWith(fetchImpl: FetchLike, overrides: Partial<AiClientHost> = {}) {
  const events: Array<{ name: string; payload: unknown }> = [];
  const cancelRemote = vi.fn(async () => true);
  const host: AiClientHost = {
    fetchImpl,
    origin: 'http://127.0.0.1:8787',
    getSession: () => ({ ...SESSION }),
    setSession: vi.fn(),
    emit: async (name, payload) => {
      events.push({ name, payload });
    },
    cancelRemote,
    ...overrides,
  };
  return { host, events, cancelRemote };
}

beforeEach(() => {
  clearSession();
  vi.restoreAllMocks();
});

describe('createAiClient streaming chat', () => {
  it('posts the request and emits every SSE event with request/session ids', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const stream = controlledStream();
    const { host, events } = hostWith(async (url, init) => {
      requests.push({ url, init });
      return stream.response;
    });
    const client = createAiClient(host);
    const started = await client.startChat(chatRequest());
    expect(started).toEqual({ request_id: 'req-1' });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('http://127.0.0.1:8787/api/ai/chat');
    expect((requests[0].init?.headers as Record<string, string>).authorization).toBe(
      'Bearer za1.access',
    );
    expect((requests[0].init?.headers as Record<string, string>).accept).toBe('text/event-stream');
    expect(JSON.parse(String(requests[0].init?.body))).toEqual(chatRequest());

    // Split one frame across chunks and use CRLF to exercise the SSE parser.
    stream.push('data: {"kind":"reasoning_delta","text":"想一"}\r\n\r\n');
    stream.push('data: {"kind":"tool_started","call_id":"call-1","name":"read_note","label":"读取笔记范围","arguments":{"uid":"n-1"}}\n\n');
    stream.push('data: {"kind":"tool_finished","call_id":"call-1","name":"read_note","label":"读取笔记范围","ok":true,"summary":"读取笔记《周报》","mutated":false,"note_id":7,"note_ids":[7]}\n\ndata: {"kind":"text_delta","text":"你');
    await tick();
    stream.push('好呀"}\n\ndata: {"kind":"usage","step":0,"model":"mock-model","prompt_tokens":10,"completion_tokens":2,"total_tokens":12}\n\ndata: {"kind":"done","content":"你好呀"}\n\n');
    stream.close();
    for (let i = 0; i < 20 && !events.some((event) => (event.payload as AiStreamEvent).kind === 'done'); i += 1) {
      await tick();
    }
    const payloads = events.map((event) => event.payload as AiStreamEvent);
    expect(events.every((event) => event.name === 'ai:event')).toBe(true);
    expect(payloads.map((payload) => payload.kind)).toEqual([
      'reasoning_delta',
      'tool_started',
      'tool_finished',
      'text_delta',
      'usage',
      'done',
    ]);
    for (const payload of payloads) {
      expect(payload.request_id).toBe('req-1');
      expect(payload.session_id).toBe('sess-1');
    }
    expect(payloads[1].label).toBe('读取笔记范围');
    expect((payloads[1].arguments as { uid: string }).uid).toBe('n-1');
    expect(payloads[3].text).toBe('你好呀');
    expect(payloads[5].content).toBe('你好呀');
  });

  it('handles a non-streaming response body that contains all SSE frames', async () => {
    const body = [
      'data: {"kind":"text_delta","text":"整段"}',
      '',
      'data: [DONE]',
      '',
      'data: {"kind":"done","content":"整段"}',
      '',
      '',
    ].join('\n');
    const { host, events } = hostWith(async () => ({
      ok: true,
      status: 200,
      body: undefined,
      text: async () => body,
      json: async () => ({}),
    }) as unknown as Response);
    const client = createAiClient(host);
    await client.startChat(chatRequest());
    for (let i = 0; i < 20 && !events.some((event) => (event.payload as AiStreamEvent).kind === 'done'); i += 1) {
      await tick();
    }
    const payloads = events.map((event) => event.payload as AiStreamEvent);
    expect(payloads.map((payload) => payload.kind)).toEqual(['text_delta', 'done']);
  });

  it('refreshes an expired access token once and retries the stream', async () => {
    const urls: string[] = [];
    const stream = controlledStream();
    const setSession = vi.fn();
    const { host, events } = hostWith(async (url, init) => {
      urls.push(url);
      if (url.endsWith('/api/auth/refresh')) return jsonResponse(TOKENS);
      if (urls.filter((entry) => entry.endsWith('/api/ai/chat')).length === 1) {
        return jsonResponse({ error: 'invalid_token', message: 'expired' }, 401);
      }
      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer za1.fresh');
      return stream.response;
    }, { setSession });
    const client = createAiClient(host);
    await client.startChat(chatRequest());
    for (let i = 0; i < 20 && urls.length < 3; i += 1) await tick();
    stream.push('data: {"kind":"done","content":"ok"}\n\n');
    stream.close();
    for (let i = 0; i < 20 && events.length === 0; i += 1) await tick();
    expect(urls).toEqual([
      'http://127.0.0.1:8787/api/ai/chat',
      'http://127.0.0.1:8787/api/auth/refresh',
      'http://127.0.0.1:8787/api/ai/chat',
    ]);
    expect(setSession).toHaveBeenCalledWith(expect.objectContaining({ access: 'za1.fresh' }));
    expect((events[0].payload as AiStreamEvent).kind).toBe('done');
  });

  it('emits an error event for server errors, network failures and truncated streams', async () => {
    const errorHost = hostWith(async () => jsonResponse({ error: 'too_many_requests', message: '请求过多' }, 429));
    const first = createAiClient(errorHost.host);
    await first.startChat(chatRequest({ request_id: 'req-err-1' }));
    for (let i = 0; i < 20 && errorHost.events.length === 0; i += 1) await tick();
    expect(errorHost.events[0].payload).toMatchObject({
      request_id: 'req-err-1',
      kind: 'error',
      message: '请求过多',
    });

    const networkHost = hostWith(async () => {
      throw new TypeError('Failed to fetch');
    });
    const second = createAiClient(networkHost.host);
    await second.startChat(chatRequest({ request_id: 'req-err-2' }));
    for (let i = 0; i < 20 && networkHost.events.length === 0; i += 1) await tick();
    expect(networkHost.events[0].payload).toMatchObject({
      request_id: 'req-err-2',
      kind: 'error',
    });
    expect(String((networkHost.events[0].payload as AiStreamEvent).message)).toContain('无法连接');

    const cut = controlledStream();
    const cutHost = hostWith(async () => cut.response);
    const third = createAiClient(cutHost.host);
    await third.startChat(chatRequest({ request_id: 'req-cut' }));
    cut.push('data: {"kind":"text_delta","text":"半句"}\n\n');
    cut.close();
    for (let i = 0; i < 20 && cutHost.events.length < 2; i += 1) await tick();
    expect((cutHost.events[1].payload as AiStreamEvent)).toMatchObject({
      request_id: 'req-cut',
      kind: 'error',
      message: 'AI 回复意外中断，请重试',
    });
  });

  it('rejects start without a session or request id', async () => {
    const { host } = hostWith(async () => jsonResponse({}), { getSession: () => null });
    const client = createAiClient(host);
    await expect(client.startChat(chatRequest())).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    const { host: host2 } = hostWith(async () => jsonResponse({}));
    const client2 = createAiClient(host2);
    await expect(client2.startChat(chatRequest({ request_id: '  ' }))).rejects.toMatchObject({
      code: 'INVALID_QUERY',
    });
  });

  it('cancels a streaming turn: aborts, emits cancelled once and asks the server', async () => {
    const stream = controlledStream();
    let signal: AbortSignal | undefined;
    const { host, events, cancelRemote } = hostWith(async (_url, init) => {
      signal = init?.signal ?? undefined;
      return stream.response;
    });
    const client = createAiClient(host);
    await client.startChat(chatRequest({ request_id: 'req-cancel' }));
    stream.push('data: {"kind":"text_delta","text":"开始"}\n\n');
    for (let i = 0; i < 20 && events.length === 0; i += 1) await tick();
    expect(events).toHaveLength(1);
    expect(await client.cancelChat('req-cancel')).toBe(true);
    expect(signal?.aborted).toBe(true);
    const payloads = events.map((event) => event.payload as AiStreamEvent);
    expect(payloads.map((payload) => payload.kind)).toEqual(['text_delta', 'cancelled']);
    expect(cancelRemote).toHaveBeenCalledWith('req-cancel');
    try {
      stream.push('data: {"kind":"text_delta","text":"迟到"}\n\n');
      stream.close();
    } catch {
      /* stream already aborted */
    }
    await tick();
    expect(events).toHaveLength(2);

    // Unknown turns still notify the server best-effort and return false.
    cancelRemote.mockClear();
    expect(await client.cancelChat('not-active')).toBe(false);
    expect(cancelRemote).toHaveBeenCalledWith('not-active');
  });
});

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

describe('web bridge AI commands', () => {
  it('forwards preferences, config, models and usage commands to the server RPC', async () => {
    seedSession();
    const calls: Array<{ url: string; body: unknown; auth?: string }> = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({
        url,
        body: init?.body ? JSON.parse(String(init.body)) : null,
        auth: (init?.headers as Record<string, string> | undefined)?.authorization,
      });
      if (url.endsWith('/rpc/preferences_get')) {
        return jsonResponse({
          status: 'ok',
          data: {
            theme: 'dark',
            editor: { autosave_delay_ms: 500, snapshot_interval_ms: 5000, first_line_indent: false },
            ai: {
              provider: 'deepseek', base_url: 'https://api.deepseek.com', model: 'deepseek-chat',
              context_length: 65536, supports_images: false, temperature: null,
              api_key_set: true, api_key_hint: '••••1234', updated_at: '2026-12-20T00:00:00.000Z',
            },
            updated_at: '2026-12-20T00:00:00.000Z',
          },
        });
      }
      if (url.endsWith('/rpc/ai_list_models')) {
        return jsonResponse({ status: 'ok', data: { models: [{ id: 'mock-model' }], fetched: true, notice: null } });
      }
      if (url.endsWith('/rpc/ai_usage_summary')) {
        return jsonResponse({ status: 'ok', data: { days: 7, totals: { requests: 2 } } });
      }
      return jsonResponse({ status: 'ok', data: { updated_at: 'now' } });
    };
    configureBridge({ fetchImpl, cache: new MemoryCache(), origin: SESSION.serverUrl });

    const prefs = await invoke<any>('preferences_get', {});
    expect(prefs.ai.api_key_hint).toBe('••••1234');
    expect(prefs.updated_at).toBe('2026-12-20T00:00:00.000Z');

    await invoke('preferences_update', {
      input: { theme: 'light', editor: { autosave_delay_ms: 900, snapshot_interval_ms: 9000, first_line_indent: true } },
    });
    await invoke('ai_config_update', { input: { provider: 'custom', base_url: 'http://x', model: 'm' } });
    const models = await invoke<any>('ai_list_models', { input: { provider: 'deepseek' } });
    expect(models.fetched).toBe(true);
    const usage = await invoke<any>('ai_usage_summary', { days: 7 });
    expect(usage.days).toBe(7);

    expect(calls.map((call) => call.url)).toEqual([
      'http://127.0.0.1:8787/api/web/rpc/preferences_get',
      'http://127.0.0.1:8787/api/web/rpc/preferences_update',
      'http://127.0.0.1:8787/api/web/rpc/ai_config_update',
      'http://127.0.0.1:8787/api/web/rpc/ai_list_models',
      'http://127.0.0.1:8787/api/web/rpc/ai_usage_summary',
    ]);
    for (const call of calls) expect(call.auth).toBe('Bearer za1.access');
    expect(calls[1].body).toEqual({
      input: { theme: 'light', editor: { autosave_delay_ms: 900, snapshot_interval_ms: 9000, first_line_indent: true } },
    });
    expect(calls[2].body).toEqual({ input: { provider: 'custom', base_url: 'http://x', model: 'm' } });
    expect(calls[3].body).toEqual({ input: { provider: 'deepseek' } });
    expect(calls[4].body).toEqual({ days: 7 });
  });

  it('runs the shared aiApi over the bridge: streaming events and cancel', async () => {
    seedSession();
    const stream = controlledStream();
    let chatCalls = 0;
    const cancelRequests: unknown[] = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith('/api/ai/chat')) {
        chatCalls += 1;
        return stream.response;
      }
      if (url.endsWith('/rpc/ai_cancel')) {
        cancelRequests.push(JSON.parse(String(init?.body)));
        return jsonResponse({ status: 'ok', data: true });
      }
      return jsonResponse({ status: 'ok', data: null });
    };
    configureBridge({ fetchImpl, cache: new MemoryCache(), origin: SESSION.serverUrl });
    const api = createAiApi(bridgeBindings(), listen as never);
    const events: AiEventPayload[] = [];
    const handle = await api.chat(
      {
        request_id: 'req-web',
        session_id: 'sess-web',
        messages: [{ role: 'user', content: '读一下', images: [] }],
        note_context: { note_id: 7, title: '周报', markdown: '# 周报' },
      },
      (event) => events.push(event),
    );
    expect(chatCalls).toBe(1);
    expect(handle).toHaveProperty('cancel');
    stream.push('data: {"kind":"tool_started","call_id":"c1","name":"read_note","label":"读取笔记范围","arguments":{"uid":"n-1"}}\n\n');
    stream.push('data: {"kind":"tool_finished","call_id":"c1","name":"read_note","label":"读取笔记范围","ok":true,"summary":"读取笔记《周报》","mutated":false,"note_id":7,"note_ids":[7]}\n\n');
    stream.push('data: {"kind":"text_delta","text":"读完了"}\n\n');
    stream.push('data: {"kind":"done","content":"读完了"}\n\n');
    stream.close();
    for (let i = 0; i < 20 && events.length < 4; i += 1) await tick();
    expect(events.map((event) => event.kind)).toEqual([
      'tool_started',
      'tool_finished',
      'text_delta',
      'done',
    ]);
    expect(events[2].text).toBe('读完了');

    // A second turn cancelled through the shared API's cancel handle.
    const slow = controlledStream();
    let slowCalls = 0;
    configureBridge({
      origin: SESSION.serverUrl,
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/ai/chat')) {
          slowCalls += 1;
          return slow.response;
        }
        if (url.endsWith('/rpc/ai_cancel')) {
          cancelRequests.push(JSON.parse(String(init?.body)));
          return jsonResponse({ status: 'ok', data: true });
        }
        return jsonResponse({ status: 'ok', data: null });
      },
      cache: new MemoryCache(),
    });
    const api2 = createAiApi(bridgeBindings(), listen as never);
    const slowEvents: AiEventPayload[] = [];
    const slowHandle = await api2.chat(
      { request_id: 'req-slow', session_id: 'sess-slow', messages: [], note_context: null },
      (event) => slowEvents.push(event),
    );
    expect(slowCalls).toBe(1);
    slow.push('data: {"kind":"text_delta","text":"开始"}\n\n');
    for (let i = 0; i < 20 && slowEvents.length === 0; i += 1) await tick();
    await slowHandle.cancel();
    for (let i = 0; i < 20 && !slowEvents.some((event) => event.kind === 'cancelled'); i += 1) await tick();
    expect(slowEvents.map((event) => event.kind)).toContain('cancelled');
    expect(cancelRequests).toContainEqual({ request_id: 'req-slow' });
    try {
      slow.close();
    } catch {
      /* already aborted */
    }
  });

  it('delivers ai:event through the page event shim for listeners', async () => {
    seedSession();
    const stream = controlledStream();
    configureBridge({
      origin: SESSION.serverUrl,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/ai/chat')) return stream.response;
        return jsonResponse({ status: 'ok', data: null });
      },
      cache: new MemoryCache(),
    });
    const received: unknown[] = [];
    const stop: UnlistenFn = await listen('ai:event', (event) => received.push(event.payload));
    await invoke('ai_chat', {
      request: { request_id: 'req-bus', session_id: 'sess-bus', messages: [], note_context: null },
    });
    stream.push('data: {"kind":"text_delta","text":"巴士"}\n\n');
    stream.push('data: {"kind":"done","content":"巴士"}\n\n');
    stream.close();
    for (let i = 0; i < 20 && received.length < 2; i += 1) await tick();
    stop();
    expect(received).toEqual([
      expect.objectContaining({ request_id: 'req-bus', kind: 'text_delta', text: '巴士' }),
      expect.objectContaining({ request_id: 'req-bus', kind: 'done', content: '巴士' }),
    ]);
  });
});

describe('createAiClient image attachments', () => {
  it('forwards image attachments in the chat request body', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const stream = controlledStream();
    const { host } = hostWith(async (url, init) => {
      requests.push({ url, init });
      return stream.response;
    });
    const client = createAiClient(host);
    const image = 'data:image/png;base64,iVBORw0KGgo=';
    const request = chatRequest({
      messages: [
        { role: 'user', content: '最后一行图片是什么？', images: [{ data_url: image }] },
      ],
    });
    await client.startChat(request);
    expect(requests).toHaveLength(1);
    const body = JSON.parse(String(requests[0].init?.body));
    expect(body.messages).toEqual([
      { role: 'user', content: '最后一行图片是什么？', images: [{ data_url: image }] },
    ]);
    stream.close();
  });
});

describe('web bridge ai_summarize', () => {
  it('forwards summary requests and cancellation to the server RPC', async () => {
    seedSession();
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, body });
      if (url.endsWith('/rpc/ai_summarize')) {
        return jsonResponse({ status: 'ok', data: { summary: '压缩后的摘要' } });
      }
      if (url.endsWith('/rpc/ai_cancel')) {
        return jsonResponse({ status: 'ok', data: true });
      }
      return jsonResponse({ status: 'ok', data: null });
    };
    configureBridge({ fetchImpl, cache: new MemoryCache(), origin: SESSION.serverUrl });
    const api = createAiApi(bridgeBindings(), listen as never);
    const result = await api.summarize({
      request_id: 'sum-web-1',
      text: '[用户] 旧问题',
      max_chars: 1200,
    });
    expect(result).toEqual({ summary: '压缩后的摘要' });
    const summaryCall = calls.find((call) => call.url.endsWith('/rpc/ai_summarize'));
    expect(summaryCall?.url).toBe('http://127.0.0.1:8787/api/web/rpc/ai_summarize');
    expect(summaryCall?.body).toEqual({
      request: { request_id: 'sum-web-1', text: '[用户] 旧问题', max_chars: 1200 },
    });
    await api.cancel('sum-web-1');
    await tick();
    const cancelCall = calls.find((call) => call.url.endsWith('/rpc/ai_cancel'));
    expect(cancelCall?.body).toEqual({ request_id: 'sum-web-1' });
  });
});
