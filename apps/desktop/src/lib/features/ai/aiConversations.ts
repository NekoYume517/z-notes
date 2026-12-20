/**
 * Local persistence for AI assistant conversations (one browser profile /
 * desktop install). Guarded like the other localStorage stores: corrupt data
 * falls back to a fresh conversation and storage failures never break the UI.
 */

import {
  conversationTitle,
  createConversation,
  MAX_MESSAGES_PER_CONVERSATION,
  type AiCompactionMeta,
  type AiConversation,
  type AiMessage,
  type AiPart,
} from './aiChatModel';
import { AI_MAX_IMAGES, normalizeStoredImage } from './aiImages';

export const AI_CONVERSATIONS_KEY = 'znotes.ai.conversations.v1';
export const MAX_CONVERSATIONS = 20;
export { MAX_MESSAGES_PER_CONVERSATION };
/** Soft cap for the serialized conversation payload (localStorage safety). */
export const MAX_STORED_CHARS = 2_000_000;

export interface AiConversationState {
  activeId: string;
  conversations: AiConversation[];
}

export interface ConversationStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): ConversationStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isPart(value: unknown): value is AiPart {
  if (!value || typeof value !== 'object') return false;
  const part = value as Record<string, unknown>;
  if (part.kind === 'text') return typeof part.text === 'string';
  if (part.kind === 'tool') {
    return typeof part.callId === 'string' && typeof part.name === 'string';
  }
  return false;
}

function normalizeMessage(raw: unknown): AiMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (record.role !== 'user' && record.role !== 'assistant') return null;
  const id = typeof record.id === 'string' && record.id ? record.id : `msg-restored-${Math.random().toString(36).slice(2, 8)}`;
  const parts = Array.isArray(record.parts) ? record.parts.filter(isPart) : [];
  if (record.role === 'assistant') {
    // A conversation saved mid-stream cannot resume: mark it done/cancelled.
    const rawStatus = record.status;
    const status =
      rawStatus === 'done' || rawStatus === 'error' || rawStatus === 'cancelled'
        ? rawStatus
        : 'done';
    return {
      id,
      role: 'assistant',
      parts: parts.map((part) =>
        part.kind === 'tool' && part.status === 'running'
          ? { ...part, status: 'done' as const, summary: part.summary || '已中断' }
          : part,
      ),
      reasoning: typeof record.reasoning === 'string' ? record.reasoning : undefined,
      status,
      error: typeof record.error === 'string' ? record.error : undefined,
      usage:
        record.usage && typeof record.usage === 'object'
          ? {
              promptTokens: Number((record.usage as Record<string, unknown>).promptTokens) || 0,
              completionTokens: Number((record.usage as Record<string, unknown>).completionTokens) || 0,
              totalTokens: Number((record.usage as Record<string, unknown>).totalTokens) || 0,
              model: typeof (record.usage as Record<string, unknown>).model === 'string'
                ? String((record.usage as Record<string, unknown>).model)
                : undefined,
            }
          : undefined,
    };
  }
  const compaction = normalizeCompaction(record.compaction);
  if (compaction) {
    return {
      id,
      role: 'user',
      content: typeof record.content === 'string' ? record.content : '',
      compaction,
      parts: [],
    };
  }
  const images = Array.isArray(record.images)
    ? record.images
        .map(normalizeStoredImage)
        .filter((image): image is NonNullable<typeof image> => image !== null)
        .slice(0, AI_MAX_IMAGES)
    : [];
  return {
    id,
    role: 'user',
    content: typeof record.content === 'string' ? record.content : '',
    ...(images.length > 0 ? { images } : {}),
    parts: [],
  };
}

function normalizeCompaction(raw: unknown): AiCompactionMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (record.kind !== 'compaction') return null;
  const number = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return {
    kind: 'compaction',
    summary: typeof record.summary === 'string' ? record.summary : '',
    compactedAt: number(record.compactedAt) || Date.now(),
    compactedMessages: number(record.compactedMessages),
    keptMessages: number(record.keptMessages),
    tokensBefore: number(record.tokensBefore),
    tokensAfter: number(record.tokensAfter),
    ...(record.fallback === true ? { fallback: true } : {}),
    ...(typeof record.error === 'string' && record.error ? { error: record.error } : {}),
  };
}

function normalizeConversation(raw: unknown): AiConversation | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== 'string' || !record.id) return null;
  const messages = Array.isArray(record.messages)
    ? record.messages.map(normalizeMessage).filter((message): message is AiMessage => message !== null)
    : [];
  const trimmed = messages.slice(-MAX_MESSAGES_PER_CONVERSATION);
  const createdAt = typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) ? record.createdAt : Date.now();
  const updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : createdAt;
  return {
    id: record.id,
    title: typeof record.title === 'string' && record.title.trim() ? record.title : conversationTitle(trimmed),
    createdAt,
    updatedAt,
    messages: trimmed,
  };
}

