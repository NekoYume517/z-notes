/**
 * Pure conversation model for the AI assistant panel: messages, streamed text
 * and tool-call cards. Kept free of React/DOM so every transition is unit
 * tested directly.
 */

import type { AiEventPayload } from './aiApi';
import type { AiImage } from './aiImages';

export type AiToolStatus = 'running' | 'done' | 'error';

export interface AiToolPart {
  kind: 'tool';
  callId: string;
  name: string;
  label: string;
  arguments: unknown;
  status: AiToolStatus;
  summary: string;
  mutated: boolean;
  noteId: number | null;
  createdNoteId: number | null;
}

export interface AiTextPart {
  kind: 'text';
  text: string;
}

export type AiPart = AiTextPart | AiToolPart;

export interface AiTurnUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  model?: string;
}

export type AiMessageStatus = 'streaming' | 'done' | 'error' | 'cancelled';

/** Metadata attached to the synthetic "上下文摘要" message created by auto-compaction. */
export interface AiCompactionMeta {
  kind: 'compaction';
  /** Generated summary text (empty when the summary call failed and only trimmed). */
  summary: string;
  compactedAt: number;
  /** Number of old messages replaced by this summary message. */
  compactedMessages: number;
  /** Number of recent messages kept after the summary. */
  keptMessages: number;
  tokensBefore: number;
  tokensAfter: number;
  /** True when the summary request failed and the oldest messages were only trimmed. */
  fallback?: boolean;
  error?: string;
}

export interface AiMessage {
  id: string;
  role: 'user' | 'assistant';
  /** User message text (assistant text lives in `parts`). */
  content?: string;
  /** Images attached to a user message (data URLs). */
  images?: AiImage[];
  parts: AiPart[];
  reasoning?: string;
  status?: AiMessageStatus;
  error?: string;
  usage?: AiTurnUsage;
  /** Set on the synthetic context-summary message produced by auto-compaction. */
  compaction?: AiCompactionMeta;
}

export interface AiConversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: AiMessage[];
}

/** Messages kept per conversation in memory and on disk. */
export const MAX_MESSAGES_PER_CONVERSATION = 80;

let idCounter = 0;

