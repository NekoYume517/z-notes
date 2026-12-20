import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { PreferencesDto_Serialize } from '../../ipc/bindings';
import type { AiApi, AiEventPayload } from './aiApi';
import { AI_CONVERSATIONS_KEY, type ConversationStorage } from './aiConversations';
import type { AiConversation, AiMessage, AiToolPart } from './aiChatModel';
import AiPanel from './AiPanel';

const PREFS: PreferencesDto_Serialize = {
  theme: null,
  editor: { autosave_delay_ms: 500, snapshot_interval_ms: 5000, first_line_indent: false },
  ai: {
    provider: 'deepseek', base_url: 'https://api.deepseek.com', model: 'deepseek-chat',
    context_length: 65536, supports_images: false, temperature: null,
    api_key_set: true, api_key_hint: '••••1234', updated_at: '2026-12-20T00:00:00.000Z',
  },
  updated_at: '2026-12-20T00:00:00.000Z',
};

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.restoreAllMocks();
});

function memoryStorage(initial: Record<string, string> = {}): ConversationStorage {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function storageWith(state: { activeId: string; conversations: AiConversation[] }): ConversationStorage {
  return memoryStorage({ [AI_CONVERSATIONS_KEY]: JSON.stringify(state) });
}

function fakeApi() {
  let current: { request: Parameters<AiApi['chat']>[0]; onEvent: (event: AiEventPayload) => void } | null = null;
  const chat = vi.fn(async (request: Parameters<AiApi['chat']>[0], onEvent: (event: AiEventPayload) => void) => {
    current = { request, onEvent };
    return { cancel: vi.fn(async () => undefined) };
  });
  const api = {
    getPreferences: vi.fn(async () => PREFS),
    updatePreferences: vi.fn(),
    updateAiConfig: vi.fn(),
    listModels: vi.fn(),
    usageSummary: vi.fn(),
    chat,
  } as unknown as AiApi;
  const payload = (partial: Partial<AiEventPayload>) => ({
    request_id: current!.request.request_id,
    session_id: current!.request.session_id,
    ...partial,
  }) as AiEventPayload;
  return {
    api,
    chat,
    emitRaw: (partial: Partial<AiEventPayload>) => {
      if (!current) throw new Error('chat not started');
      current.onEvent(payload(partial));
    },
    emit: (partial: Partial<AiEventPayload>) => {
      if (!current) throw new Error('chat not started');
      flushSync(() => current!.onEvent(payload(partial)));
    },
  };
}

function mountPanel(props: Partial<Parameters<typeof AiPanel>[0]> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  const render = (extra: Partial<Parameters<typeof AiPanel>[0]> = {}) => {
    flushSync(() => instance.render(createElement(AiPanel, { storage: memoryStorage(), ...props, ...extra })));
  };
  render();
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return { target, render };
}

function setTextarea(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
  flushSync(() => {
    if (setter) setter.call(textarea, value);
    else textarea.value = value;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function pressEnter(element: HTMLElement): void {
  flushSync(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
}

function toolPart(index: number): AiToolPart {
  return {
    kind: 'tool',
    callId: `call_${index}`,
    name: 'list_notes',
    label: '列出笔记',
    arguments: { limit: (index % 50) + 1 },
    status: 'done',
    summary: `列出笔记（第 ${index} 次）`,
    mutated: false,
    noteId: null,
    createdNoteId: null,
  };
}

function conversationWith(messages: AiMessage[]): { activeId: string; conversations: AiConversation[] } {
  return {
    activeId: 'conv_history',
    conversations: [
      {
        id: 'conv_history',
        title: '历史会话',
        createdAt: 1,
        updatedAt: 1,
        messages,
      },
    ],
  };
}

function scrollMetrics(element: HTMLElement, initial: { height: number; client: number; top: number }) {
  const state = { ...initial };
  const scrollTo = vi.fn((options: ScrollToOptions | number, y?: number) => {
    if (typeof options === 'object' && options !== null) {
      state.top = typeof options.top === 'number' ? options.top : state.top;
    } else if (typeof options === 'number' && typeof y === 'number') {
      state.top = y;
    }
  });
  Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => state.height });
  Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => state.client });
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => state.top,
    set: (value: number) => { state.top = value; },
  });
  Object.defineProperty(element, 'scrollTo', { configurable: true, writable: true, value: scrollTo });
  return { state, scrollTo };
}

