import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { PreferencesDto_Serialize } from '../../ipc/bindings';
import type { AiApi, AiEventPayload } from './aiApi';
import AiPanel from './AiPanel';
import type { AiConversation, AiMessage } from './aiChatModel';
import { saveConversations, type ConversationStorage } from './aiConversations';

function makePrefs(overrides: Partial<PreferencesDto_Serialize['ai']> = {}): PreferencesDto_Serialize {
  return {
    theme: null,
    editor: { autosave_delay_ms: 500, snapshot_interval_ms: 5000, first_line_indent: false },
    ai: {
      provider: 'custom',
      base_url: 'https://api.example.com',
      model: 'test-model',
      context_length: 1000,
      supports_images: true,
      temperature: null,
      api_key_set: true,
      api_key_hint: '••••1234',
      updated_at: '2026-12-20T00:00:00.000Z',
      ...overrides,
    },
    updated_at: '2026-12-20T00:00:00.000Z',
  };
}

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function memoryStorage(): ConversationStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    data,
  };
}

function textTokens(tokens: number, ch = 'a'): string {
  return ch.repeat(tokens * 4);
}

function seedTurn(
  id: string,
  userText: string,
  assistantText: string,
  options: { usage?: number } = {},
): AiMessage[] {
  return [
    { id: `${id}-u`, role: 'user', content: userText, parts: [] },
    {
      id: `${id}-a`,
      role: 'assistant',
      parts: [{ kind: 'text', text: assistantText }],
      status: 'done',
      ...(options.usage
        ? { usage: { promptTokens: options.usage, completionTokens: 0, totalTokens: options.usage } }
        : {}),
    },
  ];
}

function seededStorage(messages: AiMessage[], title = '种子对话'): ConversationStorage {
  const conversation: AiConversation = {
    id: 'conv-seed',
    title,
    createdAt: 1000,
    updatedAt: 1000,
    messages,
  };
  const storage = memoryStorage();
  saveConversations({ activeId: conversation.id, conversations: [conversation] }, storage);
  return storage;
}

