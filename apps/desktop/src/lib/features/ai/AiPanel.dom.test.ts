import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { PreferencesDto_Serialize } from '../../ipc/bindings';
import type { AiApi, AiEventPayload } from './aiApi';
import AiPanel from './AiPanel';
import type { ConversationStorage } from './aiConversations';

const PREFS: PreferencesDto_Serialize = {
  theme: null,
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
  },
  updated_at: '2026-12-20T00:00:00.000Z',
};

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function memoryStorage(): ConversationStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function fakeApi(prefs: PreferencesDto_Serialize = PREFS) {
  let current: { request: Parameters<AiApi['chat']>[0]; onEvent: (event: AiEventPayload) => void } | null = null;
  const cancel = vi.fn(async () => undefined);
  const chat = vi.fn(async (request: Parameters<AiApi['chat']>[0], onEvent: (event: AiEventPayload) => void) => {
    current = { request, onEvent };
    return { cancel };
  });
  const api = {
    getPreferences: vi.fn(async () => prefs),
    updatePreferences: vi.fn(),
    updateAiConfig: vi.fn(),
    listModels: vi.fn(),
    usageSummary: vi.fn(),
    chat,
  } as unknown as AiApi;
  return {
    api,
    chat,
    cancel,
    getRequest: () => current?.request,
    emit: (partial: Partial<AiEventPayload>) => {
      if (!current) throw new Error('chat not started');
      const payload = {
        request_id: current.request.request_id,
        session_id: current.request.session_id,
        ...partial,
      } as AiEventPayload;
      flushSync(() => current!.onEvent(payload));
    },
  };
}

function mountPanel(props: Partial<Parameters<typeof AiPanel>[0]> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(createElement(AiPanel, { storage: memoryStorage(), ...props })));
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return target;
}

function setTextarea(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
  flushSync(() => {
    if (setter) setter.call(textarea, value);
    else textarea.value = value;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function pressEnter(element: HTMLElement, init: KeyboardEventInit = {}): void {
  flushSync(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }));
  });
}

function buttonByLabel(target: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.getAttribute('aria-label') === label,
  );
  if (!found) throw new Error('no button labelled ' + label);
  return found;
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button with text ' + text);
  return found;
}