/** Unique-enough id for messages/conversations (no crypto dependency). */
export function newAiId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function createConversation(now: number = Date.now()): AiConversation {
  return {
    id: newAiId('conv'),
    title: '新对话',
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

/** Derive a short conversation title from its first user message. */
export function conversationTitle(messages: readonly AiMessage[]): string {
  const first = messages.find(
    (message) =>
      message.role === 'user' &&
      !message.compaction &&
      ((message.content ?? '').trim() || (message.images?.length ?? 0) > 0),
  );
  if (!first) return '新对话';
  const text = (first.content ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '图片';
  const chars = Array.from(text);
  return chars.length > 22 ? `${chars.slice(0, 22).join('')}…` : text;
}

/** Append a user message plus an empty streaming assistant placeholder. */
export function withUserTurn(
  conversation: AiConversation,
  content: string,
  now: number = Date.now(),
  images: AiImage[] = [],
): { conversation: AiConversation; assistantId: string } {
  const userMessage: AiMessage = {
    id: newAiId('msg'),
    role: 'user',
    content,
    ...(images.length > 0 ? { images } : {}),
    parts: [],
  };
  const assistantId = newAiId('msg');
  const assistantMessage: AiMessage = {
    id: assistantId,
    role: 'assistant',
    parts: [],
    status: 'streaming',
  };
  const all = [...conversation.messages, userMessage, assistantMessage];
  let trimmed = all;
  if (all.length > MAX_MESSAGES_PER_CONVERSATION) {
    // Keep the leading compaction summary anchor when trimming old turns.
    const anchor = all[0]?.compaction ? all[0] : null;
    trimmed = anchor
      ? [anchor, ...all.slice(-(MAX_MESSAGES_PER_CONVERSATION - 1))]
      : all.slice(-MAX_MESSAGES_PER_CONVERSATION);
  }
  return {
    assistantId,
    conversation: {
      ...conversation,
      messages: trimmed,
      // Keep the established title once old messages start being dropped.
      title: trimmed.length === all.length ? conversationTitle(trimmed) : conversation.title || conversationTitle(trimmed),
      updatedAt: now,
    },
  };
}

/** Text of an assistant message (concatenated text parts). */
export function assistantText(message: AiMessage): string {
  return message.parts
    .filter((part): part is AiTextPart => part.kind === 'text')
    .map((part) => part.text)
    .join('');
}

/** Request image part (snake_case matches the Rust DTOs / server API). */
export interface AiRequestImage {
  data_url: string;
}

export interface AiRequestMessage {
  role: 'user' | 'assistant';
  content: string;
  images?: AiRequestImage[];
}

/** Maximum number of historical images forwarded with one request. */
export const MAX_HISTORY_IMAGES = 8;

/**
 * Conversation history sent to the model. User messages keep their attached
 * images (bounded to the most recent {@link MAX_HISTORY_IMAGES} images) so
 * vision models can refer back to earlier screenshots; text-only turns keep
 * the exact `{ role, content }` shape.
 */
export function chatHistoryFor(
  messages: readonly AiMessage[],
  maxImages: number = MAX_HISTORY_IMAGES,
): AiRequestMessage[] {
  const history: AiRequestMessage[] = [];
  for (const message of messages) {
    if (message.compaction) {
      const summary = (message.compaction.summary ?? '').trim();
      if (summary) {
        history.push({
          role: 'user',
          content: `以下为此前对话的上下文摘要（已自动压缩，请据此继续后续交流）：\n${summary}`,
        });
      }
      continue;
    }
    if (message.role === 'user') {
      const content = (message.content ?? '').trim();
      const images: AiRequestImage[] = (message.images ?? [])
        .filter((image) => typeof image.dataUrl === 'string' && image.dataUrl.startsWith('data:image/'))
        .map((image) => ({ data_url: image.dataUrl }));
      if (content || images.length > 0) {
        history.push(images.length > 0 ? { role: 'user', content, images } : { role: 'user', content });
      }
    } else {
      if (message.status === 'streaming') continue;
      const content = assistantText(message).trim();
      if (content) history.push({ role: 'assistant', content });
    }
  }
  // Keep the tail bounded so long conversations never blow the context window.
  const tail = history.slice(-24);
  // Bound forwarded images (newest first) so requests stay within body limits.
  let imageBudget = Math.max(0, maxImages);
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const message = tail[index];
    if (!message.images || message.images.length === 0) continue;
    if (imageBudget <= 0) {
      if (!message.content) {
        tail.splice(index, 1);
        continue;
      }
      delete message.images;
      continue;
    }
    if (message.images.length > imageBudget) {
      message.images = message.images.slice(-imageBudget);
    }
    imageBudget -= message.images.length;
  }
  return tail;
}

function updateAssistant(
  conversation: AiConversation,
  assistantId: string,
  update: (message: AiMessage) => AiMessage,
  now: number,
): AiConversation {
  const index = conversation.messages.findIndex((message) => message.id === assistantId);
  if (index < 0) return conversation;
  const current = conversation.messages[index];
  const next = update(current);
  if (next === current) return conversation;
  // Copy only the message array slot that changed (hot path during streaming).
  const messages = conversation.messages.slice();
  messages[index] = next;
  return { ...conversation, messages, updatedAt: now };
}

/**
 * Apply one streamed agent event to the assistant message. Returns the new
 * conversation plus the note ids touched by mutating tool calls (so the shell
 * can refresh the explorer / open editor).
 */
export function applyAiEvent(
  conversation: AiConversation,
  assistantId: string,
  event: AiEventPayload,
  now: number = Date.now(),
): { conversation: AiConversation; mutatedNoteIds: number[] } {
  const mutatedNoteIds: number[] = [];
  const next = updateAssistant(
    conversation,
    assistantId,
    (message) => {
      switch (event.kind) {
        case 'text_delta': {
          const text = event.text ?? '';
          if (!text) return message;
          const parts = [...message.parts];
          const last = parts[parts.length - 1];
          if (last && last.kind === 'text') {
            parts[parts.length - 1] = { kind: 'text', text: last.text + text };
          } else {
            parts.push({ kind: 'text', text });
          }
          return { ...message, parts };
        }
        case 'reasoning_delta': {
          const text = event.text ?? '';
          if (!text) return message;
          return { ...message, reasoning: (message.reasoning ?? '') + text };
        }
        case 'tool_started': {
          const tool: AiToolPart = {
            kind: 'tool',
            callId: event.call_id ?? newAiId('call'),
            name: event.name ?? '',
            label: event.label || event.name || '调用工具',
            arguments: event.arguments ?? null,
            status: 'running',
            summary: '',
            mutated: false,
            noteId: null,
            createdNoteId: null,
          };
          return { ...message, parts: [...message.parts, tool] };
        }
        case 'tool_finished': {
          const callId = event.call_id ?? '';
          const parts = [...message.parts];
          let index = -1;
          for (let i = parts.length - 1; i >= 0; i -= 1) {
            const part = parts[i];
            if (part.kind === 'tool' && part.callId === callId) {
              index = i;
              break;
            }
          }
          const noteId = typeof event.note_id === 'number' ? event.note_id : null;
          const createdNoteId = typeof event.created_note_id === 'number' ? event.created_note_id : null;
          const status: AiToolStatus = event.ok === false ? 'error' : 'done';
          if (index >= 0) {
            const existing = parts[index] as AiToolPart;
            parts[index] = {
              ...existing,
              status,
              summary: event.summary ?? existing.summary,
              mutated: event.mutated === true,
              noteId: noteId ?? existing.noteId,
              createdNoteId: createdNoteId ?? existing.createdNoteId,
            };
          } else {
            parts.push({
              kind: 'tool',
              callId: callId || newAiId('call'),
              name: event.name ?? '',
              label: event.label || event.name || '调用工具',
              arguments: null,
              status,
              summary: event.summary ?? '',
              mutated: event.mutated === true,
              noteId,
              createdNoteId,
            });
          }
          if (event.mutated) {
            const touched: number[] = [];
            if (Array.isArray(event.note_ids)) {
              for (const id of event.note_ids) {
                if (typeof id === 'number' && Number.isFinite(id)) touched.push(id);
              }
            }
            if (touched.length === 0) {
              const fallback = createdNoteId ?? noteId;
              if (typeof fallback === 'number') touched.push(fallback);
            }
            for (const id of touched) {
              if (!mutatedNoteIds.includes(id)) mutatedNoteIds.push(id);
            }
          }
          return { ...message, parts };
        }
        case 'usage': {
          const usage: AiTurnUsage = {
            promptTokens: Number(event.prompt_tokens) || 0,
            completionTokens: Number(event.completion_tokens) || 0,
            totalTokens: Number(event.total_tokens) || 0,
            model: event.model,
          };
          return { ...message, usage };
        }
        case 'done': {
          const content = event.content ?? '';
          const parts = [...message.parts];
          const streamed = assistantText(message);
          if (content && !streamed.trim()) {
            const last = parts[parts.length - 1];
            if (last && last.kind === 'text') {
              parts[parts.length - 1] = { kind: 'text', text: content };
            } else {
              parts.push({ kind: 'text', text: content });
            }
          }
          return { ...message, parts, status: 'done', error: undefined };
        }
        case 'cancelled':
          return { ...message, status: 'cancelled' };
        case 'error':
          return { ...message, status: 'error', error: event.message || 'AI 请求失败' };
        default:
          return message;
      }
    },
    now,
  );
  return { conversation: next, mutatedNoteIds };
}

/** One-line usage summary shown under an assistant message. */
export function formatTurnUsage(usage: AiTurnUsage | undefined): string {
  if (!usage) return '';
  const parts = [`输入 ${usage.promptTokens}`, `输出 ${usage.completionTokens}`, `共 ${usage.totalTokens} tokens`];
  return usage.model ? `${usage.model} · ${parts.join(' · ')}` : parts.join(' · ');
}

/** Remove empty streaming placeholders (e.g. an error before any output). */
export function pruneEmptyAssistant(conversation: AiConversation): AiConversation {
  const messages = conversation.messages.filter((message) => {
    if (message.role !== 'assistant') return true;
    if (message.status === 'error' && !message.error && message.parts.length === 0) return false;
    return true;
  });
  return messages.length === conversation.messages.length ? conversation : { ...conversation, messages };
}