function fakeApi(
  prefs: PreferencesDto_Serialize = makePrefs(),
  options: {
    summarize?: (request: { request_id: string; text: string; max_chars: number | null }) => Promise<{ summary: string }>;
  } = {},
) {
  let current: { request: Parameters<AiApi['chat']>[0]; onEvent: (event: AiEventPayload) => void } | null = null;
  const order: string[] = [];
  const cancel = vi.fn(async () => undefined);
  const chat = vi.fn(async (request: Parameters<AiApi['chat']>[0], onEvent: (event: AiEventPayload) => void) => {
    order.push('chat');
    current = { request, onEvent };
    return { cancel };
  });
  const summarize = vi.fn(async (request: { request_id: string; text: string; max_chars: number | null }) => {
    order.push('summarize');
    if (options.summarize) return options.summarize(request);
    return { summary: '早期对话摘要：用户讨论过旧话题，助手已确认相关结论。' };
  });
  const api = {
    getPreferences: vi.fn(async () => prefs),
    updatePreferences: vi.fn(),
    updateAiConfig: vi.fn(),
    listModels: vi.fn(),
    usageSummary: vi.fn(),
    chat,
    summarize,
    cancel,
  } as unknown as AiApi;
  return {
    api,
    chat,
    summarize,
    cancel,
    order,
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

function pressEnter(element: HTMLElement): void {
  flushSync(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
}

function ringPercent(target: HTMLElement): number {
  const label = target.querySelector('[data-testid="ai-context-ring"]')?.getAttribute('aria-label') ?? '';
  const match = /（(\d+)%）/.exec(label);
  return match ? Number(match[1]) : Number.NaN;
}

function compactionCard(target: HTMLElement): HTMLElement | null {
  return target.querySelector('[data-testid="ai-compaction-card"]');
}

function expandCompaction(target: HTMLElement): string {
  const head = target.querySelector('.ai-compaction-head') as HTMLButtonElement;
  flushSync(() => head.click());
  return target.querySelector('[data-testid="ai-compaction-summary"]')?.textContent ?? '';
}

describe('AiPanel auto-compaction', () => {
  it('compacts after usage reaches 80% when a turn finishes, updates the card and ring, and keeps recent turns', async () => {
    const storage = seededStorage([
      ...seedTurn('t1', textTokens(100, 'a'), textTokens(100, 'b')),
      ...seedTurn('t2', textTokens(100, 'c'), textTokens(100, 'd')),
    ]);
    const { api, summarize, emit, getRequest } = fakeApi(makePrefs({ context_length: 1000 }));
    const target = mountPanel({ api, storage });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());

    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '新问题');
    pressEnter(textarea);
    await vi.waitFor(() => expect(getRequest()).toBeTruthy());
    expect(summarize).not.toHaveBeenCalled();

    emit({ kind: 'usage', step: 0, model: 'test-model', prompt_tokens: 700, completion_tokens: 100, total_tokens: 800 });
    emit({ kind: 'text_delta', text: '回答' });
    emit({ kind: 'done', content: '回答' });

    await vi.waitFor(() => expect(summarize).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(compactionCard(target)).not.toBeNull());
    const summaryRequest = summarize.mock.calls[0][0];
    expect(summaryRequest.request_id).toBeTruthy();
    expect(summaryRequest.max_chars).toBe(1200);
    expect(summaryRequest.text).toContain('[用户]');
    expect(summaryRequest.text).toContain('a'.repeat(400));

    const card = compactionCard(target)!;
    expect(card.textContent).toContain('上下文已自动压缩 · 已保留最近对话');
    expect(card.textContent).toContain('2 条旧消息已压缩为摘要');
    // Old first turn is replaced by the summary; recent turn and new messages remain.
    expect(target.textContent).not.toContain('a'.repeat(400));
    expect(target.textContent).not.toContain('b'.repeat(400));
    expect(target.textContent).toContain('c'.repeat(400));
    expect(target.textContent).toContain('新问题');

    const summaryText = expandCompaction(target);
    expect(summaryText).toContain('早期对话摘要：用户讨论过旧话题');
    expect((target.querySelector('.ai-compaction-head') as HTMLButtonElement).getAttribute('aria-expanded')).toBe('true');
    flushSync(() => (target.querySelector('.ai-compaction-head') as HTMLButtonElement).click());
    expect(target.querySelector('[data-testid="ai-compaction-summary"]')).toBeNull();

    // Ring recomputed from the compacted conversation and dropped below 80%.
    await vi.waitFor(() => expect(ringPercent(target)).toBeLessThan(80));
    expect(target.querySelector('[data-testid="ai-context-ring"]')?.getAttribute('data-level')).toBe('normal');
  });

  it('compacts before sending when the estimated context is already at 80%', async () => {
    const storage = seededStorage([
      ...seedTurn('t1', textTokens(125, 'a'), textTokens(125, 'b')),
      ...seedTurn('t2', textTokens(125, 'c'), textTokens(125, 'd')),
      ...seedTurn('t3', textTokens(125, 'e'), textTokens(125, 'f')),
      ...seedTurn('t4', textTokens(125, 'g'), textTokens(125, 'h')),
    ]);
    const { api, summarize, getRequest, order } = fakeApi(makePrefs({ context_length: 1100 }));
    const target = mountPanel({ api, storage });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    await vi.waitFor(() => expect(ringPercent(target)).toBeGreaterThanOrEqual(80));

    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '继续');
    pressEnter(textarea);
    await vi.waitFor(() => expect(getRequest()).toBeTruthy());
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['summarize', 'chat']);
    expect(summarize.mock.calls[0][0].text).toContain('a'.repeat(500));

    const request = getRequest()!;
    expect(request.messages[0].content).toContain('上下文摘要');
    expect(request.messages[0].content).toContain('早期对话摘要：用户讨论过旧话题');
    expect(JSON.stringify(request.messages)).not.toContain('a'.repeat(500));
    expect(JSON.stringify(request.messages)).toContain('c'.repeat(500));
    expect(request.messages[request.messages.length - 1]).toMatchObject({ role: 'user', content: '继续' });
    expect(compactionCard(target)).not.toBeNull();
  });

  it('falls back to trimming the oldest messages when summarising fails and still sends', async () => {
    const storage = seededStorage([
      ...seedTurn('t1', textTokens(125, 'a'), textTokens(125, 'b')),
      ...seedTurn('t2', textTokens(125, 'c'), textTokens(125, 'd')),
      ...seedTurn('t3', textTokens(125, 'e'), textTokens(125, 'f')),
      ...seedTurn('t4', textTokens(125, 'g'), textTokens(125, 'h')),
    ]);
    const { api, summarize, getRequest } = fakeApi(makePrefs({ context_length: 1100 }), {
      summarize: async () => {
        throw new Error('无法连接 AI 服务');
      },
    });
    const target = mountPanel({ api, storage });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '继续');
    pressEnter(textarea);
    await vi.waitFor(() => expect(getRequest()).toBeTruthy());
    expect(summarize).toHaveBeenCalledTimes(1);

    const request = getRequest()!;
    expect(JSON.stringify(request.messages)).not.toContain('a'.repeat(500));
    expect(JSON.stringify(request.messages)).not.toContain('上下文摘要');
    expect(JSON.stringify(request.messages)).toContain('c'.repeat(500));

    const card = compactionCard(target)!;
    expect(card).not.toBeNull();
    expect(card.getAttribute('data-fallback')).toBe('true');
    const summaryText = expandCompaction(target);
    expect(summaryText).toContain('摘要生成失败');
    expect(summaryText).toContain('无法连接 AI 服务');
    expect(target.querySelector('[data-testid="ai-compaction-notice"]')?.textContent).toContain('摘要生成失败');
    expect(ringPercent(target)).toBeLessThan(80);
  });

  it('can cancel an in-flight compaction and still sends with the original context', async () => {
    const storage = seededStorage([
      ...seedTurn('t1', textTokens(125, 'a'), textTokens(125, 'b')),
      ...seedTurn('t2', textTokens(125, 'c'), textTokens(125, 'd')),
      ...seedTurn('t3', textTokens(125, 'e'), textTokens(125, 'f')),
      ...seedTurn('t4', textTokens(125, 'g'), textTokens(125, 'h')),
    ]);
    let resolveSummary: ((value: { summary: string }) => void) | null = null;
    const { api, summarize, cancel, getRequest } = fakeApi(makePrefs({ context_length: 1100 }), {
      summarize: () => new Promise((resolve) => { resolveSummary = resolve; }),
    });
    const target = mountPanel({ api, storage });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '继续');
    pressEnter(textarea);
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-compaction-progress"]')).not.toBeNull());
    const cancelButton = Array.from(target.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === '取消压缩',
    ) as HTMLButtonElement;
    flushSync(() => cancelButton.click());
    expect(cancel).toHaveBeenCalledWith(summarize.mock.calls[0][0].request_id);
    resolveSummary!({ summary: '不应采用的摘要' });
    await vi.waitFor(() => expect(getRequest()).toBeTruthy());
    const request = getRequest()!;
    expect(JSON.stringify(request.messages)).toContain('a'.repeat(500));
    expect(JSON.stringify(request.messages)).not.toContain('上下文摘要');
    expect(compactionCard(target)).toBeNull();
    expect(target.querySelector('[data-testid="ai-compaction-notice"]')?.textContent).toContain('已取消自动压缩');
    expect(target.querySelector('[data-testid="ai-compaction-progress"]')).toBeNull();
  });

  it('does not compact repeatedly in the same turn when still above 80% after compaction', async () => {
    const storage = seededStorage([
      ...seedTurn('t1', textTokens(5, 'a'), textTokens(5, 'b')),
      ...seedTurn('t2', textTokens(450, 'c'), textTokens(450, 'd')),
    ]);
    const { api, summarize, getRequest, emit } = fakeApi(makePrefs({ context_length: 1000 }));
    const target = mountPanel({ api, storage });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '继续');
    pressEnter(textarea);
    await vi.waitFor(() => expect(getRequest()).toBeTruthy());
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(target.querySelector('[data-testid="ai-compaction-notice"]')?.textContent).toContain('不再重复压缩');
    expect(compactionCard(target)).not.toBeNull();

    // Finishing the turn must not trigger a second compaction attempt in the same turn.
    emit({ kind: 'usage', step: 0, model: 'test-model', prompt_tokens: 900, completion_tokens: 20, total_tokens: 920 });
    emit({ kind: 'done', content: '完成' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(target.querySelector('[data-testid="ai-compaction-notice"]')?.textContent).toContain('不再重复压缩');
  });

  it('persists the compaction card and restores it after remount', async () => {
    const storage = seededStorage([
      ...seedTurn('t1', textTokens(125, 'a'), textTokens(125, 'b')),
      ...seedTurn('t2', textTokens(125, 'c'), textTokens(125, 'd')),
      ...seedTurn('t3', textTokens(125, 'e'), textTokens(125, 'f')),
      ...seedTurn('t4', textTokens(125, 'g'), textTokens(125, 'h')),
    ]);
    const first = fakeApi(makePrefs({ context_length: 1100 }), {
      summarize: async () => ({ summary: '持久化摘要内容：旧对话已压缩。' }),
    });
    const target = mountPanel({ api: first.api, storage });
    await vi.waitFor(() => expect(first.api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '继续');
    pressEnter(textarea);
    await vi.waitFor(() => expect(first.chat).toHaveBeenCalled());
    await vi.waitFor(() => expect(compactionCard(target)).not.toBeNull());
    mounted.pop()?.destroy();

    const second = fakeApi(makePrefs({ context_length: 1100 }));
    const restored = mountPanel({ api: second.api, storage });
    await vi.waitFor(() => expect(second.api.getPreferences).toHaveBeenCalled());
    const card = compactionCard(restored);
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('上下文已自动压缩 · 已保留最近对话');
    expect(restored.textContent).not.toContain('a'.repeat(500));
    expect(expandCompaction(restored)).toContain('持久化摘要内容：旧对话已压缩。');
  });
});

