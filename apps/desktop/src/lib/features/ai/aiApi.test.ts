import { describe, expect, it, vi } from 'vitest';
import { createAiApi, describeAiError, type AiEventPayload } from './aiApi';

function fakeListen() {
  let handler: ((event: { payload: unknown }) => void) | null = null;
  const unlisten = vi.fn();
  const listen = vi.fn(async (_name: string, callback: (event: { payload: unknown }) => void) => {
    handler = callback;
    return unlisten;
  });
  return {
    listen: listen as unknown as typeof import('@tauri-apps/api/event').listen,
    emit: (payload: unknown) => handler?.({ payload }),
    unlisten,
    listenMock: listen,
  };
}

describe('createAiApi', () => {
  it('unwraps preferences, models and usage and surfaces backend errors', async () => {
    const bindings = {
      preferencesGet: vi.fn(async () => ({ status: 'ok', data: { updated_at: 'x' } })),
      preferencesUpdate: vi.fn(async () => ({ status: 'ok', data: { updated_at: 'y' } })),
      aiConfigUpdate: vi.fn(async () => ({ status: 'error', error: { code: 'INVALID_QUERY', message: '配置有误', detail: '缺少模型' } })),
      aiListModels: vi.fn(async () => ({ status: 'ok', data: { models: [], fetched: false, notice: '无' } })),
      aiUsageSummary: vi.fn(async () => ({ status: 'ok', data: { days: 7 } })),
      aiChat: vi.fn(),
      aiSummarize: vi.fn(async () => ({ status: 'ok', data: { summary: '摘要' } })),
      aiCancel: vi.fn(async () => true),
    } as unknown as typeof import('../../ipc/bindings').commands;
    const api = createAiApi(bindings, fakeListen().listen);
    expect((await api.getPreferences()).updated_at).toBe('x');
    expect((await api.updatePreferences({ theme: 'dark', editor: null })).updated_at).toBe('y');
    expect((await api.listModels({ provider: 'deepseek', base_url: null, api_key: null })).notice).toBe('无');
    expect((await api.usageSummary(7)).days).toBe(7);
    await expect(api.updateAiConfig({
      provider: 'deepseek', base_url: '', model: '', context_length: null,
      supports_images: false, temperature: null, api_key: null,
    })).rejects.toThrow('配置有误（缺少模型）');
    expect(await api.summarize({ request_id: 'sum-1', text: '旧对话', max_chars: 1200 })).toEqual({ summary: '摘要' });
    await api.cancel('sum-1');
    expect(bindings.aiCancel).toHaveBeenCalledWith('sum-1');
  });

  it('streams chat events for the matching request id and unsubscribes when done', async () => {
    const listener = fakeListen();
    const bindings = {
      aiChat: vi.fn(async () => ({ status: 'ok', data: { request_id: 'req-1' } })),
      aiCancel: vi.fn(async () => true),
    } as unknown as typeof import('../../ipc/bindings').commands;
    const api = createAiApi(bindings, listener.listen);
    const events: AiEventPayload[] = [];
    const handle = await api.chat(
      { request_id: 'req-1', session_id: 's1', messages: [{ role: 'user', content: 'hi', images: [] }], note_context: null },
      (event) => events.push(event),
    );
    expect(listener.listenMock).toHaveBeenCalledWith('ai:event', expect.any(Function));
    listener.emit({ request_id: 'other', kind: 'text_delta', text: 'nope' });
    listener.emit({ request_id: 'req-1', session_id: 's1', kind: 'text_delta', text: '你' });
    listener.emit({ request_id: 'req-1', session_id: 's1', kind: 'done', content: '你' });
    expect(events.map((event) => event.kind)).toEqual(['text_delta', 'done']);
    expect(listener.unlisten).toHaveBeenCalledTimes(1);
    await handle.cancel();
    expect(bindings.aiCancel).toHaveBeenCalledWith('req-1');
  });

  it('emits an error event when starting chat fails (e.g. browser build)', async () => {
    const listener = fakeListen();
    const bindings = {
      aiChat: vi.fn(async () => {
        throw { code: 'INVALID_QUERY', message: 'AI 助手暂不支持在浏览器端使用', detail: 'ai_chat' };
      }),
      aiCancel: vi.fn(async () => true),
    } as unknown as typeof import('../../ipc/bindings').commands;
    const api = createAiApi(bindings, listener.listen);
    const events: AiEventPayload[] = [];
    await api.chat(
      { request_id: 'req-2', session_id: 's2', messages: [], note_context: null },
      (event) => events.push(event),
    );
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('error');
    expect(events[0].message).toContain('浏览器端');
    expect(events[0].request_id).toBe('req-2');
  });

  it('executes js_request sandbox calls and returns the result through aiJsResult', async () => {
    const listener = fakeListen();
    const bindings = {
      aiChat: vi.fn(async () => ({ status: 'ok', data: { request_id: 'req-js' } })),
      aiCancel: vi.fn(async () => true),
      aiFetch: vi.fn(async () => ({
        status: 'ok',
        data: { status: 200, ok: true, headers: { 'content-type': 'application/json' }, body: '{"n":2}', truncated: false },
      })),
      aiNoteTool: vi.fn(async (name: string) => ({
        status: 'ok',
        data: {
          ok: true,
          content: JSON.stringify({ ok: true, replaced: 3 }),
          summary: '替换笔记《长文》（3 处）',
          mutated: true,
          note_id: 5,
          created_note_id: null,
          note_ids: [5],
          ...(name === 'list_folders' ? { mutated: false, note_id: null, note_ids: [] } : {}),
        },
      })),
      aiJsResult: vi.fn(async () => true),
    } as unknown as typeof import('../../ipc/bindings').commands;
    const runner = vi.fn(async (code: string, host: import('./jsSandbox').JsHostApi) => {
      expect(code).toContain('notes.replace');
      const response = await host.fetch({ url: 'https://example.com', method: 'GET' });
      const parsed = JSON.parse(response.body);
      const tool = await host.noteTool('replace_in_note', { note_id: 5, old_text: 'a', new_text: 'b' });
      return {
        ok: true,
        stdout: 'done\n',
        value: String(parsed.n * 2),
        mutated: tool.mutated,
        note_ids: tool.note_ids ?? [],
      };
    });
    const api = createAiApi(bindings, listener.listen, runner);
    const events: AiEventPayload[] = [];
    await api.chat(
      { request_id: 'req-js', session_id: 's1', messages: [], note_context: null },
      (event) => events.push(event),
    );
    listener.emit({
      request_id: 'req-js', session_id: 's1', kind: 'js_request', js_id: 'js-1',
      code: 'await notes.replace(5, "a", "b")', timeout_ms: 10000,
    });
    await vi.waitFor(() => expect(bindings.aiJsResult).toHaveBeenCalledTimes(1));
    expect(events).toHaveLength(0);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(bindings.aiFetch).toHaveBeenCalledWith('https://example.com', 'GET', null, null, 10000);
    expect(bindings.aiNoteTool).toHaveBeenCalledWith('replace_in_note', JSON.stringify({ note_id: 5, old_text: 'a', new_text: 'b' }));
    expect(bindings.aiJsResult).toHaveBeenCalledWith('js-1', {
      ok: true,
      value: '4',
      stdout: 'done\n',
      error: null,
      note_ids: [5],
      mutated: true,
    });
  });

  it('describes errors from strings, Error objects and AppError-like values', () => {
    expect(describeAiError(new Error('boom'))).toBe('boom');
    expect(describeAiError({ message: '失败', detail: '原因' })).toBe('失败（原因）');
    expect(describeAiError('plain')).toBe('plain');
  });
});
