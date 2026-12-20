import { describe, expect, it } from 'vitest';
import {
  applyAiEvent,
  assistantText,
  chatHistoryFor,
  conversationTitle,
  createConversation,
  formatTurnUsage,
  withUserTurn,
  type AiConversation,
} from './aiChatModel';
import {
  addConversation,
  loadConversations,
  removeConversation,
  replaceConversation,
  saveConversations,
  AI_CONVERSATIONS_KEY,
  MAX_CONVERSATIONS,
  MAX_MESSAGES_PER_CONVERSATION,
  MAX_STORED_CHARS,
  type ConversationStorage,
} from './aiConversations';

function memoryStorage(initial: Record<string, string> = {}): ConversationStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function event(requestId: string, kind: string, extra: Record<string, unknown> = {}) {
  return { request_id: requestId, session_id: 'sess', kind, ...extra } as Parameters<typeof applyAiEvent>[2];
}

describe('ai chat model', () => {
  it('creates conversations, derives titles and appends user turns with an assistant placeholder', () => {
    const conversation = createConversation(1000);
    expect(conversation.title).toBe('新对话');
    expect(conversation.messages).toEqual([]);

    const { conversation: next, assistantId } = withUserTurn(conversation, '请帮我总结当前笔记的内容并列出要点', 2000);
    expect(next.messages).toHaveLength(2);
    expect(next.messages[0].role).toBe('user');
    expect(next.messages[0].content).toBe('请帮我总结当前笔记的内容并列出要点');
    expect(next.messages[1].role).toBe('assistant');
    expect(next.messages[1].status).toBe('streaming');
    expect(next.messages[1].id).toBe(assistantId);
    expect(next.title).toBe('请帮我总结当前笔记的内容并列出要点');
    expect(conversationTitle(next.messages)).toBe(next.title);
    expect(next.updatedAt).toBe(2000);
  });

  it('streams text and reasoning deltas into the assistant message', () => {
    const start = createConversation();
    const { conversation, assistantId } = withUserTurn(start, '你好');
    let current: AiConversation = conversation;
    current = applyAiEvent(current, assistantId, event('r1', 'reasoning_delta', { text: '先想' })).conversation;
    current = applyAiEvent(current, assistantId, event('r1', 'reasoning_delta', { text: '一想' })).conversation;
    current = applyAiEvent(current, assistantId, event('r1', 'text_delta', { text: '你' })).conversation;
    current = applyAiEvent(current, assistantId, event('r1', 'text_delta', { text: '好' })).conversation;
    const assistant = current.messages[1];
    expect(assistant.reasoning).toBe('先想一想');
    expect(assistantText(assistant)).toBe('你好');
    expect(assistant.status).toBe('streaming');
    expect(assistant.parts).toEqual([{ kind: 'text', text: '你好' }]);
  });

  it('tracks tool cards, mutated note ids and usage', () => {
    const start = createConversation();
    const { conversation, assistantId } = withUserTurn(start, '搜索并修改');
    let current = applyAiEvent(conversation, assistantId, event('r1', 'tool_started', {
      call_id: 'call_1', name: 'search_notes', label: '检索笔记', arguments: { query: '工作' },
    })).conversation;
    let assistant = current.messages[1];
    expect(assistant.parts).toHaveLength(1);
    expect(assistant.parts[0]).toMatchObject({ kind: 'tool', callId: 'call_1', label: '检索笔记', status: 'running' });

    let result = applyAiEvent(current, assistantId, event('r1', 'tool_finished', {
      call_id: 'call_1', name: 'search_notes', ok: true, summary: '检索「工作」：2 条结果', mutated: false,
    }));
    current = result.conversation;
    expect(result.mutatedNoteIds).toEqual([]);
    expect(current.messages[1].parts[0]).toMatchObject({ status: 'done', summary: '检索「工作」：2 条结果' });

    current = applyAiEvent(current, assistantId, event('r1', 'tool_started', {
      call_id: 'call_2', name: 'update_note', label: '修改笔记', arguments: { note_id: 7 },
    })).conversation;
    result = applyAiEvent(current, assistantId, event('r1', 'tool_finished', {
      call_id: 'call_2', name: 'update_note', ok: true, summary: '修改笔记《旧标题》', mutated: true, note_id: 7,
    }));
    expect(result.mutatedNoteIds).toEqual([7]);
    current = result.conversation;

    current = applyAiEvent(current, assistantId, event('r1', 'tool_started', {
      call_id: 'call_3', name: 'create_note', label: '创建笔记', arguments: { title: '新' },
    })).conversation;
    result = applyAiEvent(current, assistantId, event('r1', 'tool_finished', {
      call_id: 'call_3', name: 'create_note', ok: true, summary: '创建笔记《新》', mutated: true, note_id: 12, created_note_id: 12,
    }));
    expect(result.mutatedNoteIds).toEqual([12]);
    current = result.conversation;

    current = applyAiEvent(current, assistantId, event('r1', 'usage', {
      step: 0, model: 'deepseek-chat', prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
    })).conversation;
    assistant = current.messages[1];
    expect(assistant.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15, model: 'deepseek-chat' });
    expect(formatTurnUsage(assistant.usage)).toBe('deepseek-chat · 输入 10 · 输出 5 · 共 15 tokens');

    current = applyAiEvent(current, assistantId, event('r1', 'done', { content: '完成' })).conversation;
    assistant = current.messages[1];
    expect(assistant.status).toBe('done');
    expect(assistantText(assistant)).toBe('完成');
    expect(assistant.parts.filter((part) => part.kind === 'tool')).toHaveLength(3);
  });

  it('fills the final content when no text streamed, and records cancel/error states', () => {
    const start = createConversation();
    const first = withUserTurn(start, '问题一');
    let current = applyAiEvent(first.conversation, first.assistantId, event('r1', 'done', { content: '非流式答案' })).conversation;
    expect(assistantText(current.messages[1])).toBe('非流式答案');

    const second = withUserTurn(current, '问题二');
    current = applyAiEvent(second.conversation, second.assistantId, event('r2', 'cancelled')).conversation;
    expect(current.messages[3].status).toBe('cancelled');

    const third = withUserTurn(current, '问题三');
    current = applyAiEvent(third.conversation, third.assistantId, event('r3', 'error', { message: '缺少 API Key' })).conversation;
    expect(current.messages[5].status).toBe('error');
    expect(current.messages[5].error).toBe('缺少 API Key');

    // Failed tool calls mark the card as error.
    const fourth = withUserTurn(current, '问题四');
    let c4 = applyAiEvent(fourth.conversation, fourth.assistantId, event('r4', 'tool_started', { call_id: 'c', name: 'read_note', label: '读取笔记' })).conversation;
    c4 = applyAiEvent(c4, fourth.assistantId, event('r4', 'tool_finished', { call_id: 'c', name: 'read_note', ok: false, summary: '读取笔记失败' })).conversation;
    expect(c4.messages[7].parts[0]).toMatchObject({ status: 'error', summary: '读取笔记失败' });
  });

  it('builds bounded user/assistant text history and skips streaming placeholders', () => {
    const start = createConversation();
    const first = withUserTurn(start, '第一问');
    let current = applyAiEvent(first.conversation, first.assistantId, event('r1', 'text_delta', { text: '第一答' })).conversation;
    current = applyAiEvent(current, first.assistantId, event('r1', 'done', { content: '第一答' })).conversation;
    const second = withUserTurn(current, '第二问');
    current = applyAiEvent(second.conversation, second.assistantId, event('r2', 'tool_started', { call_id: 'x', name: 'list_folders', label: '查看文件夹' })).conversation;
    expect(chatHistoryFor(current.messages)).toEqual([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答' },
      { role: 'user', content: '第二问' },
    ]);
  });
});