describe('AiPanel render-loop performance', () => {
  it('coalesces streamed deltas into one commit per frame instead of one per token', async () => {
    const { api, emitRaw, chat } = fakeApi();
    const { target } = mountPanel({ api, storage: memoryStorage() });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '长回答');
    pressEnter(textarea);
    await vi.waitFor(() => expect(chat).toHaveBeenCalled());

    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(target, { childList: true, subtree: true, characterData: true });

    const expected = Array.from({ length: 80 }, (_, i) => `词${i}`).join('');
    for (let i = 0; i < 80; i += 1) emitRaw({ kind: 'text_delta', text: `词${i}` });
    // Nothing is committed synchronously inside the event loop turn.
    expect(target.querySelector('.ai-md')).toBeNull();
    await vi.waitFor(() => {
      expect(target.querySelector('.ai-md')?.textContent).toBe(expected);
    });
    observer.disconnect();
    // 80 deltas were folded into a single flush (far fewer DOM mutations).
    expect(mutations.length).toBeLessThan(20);
    emitRaw({ kind: 'done', content: expected });
  });

  it('does not render or scroll streamed deltas while the panel is closed, then flushes on reopen', async () => {
    const { api, emitRaw, emit, chat } = fakeApi();
    const { target, render } = mountPanel({ api, storage: memoryStorage() });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '问题');
    pressEnter(textarea);
    await vi.waitFor(() => expect(chat).toHaveBeenCalled());
    emit({ kind: 'text_delta', text: '第一段' });
    await vi.waitFor(() => expect(target.querySelector('.ai-md')?.textContent).toBe('第一段'));

    const messages = target.querySelector('[data-testid="ai-messages"]') as HTMLElement;
    const metrics = scrollMetrics(messages, { height: 1200, client: 400, top: 800 });
    metrics.scrollTo.mockClear();

    render({ open: false });
    emitRaw({ kind: 'text_delta', text: '隐藏期间的内容' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(target.querySelector('.ai-md')?.textContent).toBe('第一段');
    expect(metrics.scrollTo).not.toHaveBeenCalled();

    render({ open: true });
    await vi.waitFor(() => {
      expect(target.querySelector('.ai-md')?.textContent).toBe('第一段隐藏期间的内容');
    });
  });

  it('only renders messages near the viewport in a long conversation', async () => {
    const messages: AiMessage[] = [];
    for (let i = 0; i < 20; i += 1) {
      messages.push({ id: `u${i}`, role: 'user', content: `问题 ${i}`, parts: [] });
      messages.push({
        id: `a${i}`,
        role: 'assistant',
        status: 'done',
        parts: [{ kind: 'text', text: `历史回答 ${i} ` + '内容'.repeat(80) }],
      });
    }
    const { api } = fakeApi();
    const { target } = mountPanel({ api, storage: storageWith(conversationWith(messages)) });
    const rendered = target.querySelectorAll('.ai-message');
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThan(20);
    expect(target.textContent).toContain('历史回答 19');
    expect(target.textContent).not.toContain('问题 0');
    expect(target.querySelector('.ai-message-spacer')).not.toBeNull();

    // Scroll to the top (wheel up pauses follow) and the first message mounts.
    const list = target.querySelector('[data-testid="ai-messages"]') as HTMLElement;
    const metrics = scrollMetrics(list, { height: 6000, client: 500, top: 0 });
    const wheel = new Event('wheel', { bubbles: true });
    Object.defineProperty(wheel, 'deltaY', { value: -1 });
    flushSync(() => list.dispatchEvent(wheel));
    metrics.state.top = 0;
    flushSync(() => list.dispatchEvent(new Event('scroll', { bubbles: true })));
    await vi.waitFor(() => expect(target.textContent).toContain('问题 0'));
    expect(target.querySelectorAll('.ai-message').length).toBeLessThan(20);
  });

  it('windows tool cards inside a single long assistant turn', async () => {
    const parts = [
      ...Array.from({ length: 80 }, (_, index) => toolPart(index)),
      { kind: 'text' as const, text: '最终回答：全部完成。' },
    ];
    const messages: AiMessage[] = [
      { id: 'u1', role: 'user', content: '批量操作', parts: [] },
      { id: 'a1', role: 'assistant', status: 'done', parts },
    ];
    const { api } = fakeApi();
    const { target } = mountPanel({ api, storage: storageWith(conversationWith(messages)) });
    const cards = target.querySelectorAll('[data-testid="ai-tool-card"]');
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.length).toBeLessThan(40);
    expect(target.textContent).toContain('最终回答：全部完成。');
    expect(target.querySelector('.ai-part-spacer')).not.toBeNull();
    expect(target.querySelectorAll('.ai-message').length).toBe(2);
  });

  it('does not re-render or mutate history messages when a later turn streams', async () => {
    const { api, emit, emitRaw, chat } = fakeApi();
    const { target } = mountPanel({ api, storage: memoryStorage() });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '第一问');
    pressEnter(textarea);
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1));
    emit({ kind: 'text_delta', text: '第一答' });
    await vi.waitFor(() => expect(target.querySelector('.ai-md')?.textContent).toBe('第一答'));
    emit({ kind: 'done', content: '第一答' });

    const firstAssistant = target.querySelector('[data-testid="ai-assistant-message"]') as HTMLElement;
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(firstAssistant, { childList: true, subtree: true, characterData: true });

    setTextarea(textarea, '第二问');
    pressEnter(textarea);
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(2));
    for (let i = 0; i < 30; i += 1) emitRaw({ kind: 'text_delta', text: `新${i}` });
    await vi.waitFor(() => {
      const messages = target.querySelectorAll('[data-testid="ai-assistant-message"]');
      expect(messages[1]?.querySelector('.ai-md')?.textContent).toContain('新29');
    });
    observer.disconnect();
    expect(mutations.length).toBe(0);
    expect(firstAssistant.isConnected).toBe(true);
    expect(firstAssistant.querySelector('.ai-md')?.textContent).toBe('第一答');
    emitRaw({ kind: 'done', content: '新回答' });
  });

  it('previews huge tool arguments without serialising the full payload', async () => {
    const { api, emit, chat } = fakeApi();
    const { target } = mountPanel({ api, storage: memoryStorage() });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '改一下');
    pressEnter(textarea);
    await vi.waitFor(() => expect(chat).toHaveBeenCalled());
    emit({
      kind: 'tool_started',
      call_id: 'huge',
      name: 'edit_note',
      label: '编辑笔记补丁',
      arguments: { note_id: 3, old_string: '旧内容'.repeat(60_000), new_string: 'x'.repeat(200_000) },
    });
    const args = target.querySelector('.ai-tool-args') as HTMLElement;
    expect(args).not.toBeNull();
    expect(args.textContent!.length).toBeLessThanOrEqual(82);
    expect(args.textContent!.endsWith('…')).toBe(true);
    expect(target.querySelector('[data-testid="ai-tool-card"]')?.textContent).toContain('执行中');
  });
});
