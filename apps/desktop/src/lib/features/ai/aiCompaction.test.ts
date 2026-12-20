import { describe, expect, it } from 'vitest';
import {
  AI_AUTO_COMPACT_RATIO,
  applyCompaction,
  buildCompactionTranscript,
  groupMessagesForCompaction,
  planCompaction,
  shouldAutoCompact,
} from './aiCompaction';
import {
  chatHistoryFor,
  createConversation,
  withUserTurn,
  type AiConversation,
  type AiMessage,
} from './aiChatModel';
import { contextUsageFor } from './aiContextUsage';
import {
  AI_CONVERSATIONS_KEY,
  loadConversations,
  saveConversations,
  type ConversationStorage,
} from './aiConversations';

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

function textOfTokens(tokens: number): string {
  return 'x'.repeat(tokens * 4);
}

function turn(
  id: string,
  userTokens: number,
  assistantTokens: number,
  options: { tool?: boolean; usage?: number } = {},
): AiMessage[] {
  const user: AiMessage = {
    id: `${id}-u`,
    role: 'user',
    content: textOfTokens(userTokens),
    parts: [],
  };
  const parts: AiMessage['parts'] = [];
  if (options.tool) {
    parts.push({
      kind: 'tool',
      callId: `${id}-call`,
      name: 'read_note',
      label: '读取笔记范围',
      arguments: { note_id: 7, offset: 1 },
      status: 'done',
      summary: '读取笔记《九九乘法表》（共 20 行）',
      mutated: false,
      noteId: 7,
      createdNoteId: null,
    });
  }
  parts.push({ kind: 'text', text: textOfTokens(assistantTokens) });
  const assistant: AiMessage = {
    id: `${id}-a`,
    role: 'assistant',
    parts,
    status: 'done',
    ...(options.usage
      ? { usage: { promptTokens: options.usage, completionTokens: 0, totalTokens: options.usage } }
      : {}),
  };
  return [user, assistant];
}

function conversationWith(turns: AiMessage[][], now = 1000): AiConversation {
  return {
    id: 'conv-test',
    title: '测试对话',
    createdAt: now,
    updatedAt: now,
    messages: turns.flat(),
  };
}