describe('AiPanel', () => {
  it('shows the empty state, current-note context and model chip', async () => {
    const { api } = fakeApi();
    const target = mountPanel({
      api,
      activeNote: { id: 7, title: '周报' },
      getNoteMarkdown: () => '# 周报\n\n本周内容',
    });
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="ai-context-ring"]')?.getAttribute('aria-label')).toContain('上下文已用');
    });
    expect(target.textContent).not.toContain('deepseek-chat');
    expect(target.querySelector('[data-testid="ai-note-context"]')?.textContent).toContain('周报');
    expect(target.textContent).toContain('有什么可以帮你');
    expect(target.querySelectorAll('.ai-suggestions button')).toHaveLength(3);
  });

  it('sends a message with note context, streams text, renders tool cards and reports mutations', async () => {
    const { api, emit, getRequest } = fakeApi();
    const onNotesMutated = vi.fn();
    const target = mountPanel({
      api,
      activeNote: { id: 7, title: '周报' },
      getNoteMarkdown: () => '# 周报\n\n本周内容',
      onNotesMutated,
    });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '帮我在周报里加上明天的计划');
    pressEnter(textarea);

    await vi.waitFor(() => expect(api.chat).toHaveBeenCalledTimes(1));
    const request = getRequest()!;
    expect(request.messages).toEqual([{ role: 'user', content: '帮我在周报里加上明天的计划', images: [] }]);
    expect(request.note_context).toEqual({ note_id: 7, title: '周报', markdown: '# 周报\n\n本周内容' });
    expect(request.session_id).toBeTruthy();
    expect(request.request_id).toBeTruthy();
    expect(target.querySelector('[data-testid="ai-user-message"]')?.textContent).toContain('明天的计划');
    expect(target.querySelector('[data-testid="ai-thinking"]')?.textContent).toContain('思考中');

    emit({ kind: 'reasoning_delta', text: '先读取笔记' });
    emit({ kind: 'tool_started', call_id: 'call_1', name: 'read_note', label: '读取笔记', arguments: { note_id: 7 } });
    let card = target.querySelector('[data-testid="ai-tool-card"]');
    expect(card?.textContent).toContain('读取笔记');
    expect(card?.textContent).toContain('执行中');

    emit({ kind: 'tool_finished', call_id: 'call_1', name: 'read_note', ok: true, summary: '读取笔记《周报》', mutated: false });
    card = target.querySelector('[data-testid="ai-tool-card"]');
    expect(card?.textContent).toContain('读取笔记《周报》');
    expect(card?.textContent).toContain('完成');
    expect(onNotesMutated).not.toHaveBeenCalled();

    emit({ kind: 'tool_started', call_id: 'call_2', name: 'update_note', label: '修改笔记', arguments: { note_id: 7 } });
    emit({
      kind: 'tool_finished', call_id: 'call_2', name: 'update_note', ok: true,
      summary: '修改笔记《周报》（追加正文）', mutated: true, note_id: 7,
    });
    expect(onNotesMutated).toHaveBeenCalledWith([7]);
    expect(target.textContent).toContain('已修改笔记');

    emit({ kind: 'text_delta', text: '已经' });
    emit({ kind: 'text_delta', text: '帮你加上。' });
    emit({ kind: 'usage', step: 2, model: 'deepseek-chat', prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 });
    emit({ kind: 'done', content: '已经帮你加上。' });

    const assistant = target.querySelector('[data-testid="ai-assistant-message"]');
    expect(assistant?.textContent).toContain('已经帮你加上。');
    expect(assistant?.textContent).toContain('思考过程');
    expect(assistant?.textContent).toContain('deepseek-chat · 输入 120 · 输出 30 · 共 150 tokens');
    expect(target.querySelector('.ai-send-button')?.textContent).toBe('发送');
  });

  it('stops a running turn and shows the cancelled state', async () => {
    const { api, cancel, emit } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '你好');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());
    const stop = buttonByText(target, '停止');
    flushSync(() => stop.click());
    expect(cancel).toHaveBeenCalledTimes(1);
    emit({ kind: 'cancelled' });
    expect(target.textContent).toContain('已停止生成');
    expect(buttonByText(target, '发送')).toBeTruthy();
  });

  it('shows a send error from the event stream', async () => {
    const { api, emit } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '你好');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());
    emit({ kind: 'error', message: '请先配置 API Key' });
    expect(target.querySelector('[role="alert"]')?.textContent).toContain('请先配置 API Key');
    expect(buttonByText(target, '发送')).toBeTruthy();
  });

  it('creates new conversations, lists them and deletes them', async () => {
    const { api, emit } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '第一个问题');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());
    emit({ kind: 'text_delta', text: '第一个回答' });
    emit({ kind: 'done', content: '第一个回答' });

    flushSync(() => buttonByLabel(target, '新对话').click());
    expect(target.querySelector('[data-testid="ai-user-message"]')).toBeNull();
    expect(target.textContent).toContain('有什么可以帮你');

    flushSync(() => buttonByLabel(target, '历史会话').click());
    const items = target.querySelectorAll('.ai-conversation-item');
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain('新对话');
    expect(items[1].textContent).toContain('第一个问题');

    // Switch back to the first conversation.
    flushSync(() => (items[1].querySelector('.ai-conversation-open') as HTMLButtonElement).click());
    expect(target.textContent).toContain('第一个回答');

    // Delete the active conversation -> falls back to the remaining one.
    flushSync(() => buttonByLabel(target, '历史会话').click());
    const again = target.querySelectorAll('.ai-conversation-item');
    flushSync(() => (again[1].querySelector('.ai-conversation-delete') as HTMLButtonElement).click());
    expect(target.querySelectorAll('.ai-conversation-item')).toHaveLength(1);
  });

  it('shows the setup banner and disables sending until a DeepSeek key is configured', async () => {
    const { api } = fakeApi({
      ...PREFS,
      ai: { ...PREFS.ai, api_key_set: false, api_key_hint: '' },
    });
    const onOpenSettings = vi.fn();
    const target = mountPanel({ api, onOpenSettings });
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="ai-setup-banner"]')).not.toBeNull();
    });
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '你好');
    const send = buttonByText(target, '发送');
    expect(send.disabled).toBe(true);
    flushSync(() => buttonByText(target, '前往设置').click());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('degrades gracefully when AI is unavailable in the browser build', async () => {
    const api = {
      getPreferences: vi.fn(async () => {
        throw new Error('AI 助手暂不支持在浏览器端使用。请使用桌面端 Z-Notes');
      }),
      updatePreferences: vi.fn(),
      updateAiConfig: vi.fn(),
      listModels: vi.fn(),
      chat: vi.fn(),
      usageSummary: vi.fn(),
    } as unknown as AiApi;
    const target = mountPanel({ api });
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="ai-unavailable"]')).not.toBeNull();
    });
    expect(target.textContent).toContain('浏览器端');
    expect(target.querySelector('textarea')).toBeNull();
  });

  it('persists conversations across remounts', async () => {
    const storage = memoryStorage();
    const first = fakeApi();
    const target = mountPanel({ api: first.api, storage });
    await vi.waitFor(() => expect(first.api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '记住我');
    pressEnter(textarea);
    await vi.waitFor(() => expect(first.chat).toHaveBeenCalled());
    first.emit({ kind: 'text_delta', text: '记住了' });
    first.emit({ kind: 'done', content: '记住了' });
    mounted.pop()?.destroy();

    const second = fakeApi();
    const restored = mountPanel({ api: second.api, storage });
    await vi.waitFor(() => expect(second.api.getPreferences).toHaveBeenCalled());
    expect(restored.textContent).toContain('记住我');
    expect(restored.textContent).toContain('记住了');
  });
});