describe('AiPanel tool card grouping and collapsible details', () => {
  it('groups consecutive tool calls and expands arguments and results on demand', async () => {
    const { api, emit } = fakeApi(makePrefs({ context_length: 65536 }));
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '读一下再改');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());

    emit({ kind: 'tool_started', call_id: 'c1', name: 'read_note', label: '读取笔记范围', arguments: { note_id: 7, offset: 1 } });
    emit({
      kind: 'tool_finished', call_id: 'c1', name: 'read_note', label: '读取笔记范围', ok: true,
      summary: '读取笔记《周报》（共 10 行）', mutated: false, note_id: 7,
    });
    emit({ kind: 'tool_started', call_id: 'c2', name: 'edit_note', label: '编辑笔记补丁', arguments: { note_id: 7, old_string: '旧' } });
    emit({
      kind: 'tool_finished', call_id: 'c2', name: 'edit_note', label: '编辑笔记补丁', ok: true,
      summary: '编辑笔记《周报》（第 2 行，替换 1 处）', mutated: true, note_id: 7,
    });

    const group = target.querySelector('[data-testid="ai-tool-group"]');
    expect(group).not.toBeNull();
    expect(group?.textContent).toContain('工具调用 · 2 步');
    const cards = target.querySelectorAll('[data-testid="ai-tool-card"]');
    expect(cards).toHaveLength(2);

    const firstCard = cards[0] as HTMLElement;
    const toggle = firstCard.querySelector('button[aria-label="展开工具详情"]') as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(firstCard.querySelector('[data-testid="ai-tool-details"]')).toBeNull();
    flushSync(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const details = firstCard.querySelector('[data-testid="ai-tool-details"]') as HTMLElement;
    expect(details).not.toBeNull();
    expect(details.textContent).toContain('"note_id": 7');
    expect(details.textContent).toContain('"offset": 1');
    expect(details.textContent).toContain('读取笔记《周报》（共 10 行）');

    const collapse = firstCard.querySelector('button[aria-label="收起工具详情"]') as HTMLButtonElement;
    flushSync(() => collapse.click());
    expect(firstCard.querySelector('[data-testid="ai-tool-details"]')).toBeNull();
  });
});
