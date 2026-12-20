import { describe, expect, it } from 'vitest';
import {
  chatHistoryFor,
  conversationTitle,
  createConversation,
  MAX_HISTORY_IMAGES,
  withUserTurn,
} from './aiChatModel';
import {
  AI_CONVERSATIONS_KEY,
  loadConversations,
  saveConversations,
  type ConversationStorage,
} from './aiConversations';
import type { AiImage } from './aiImages';

const PNG_URL = 'data:image/png;base64,iVBORw0KGgo=';
const IMAGE: AiImage = { dataUrl: PNG_URL, mime: 'image/png', name: 'shot.png' };

function memoryStorage(): ConversationStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe('ai chat model images', () => {
  it('stores images on user turns and derives a 图片 title for image-only turns', () => {
    const start = createConversation(1000);
    const { conversation } = withUserTurn(start, '', 2000, [IMAGE]);
    expect(conversation.messages[0].images).toEqual([IMAGE]);
    expect(conversation.title).toBe('图片');
    expect(conversationTitle(conversation.messages)).toBe('图片');
    expect(conversation.messages[0].content).toBe('');
  });

  it('includes images in history for user messages and keeps text-only messages unchanged', () => {
    let conversation = createConversation();
    const first = withUserTurn(conversation, '第一问', 1000);
    conversation = first.conversation;
    const second = withUserTurn(conversation, '看图', 2000, [IMAGE]);
    conversation = second.conversation;
    conversation = {
      ...conversation,
      messages: conversation.messages.map((message) =>
        message.role === 'assistant' ? { ...message, status: 'done' as const } : message,
      ),
    };
    const history = chatHistoryFor(conversation.messages);
    expect(history[0]).toEqual({ role: 'user', content: '第一问' });
    expect(history.find((message) => message.content === '看图')).toEqual({
      role: 'user',
      content: '看图',
      images: [{ data_url: PNG_URL }],
    });
  });

  it('bounds forwarded history images and drops image-only turns without budget', () => {
    let conversation = createConversation();
    const image = (n: number): AiImage => ({ dataUrl: `${PNG_URL}#${n}`, mime: 'image/png' });
    for (let i = 0; i < 3; i += 1) {
      conversation = withUserTurn(conversation, '', 1000 + i, [image(i)]).conversation;
      const last = conversation.messages[conversation.messages.length - 1];
      if (last.role === 'assistant') last.status = 'done';
    }
    const history = chatHistoryFor(conversation.messages, 2);
    const images = history.flatMap((message) => message.images ?? []);
    expect(images).toHaveLength(2);
    expect(images.map((item) => item.data_url)).toEqual([`${PNG_URL}#1`, `${PNG_URL}#2`]);
    // Image-only turn whose images exceed the budget is dropped entirely.
    expect(history).toHaveLength(2);
    expect(chatHistoryFor(conversation.messages)).toHaveLength(3);
    expect(MAX_HISTORY_IMAGES).toBe(8);
  });

  it('round-trips images through conversation persistence and drops invalid ones', () => {
    const storage = memoryStorage();
    const conversation = withUserTurn(createConversation(1000), '看图', 2000, [IMAGE]).conversation;
    saveConversations({ activeId: conversation.id, conversations: [conversation] }, storage);
    const loaded = loadConversations(storage);
    expect(loaded.conversations[0].messages[0].images).toEqual([IMAGE]);

    const raw = JSON.parse(storage.data.get(AI_CONVERSATIONS_KEY)!);
    raw.conversations[0].messages[0].images = [
      { dataUrl: 'https://example.com/x.png' },
      { dataUrl: PNG_URL, mime: 'image/png', name: 'ok.png' },
    ];
    storage.data.set(AI_CONVERSATIONS_KEY, JSON.stringify(raw));
    const restored = loadConversations(storage);
    expect(restored.conversations[0].messages[0].images).toEqual([
      { dataUrl: PNG_URL, mime: 'image/png', name: 'ok.png', width: undefined, height: undefined, size: undefined },
    ]);
  });

  it('drops the oldest stored images before dropping messages when storage is over the cap', () => {
    const storage = memoryStorage();
    const big = 'A'.repeat(1_200_000);
    const bigImage: AiImage = { dataUrl: `data:image/png;base64,${big}`, mime: 'image/png' };
    const first = withUserTurn(createConversation(1000), '第一张图', 2000, [bigImage]).conversation;
    const second = withUserTurn(createConversation(3000), '第二张图', 4000, [bigImage]).conversation;
    saveConversations(
      { activeId: second.id, conversations: [second, first] },
      storage,
    );
    const stored = JSON.parse(storage.data.get(AI_CONVERSATIONS_KEY)!);
    const images = stored.conversations.flatMap((conversation: { messages: Array<{ images?: unknown[] }> }) =>
      conversation.messages.flatMap((message) => message.images ?? []),
    );
    expect(images.length).toBeLessThan(2);
    // Conversation text stays intact even after images were stripped.
    const texts = stored.conversations.flatMap((conversation: { messages: Array<{ content?: string }> }) =>
      conversation.messages.map((message) => message.content),
    );
    expect(texts).toContain('第一张图');
    expect(texts).toContain('第二张图');
  });
});