/** Load saved conversations; always returns at least one active conversation. */
export function loadConversations(storage: ConversationStorage | null = defaultStorage()): AiConversationState {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(AI_CONVERSATIONS_KEY) ?? null;
  } catch {
    raw = null;
  }
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>;
        const list = Array.isArray(record.conversations)
          ? record.conversations
              .map(normalizeConversation)
              .filter((item): item is AiConversation => item !== null)
              .slice(0, MAX_CONVERSATIONS)
          : [];
        if (list.length > 0) {
          const activeId =
            typeof record.activeId === 'string' && list.some((item) => item.id === record.activeId)
              ? record.activeId
              : list[0].id;
          return { activeId, conversations: list };
        }
      }
    } catch {
      /* corrupt payload: start fresh */
    }
  }
  const fresh = createConversation();
  return { activeId: fresh.id, conversations: [fresh] };
}

/** Persist conversations (best effort; silently ignores quota/private mode). */
export function saveConversations(
  state: AiConversationState,
  storage: ConversationStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    const conversations = [...state.conversations]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_CONVERSATIONS)
      .map((conversation) => ({
        ...conversation,
        messages: conversation.messages
          .slice(-MAX_MESSAGES_PER_CONVERSATION)
          .map((message) =>
            message.images && message.images.length > 0
              ? { ...message, images: message.images.map((image) => ({ ...image })) }
              : { ...message },
          ),
      }));
    const serialize = () => JSON.stringify({ activeId: state.activeId, conversations });
    let json = serialize();
    // Keep the stored payload bounded: first drop the oldest attached images
    // (conversation text stays intact), then the oldest non-active
    // conversations, then the oldest messages, so a long session can never
    // freeze the main thread on a huge JSON.stringify / quota error.
    const stripOldestImage = (): boolean => {
      for (let ci = conversations.length - 1; ci >= 0; ci -= 1) {
        const messages = conversations[ci].messages;
        for (const message of messages) {
          if (!message.images || message.images.length === 0) continue;
          if (message.images.length > 1) message.images = message.images.slice(1);
          else delete message.images;
          json = serialize();
          return true;
        }
      }
      return false;
    };
    while (json.length > MAX_STORED_CHARS && stripOldestImage()) {
      /* keep stripping images until the payload fits or none remain */
    }
    while (json.length > MAX_STORED_CHARS && conversations.length > 1) {
      let dropIndex = -1;
      for (let i = conversations.length - 1; i >= 0; i -= 1) {
        if (conversations[i].id !== state.activeId) {
          dropIndex = i;
          break;
        }
      }
      if (dropIndex < 0) break;
      conversations.splice(dropIndex, 1);
      json = serialize();
    }
    while (json.length > MAX_STORED_CHARS) {
      let trimmedAny = false;
      for (const conversation of conversations) {
        if (conversation.messages.length > 2) {
          const keep = Math.max(2, Math.floor(conversation.messages.length / 2));
          conversation.messages = conversation.messages.slice(-keep);
          trimmedAny = true;
          json = serialize();
          if (json.length <= MAX_STORED_CHARS) break;
        }
      }
      if (!trimmedAny) break;
    }
    storage.setItem(AI_CONVERSATIONS_KEY, json);
  } catch {
    /* storage unavailable or full: the in-memory conversation still works */
  }
}

/** Add a fresh conversation and make it active (old ones stay in the list). */
export function addConversation(
  state: AiConversationState,
  now: number = Date.now(),
): AiConversationState {
  const fresh = createConversation(now);
  return {
    activeId: fresh.id,
    conversations: [fresh, ...state.conversations].slice(0, MAX_CONVERSATIONS),
  };
}

/** Remove a conversation; the active one is replaced when it was removed. */
export function removeConversation(state: AiConversationState, id: string): AiConversationState {
  const conversations = state.conversations.filter((conversation) => conversation.id !== id);
  if (conversations.length === 0) {
    const fresh = createConversation();
    return { activeId: fresh.id, conversations: [fresh] };
  }
  const activeId = state.activeId === id ? conversations[0].id : state.activeId;
  return { activeId, conversations };
}

/** Replace one conversation (matched by id) keeping the active selection. */
export function replaceConversation(
  state: AiConversationState,
  conversation: AiConversation,
): AiConversationState {
  return {
    ...state,
    conversations: state.conversations.map((item) => (item.id === conversation.id ? conversation : item)),
  };
}