describe('auto-compaction model', () => {
  it('triggers at exactly 80% usage (and by estimate when no usage exists)', () => {
    const usageConversation = conversationWith([
      turn('t1', 10, 10, { usage: 8000 }),
    ]);
    expect(AI_AUTO_COMPACT_RATIO).toBe(0.8);
    expect(shouldAutoCompact(usageConversation, 10_000)).toBe(true);
    expect(shouldAutoCompact(usageConversation, 10_001)).toBe(false);
    expect(shouldAutoCompact(usageConversation, null)).toBe(false);
    expect(shouldAutoCompact(usageConversation, 0)).toBe(false);

    // No usage: estimate from message text (80% of 1000 = 800 tokens).
    const estimated = conversationWith([[{
      id: 'u1', role: 'user', content: textOfTokens(800), parts: [],
    }]]);
    expect(shouldAutoCompact(estimated, 1000)).toBe(true);
    expect(shouldAutoCompact(estimated, 1001)).toBe(false);
  });

  it('groups messages by user turn so tool calls stay with their turn', () => {
    const conversation = conversationWith([
      turn('t1', 5, 5, { tool: true }),
      turn('t2', 5, 5),
      turn('t3', 5, 5),
    ]);
    const groups = groupMessagesForCompaction(conversation.messages);
    expect(groups).toHaveLength(3);
    expect(groups[0].messages.map((message) => message.id)).toEqual(['t1-u', 't1-a']);
    expect(groups[0].messages[1].parts[0].kind).toBe('tool');
  });

  it('plans the oldest ~30% to compact and keeps the recent ~70% intact', () => {
    const conversation = conversationWith([
      turn('t1', 10, 30),
      turn('t2', 10, 30, { tool: true }),
      turn('t3', 10, 30),
      turn('t4', 10, 30),
    ]);
    // 4 groups × 40 tokens; target 30% = 48; nearest boundary is the first group (25%).
    const plan = planCompaction(conversation.messages);
    expect(plan).not.toBeNull();
    expect(plan!.oldGroups).toBe(1);
    expect(plan!.keptGroups).toBe(3);
    expect(plan!.oldMessages.map((message) => message.id)).toEqual(['t1-u', 't1-a']);
    expect(plan!.keptMessages.map((message) => message.id)).toEqual([
      't2-u', 't2-a', 't3-u', 't3-a', 't4-u', 't4-a',
    ]);
    expect(plan!.oldTokens).toBe(40);
    expect(plan!.keptTokens).toBeGreaterThan(120);
    expect(plan!.oldTokens / plan!.totalTokens).toBeLessThanOrEqual(0.3);
    expect(plan!.keptTokens / plan!.totalTokens).toBeGreaterThanOrEqual(0.7);
    // Tool call + result part inside the kept assistant turn is preserved verbatim.
    const keptTool = plan!.keptMessages[1].parts[0];
    expect(keptTool.kind).toBe('tool');
    if (keptTool.kind === 'tool') {
      expect(keptTool.summary).toContain('读取笔记');
      expect(keptTool.arguments).toEqual({ note_id: 7, offset: 1 });
    }
    // A single-turn conversation has no safe split.
    expect(planCompaction(turn('only', 100, 100))).toBeNull();
  });

  it('builds a transcript with text, images and tool calls/results', () => {
    const messages: AiMessage[] = [
      {
        id: 'u1',
        role: 'user',
        content: '最后一行我插入了一张图片你能看到吗',
        images: [{ dataUrl: 'data:image/png;base64,AAAA', mime: 'image/png' }],
        parts: [],
      },
      {
        id: 'a1',
        role: 'assistant',
        status: 'done',
        reasoning: '先读取笔记',
        parts: [
          {
            kind: 'tool',
            callId: 'c1',
            name: 'view_note_image',
            label: '查看图片',
            arguments: { note_id: 7, index: 1 },
            status: 'done',
            summary: '查看笔记《九九乘法表》图片：table.png',
            mutated: false,
            noteId: 7,
            createdNoteId: null,
          },
          { kind: 'text', text: '我看到了，最后一行是一张乘法表图片。' },
        ],
      },
    ];
    const transcript = buildCompactionTranscript(messages);
    expect(transcript).toContain('[用户]');
    expect(transcript).toContain('最后一行我插入了一张图片你能看到吗');
    expect(transcript).toContain('[用户发送了 1 张图片]');
    expect(transcript).toContain('[助手思考]');
    expect(transcript).toContain('[工具调用] 查看图片（view_note_image）');
    expect(transcript).toContain('"note_id":7');
    expect(transcript).toContain('结果：查看笔记《九九乘法表》图片：table.png');
    expect(transcript).toContain('[助手]\n我看到了');
  });

  it('replaces old messages with a summary anchor, keeps recent messages and lowers context usage', () => {
    const conversation = conversationWith([
      turn('t1', 250, 750),
      turn('t2', 250, 750),
      turn('t3', 250, 750, { usage: 4000 }),
      turn('t4', 250, 750, { usage: 4000 }),
    ]);
    const contextLength = 4500;
    const before = contextUsageFor(conversation, contextLength);
    expect(before.used).toBe(4000);
    expect(before.fraction).toBeGreaterThanOrEqual(0.8);

    const plan = planCompaction(conversation.messages)!;
    const summary = '用户此前询问了九九乘法表最后一行图片的内容；助手读取并确认那是一张乘法表。';
    const compacted = applyCompaction(conversation, plan, summary, { now: 5000 });
    expect(compacted.messages[0].compaction).toMatchObject({
      kind: 'compaction',
      summary,
      compactedAt: 5000,
      compactedMessages: plan.oldMessages.length,
      keptMessages: plan.keptMessages.length,
    });
    expect(compacted.messages[0].content).toBe(summary);
    expect(compacted.messages.slice(1).map((message) => message.id)).toEqual(
      plan.keptMessages.map((message) => message.id),
    );
    // Old usage counters are cleared so the ring recomputes from the compacted context.
    expect(compacted.messages.some((message) => message.usage)).toBe(false);
    const after = contextUsageFor(compacted, contextLength);
    expect(after.used).toBeLessThan(before.used);
    expect(after.fraction).toBeLessThan(0.8);
    expect(compacted.messages[0].compaction?.tokensAfter).toBe(after.used);

    // History sent to the model starts with the summary anchor, followed by kept turns.
    const history = chatHistoryFor(compacted.messages);
    expect(history[0].role).toBe('user');
    expect(history[0].content).toContain('上下文摘要');
    expect(history[0].content).toContain(summary);
    expect(history).toHaveLength(1 + plan.keptMessages.length);
  });

  it('falls back to trimming the oldest slice when the summary call fails', () => {
    const conversation = conversationWith([
      turn('t1', 10, 30),
      turn('t2', 10, 30),
      turn('t3', 10, 30),
    ]);
    const plan = planCompaction(conversation.messages)!;
    const fallback = applyCompaction(conversation, plan, '', {
      now: 6000,
      fallback: true,
      error: '无法连接 AI 服务',
    });
    const summaryMessage = fallback.messages[0];
    expect(summaryMessage.compaction).toMatchObject({
      fallback: true,
      summary: '',
      compactedMessages: plan.oldMessages.length,
      error: '无法连接 AI 服务',
    });
    expect(summaryMessage.content).toBe('');
    expect(fallback.messages.slice(1).map((message) => message.id)).toEqual(
      plan.keptMessages.map((message) => message.id),
    );
    // Fallback marker is not sent to the model as a fake user message.
    expect(chatHistoryFor(fallback.messages)).toHaveLength(plan.keptMessages.length);
  });

  it('persists compaction cards through conversation storage and restores them', () => {
    const storage = memoryStorage();
    const conversation = conversationWith([
      turn('t1', 10, 30),
      turn('t2', 10, 30),
      turn('t3', 10, 30),
    ]);
    const plan = planCompaction(conversation.messages)!;
    const compacted = applyCompaction(conversation, plan, '摘要内容：讨论了九九乘法表图片。', { now: 7000 });
    saveConversations({ activeId: compacted.id, conversations: [compacted] }, storage);
    expect(storage.data.get(AI_CONVERSATIONS_KEY)).toContain('"compaction"');

    const restored = loadConversations(storage);
    const restoredMessages = restored.conversations[0].messages;
    expect(restoredMessages[0].compaction).toMatchObject({
      kind: 'compaction',
      summary: '摘要内容：讨论了九九乘法表图片。',
      compactedAt: 7000,
      compactedMessages: plan.oldMessages.length,
      keptMessages: plan.keptMessages.length,
    });
    expect(restoredMessages.slice(1).map((message) => message.id)).toEqual(
      plan.keptMessages.map((message) => message.id),
    );
    expect(chatHistoryFor(restoredMessages)[0].content).toContain('摘要内容：讨论了九九乘法表图片。');
  });

  it('keeps the compaction anchor when trimming long conversations', () => {
    const conversation = createConversation(1000);
    const anchor: AiMessage = {
      id: 'compact-anchor',
      role: 'user',
      content: '旧摘要',
      parts: [],
      compaction: {
        kind: 'compaction',
        summary: '旧摘要',
        compactedAt: 1000,
        compactedMessages: 2,
        keptMessages: 1,
        tokensBefore: 100,
        tokensAfter: 10,
      },
    };
    const filler: AiMessage[] = Array.from({ length: 78 }, (_, index) => ({
      id: `filler-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `消息 ${index}`,
      parts: index % 2 === 0 ? [] : [{ kind: 'text', text: `回复 ${index}` }],
      ...(index % 2 === 1 ? { status: 'done' as const } : {}),
    }));
    const started = withUserTurn(
      { ...conversation, messages: [anchor, ...filler] },
      '新问题',
      2000,
    ).conversation;
    expect(started.messages).toHaveLength(80);
    expect(started.messages[0].id).toBe('compact-anchor');
    expect(started.messages[started.messages.length - 1].role).toBe('assistant');
  });
});