describe('ai conversation persistence', () => {
  it('starts fresh when storage is empty or corrupt', () => {
    const empty = loadConversations(memoryStorage());
    expect(empty.conversations).toHaveLength(1);
    expect(empty.activeId).toBe(empty.conversations[0].id);

    const corrupt = loadConversations(memoryStorage({ [AI_CONVERSATIONS_KEY]: '{not json' }));
    expect(corrupt.conversations).toHaveLength(1);

    const badShape = loadConversations(memoryStorage({ [AI_CONVERSATIONS_KEY]: JSON.stringify({ conversations: [{ nope: true }] }) }));
    expect(badShape.conversations).toHaveLength(1);
  });

  it('round-trips conversations, marks interrupted streams done and supports add/remove/replace', () => {
    const storage = memoryStorage();
    const start = createConversation(1000);
    const { conversation, assistantId } = withUserTurn(start, '你好', 2000);
    let current = applyAiEvent(conversation, assistantId, event('r1', 'tool_started', { call_id: 'c1', name: 'read_note', label: '读取笔记' })).conversation;
    current = applyAiEvent(current, assistantId, event('r1', 'text_delta', { text: '回答' })).conversation;
    const state = { activeId: current.id, conversations: [current] };
    saveConversations(state, storage);
    expect(storage.data.has(AI_CONVERSATIONS_KEY)).toBe(true);

    const loaded = loadConversations(storage);
    expect(loaded.conversations).toHaveLength(1);
    const restored = loaded.conversations[0];
    expect(restored.title).toBe('你好');
    expect(restored.messages[1].status).toBe('done');
    expect(restored.messages[1].parts[0]).toMatchObject({ status: 'done', summary: '已中断' });
    expect(assistantText(restored.messages[1])).toBe('回答');

    const added = addConversation(state, 3000);
    expect(added.conversations).toHaveLength(2);
    expect(added.activeId).not.toBe(current.id);

    const replaced = replaceConversation(added, { ...current, title: '改名' });
    expect(replaced.conversations.find((c) => c.id === current.id)?.title).toBe('改名');

    const removed = removeConversation(added, added.activeId);
    expect(removed.conversations).toHaveLength(1);
    expect(removed.activeId).toBe(current.id);
    const removedLast = removeConversation(removed, current.id);
    expect(removedLast.conversations).toHaveLength(1);
    expect(removedLast.conversations[0].id).not.toBe(current.id);
  });

  it('caps in-memory messages per conversation and keeps the established title', () => {
    let current = createConversation(1000);
    let firstTitle = '';
    for (let i = 0; i < 45; i += 1) {
      const turn = withUserTurn(current, `问题 ${i}`, 2000 + i);
      if (i === 0) firstTitle = turn.conversation.title;
      current = applyAiEvent(turn.conversation, turn.assistantId, event('r', 'done', { content: `回答 ${i}` })).conversation;
    }
    expect(current.messages.length).toBeLessThanOrEqual(MAX_MESSAGES_PER_CONVERSATION);
    expect(current.messages[current.messages.length - 1].role).toBe('assistant');
    expect(current.title).toBe(firstTitle);
  });

  it('bounds the serialized payload when conversations grow very large', () => {
    const bigText = '长'.repeat(30_000);
    const conversations = Array.from({ length: 3 }, (_, c) => ({
      id: `conv_${c}`,
      title: `会话 ${c}`,
      createdAt: 1000 + c,
      updatedAt: 1000 + c,
      messages: Array.from({ length: 30 }, (_, m) => ({
        id: `m_${c}_${m}`,
        role: (m % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: m % 2 === 0 ? bigText : undefined,
        parts: m % 2 === 0 ? [] : [{ kind: 'text' as const, text: bigText }],
        status: m % 2 === 0 ? undefined : ('done' as const),
      })),
    }));
    const storage = memoryStorage();
    saveConversations({ activeId: 'conv_0', conversations }, storage);
    const stored = storage.data.get(AI_CONVERSATIONS_KEY) ?? '';
    expect(stored.length).toBeLessThanOrEqual(MAX_STORED_CHARS);
    const loaded = loadConversations(storage);
    expect(loaded.activeId).toBe('conv_0');
    expect(loaded.conversations.some((c) => c.id === 'conv_0')).toBe(true);
    expect(loaded.conversations.length).toBeLessThanOrEqual(MAX_CONVERSATIONS);

    // A single oversized active conversation is trimmed from the oldest messages.
    const single = {
      id: 'only',
      title: '超大',
      createdAt: 1,
      updatedAt: 1,
      messages: Array.from({ length: 80 }, (_, m) => ({
        id: `s_${m}`,
        role: (m % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: m % 2 === 0 ? bigText : undefined,
        parts: m % 2 === 0 ? [] : [{ kind: 'text' as const, text: bigText }],
        status: m % 2 === 0 ? undefined : ('done' as const),
      })),
    };
    const storage2 = memoryStorage();
    saveConversations({ activeId: 'only', conversations: [single] }, storage2);
    const stored2 = storage2.data.get(AI_CONVERSATIONS_KEY) ?? '';
    expect(stored2.length).toBeLessThanOrEqual(MAX_STORED_CHARS);
    const loaded2 = loadConversations(storage2);
    expect(loaded2.conversations[0].messages.length).toBeGreaterThanOrEqual(2);
    expect(loaded2.conversations[0].messages.length).toBeLessThan(80);
  });
});
