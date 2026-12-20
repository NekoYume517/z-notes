/**
 * Browser transport for the server-side AI assistant (Phase 2).
 *
 * The shared AI panel (`features/ai/aiApi.ts`) starts a turn with `ai_chat`
 * and receives streamed events on the in-page `ai:event` bus. This module
 * implements the browser half of that contract:
 *
 * * `startChat` returns immediately after opening a `POST /api/ai/chat`
 *   request and consumes the Server-Sent Events stream in the background,
 *   re-emitting each `data:` payload (the same JSON shape the desktop emits on
 *   `ai:event`) through the page event bus;
 * * `cancelChat` aborts the stream, emits the terminal `cancelled` event and
 *   asks the server to stop reading from the provider (`ai_cancel` RPC);
 * * an expired access token is refreshed once (single-flight) before the
 *   stream is opened, matching the RPC bridge.
 *
 * Provider keys never pass through the browser: the server reads the account's
 * synced preferences (`preferences.ai`) and only returns masked hints.
 */

import {
  isTransientAuthError,
  refreshSessionSingleFlight,
  type FetchLike,
  type Session,
} from './auth';
import type { CommandError } from './rpc';

export interface AiChatImage {
  data_url: string;
}

export interface AiChatMessage {
  role: string;
  content: string;
  /** Image attachments for multimodal turns (base64 data URLs). */
  images?: AiChatImage[];
}

export interface AiChatNoteContext {
  note_id?: number | null;
  title?: string;
  markdown?: string | null;
}

export interface AiChatRequest {
  request_id: string;
  session_id: string;
  messages: AiChatMessage[];
  note_context?: AiChatNoteContext | null;
}

export interface AiStreamEvent {
  request_id?: string;
  session_id?: string;
  kind: string;
  [key: string]: unknown;
}

export interface AiClientHost {
  fetchImpl: FetchLike;
  /** Server origin (http(s)://host:port). */
  origin: string;
  getSession(): Session | null;
  setSession(session: Session | null): void;
  emit: (name: string, payload: unknown) => Promise<void>;
  /** Best-effort server-side cancellation (`ai_cancel` RPC). */
  cancelRemote?: (requestId: string) => Promise<unknown>;
  onSessionLost?: () => void;
}

export interface AiClient {
  startChat(request: AiChatRequest): Promise<{ request_id: string }>;
  cancelChat(requestId: string): Promise<boolean>;
  close(): void;
}

interface ActiveTurn {
  requestId: string;
  sessionId: string;
  controller: AbortController | null;
  cancelled: boolean;
  terminal: boolean;
}

function errorOf(code: string, message: string): CommandError {
  return { code, message, detail: null };
}

function messageOf(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const record = error as { message?: unknown; detail?: unknown };
    if (typeof record.message === 'string' && record.message) {
      return typeof record.detail === 'string' && record.detail
        ? `${record.message}（${record.detail}）`
        : record.message;
    }
  }
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return fallback;
}

/** Build the browser AI streaming client over one injected host. */
export function createAiClient(host: AiClientHost): AiClient {
  const active = new Map<string, ActiveTurn>();

  async function deliver(entry: ActiveTurn, payload: AiStreamEvent): Promise<void> {
    if (entry.terminal || entry.cancelled) {
      if (payload.kind === 'done' || payload.kind === 'error' || payload.kind === 'cancelled') {
        entry.terminal = true;
      }
      return;
    }
    if (payload.kind === 'done' || payload.kind === 'error' || payload.kind === 'cancelled') {
      entry.terminal = true;
    }
    await host.emit('ai:event', {
      ...payload,
      request_id: entry.requestId,
      session_id: typeof payload.session_id === 'string' && payload.session_id
        ? payload.session_id
        : entry.sessionId,
    });
  }

  async function openStream(entry: ActiveTurn, request: AiChatRequest): Promise<Response> {
    let session = host.getSession();
    if (!session) throw errorOf('UNAUTHORIZED', '请先登录');
    const send = (token: string): Promise<Response> =>
      host.fetchImpl(`${host.origin}/api/ai/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(request),
        ...(entry.controller ? { signal: entry.controller.signal } : {}),
      });
    let response: Response;
    try {
      response = await send(session.access);
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === 'AbortError') throw error;
      throw errorOf(
        'network_error',
        `无法连接同步服务器：${messageOf(error, '网络错误')}`,
      );
    }
    if (response.status === 401) {
      try {
        session = await refreshSessionSingleFlight(session, host.fetchImpl);
        host.setSession(session);
      } catch (error) {
        if (isTransientAuthError(error)) {
          throw errorOf('network_error', '无法连接服务器，请检查网络');
        }
        host.setSession(null);
        host.onSessionLost?.();
        throw errorOf('UNAUTHORIZED', '登录已过期，请重新登录');
      }
      try {
        response = await send(session.access);
      } catch (error) {
        if ((error as { name?: unknown } | null)?.name === 'AbortError') throw error;
        throw errorOf(
          'network_error',
          `无法连接同步服务器：${messageOf(error, '网络错误')}`,
        );
      }
    }
    if (response.status === 401) {
      host.setSession(null);
      host.onSessionLost?.();
      throw errorOf('UNAUTHORIZED', '登录已过期，请重新登录');
    }
    return response;
  }

  async function runTurn(entry: ActiveTurn, request: AiChatRequest): Promise<void> {
    let pending: Promise<void> = Promise.resolve();
    const handleData = async (data: string): Promise<void> => {
      const trimmed = data.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      let payload: unknown;
      try {
        payload = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!payload || typeof payload !== 'object') return;
      const event = payload as AiStreamEvent;
      if (typeof event.kind !== 'string') return;
      await deliver(entry, event);
    };
    try {
      const response = await openStream(entry, request);
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
        const message =
          record && typeof record.message === 'string' && record.message
            ? record.message
            : `服务器返回 ${response.status}`;
        throw errorOf(
          record && typeof record.error === 'string' ? record.error : `http_${response.status}`,
          message,
        );
      }
      let buffer = '';
      let dataLines: string[] = [];
      const dispatchLine = (rawLine: string): void => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line === '') {
          if (dataLines.length > 0) {
            const data = dataLines.join('\n');
            dataLines = [];
            pending = pending.then(() => handleData(data));
          }
          return;
        }
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''));
        }
      };
      const body = response.body;
      if (body && typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
        const reader = (body as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            buffer += decoder.decode(value, { stream: true });
            let newline = buffer.indexOf('\n');
            while (newline >= 0) {
              dispatchLine(buffer.slice(0, newline));
              buffer = buffer.slice(newline + 1);
              newline = buffer.indexOf('\n');
            }
          }
        }
        buffer += decoder.decode();
        if (buffer) dispatchLine(buffer);
        dispatchLine('');
      } else {
        const text = await response.text();
        for (const line of text.split('\n')) dispatchLine(line);
        dispatchLine('');
      }
      await pending;
      if (!entry.terminal && !entry.cancelled) {
        await deliver(entry, {
          kind: 'error',
          message: 'AI 回复意外中断，请重试',
        });
      }
    } catch (error) {
      if (entry.cancelled) return;
      const name = (error as { name?: unknown } | null)?.name;
      if (name === 'AbortError') {
        await deliver(entry, { kind: 'cancelled' });
        return;
      }
      await deliver(entry, {
        kind: 'error',
        message: messageOf(error, 'AI 请求失败'),
      });
    } finally {
      if (active.get(entry.requestId) === entry) active.delete(entry.requestId);
    }
  }

  return {
    async startChat(request: AiChatRequest): Promise<{ request_id: string }> {
      if (!request || typeof request !== 'object') {
        throw errorOf('INVALID_QUERY', '缺少对话请求');
      }
      const requestId = typeof request.request_id === 'string' ? request.request_id.trim() : '';
      if (!requestId) throw errorOf('INVALID_QUERY', '缺少请求标识');
      if (!host.getSession()) throw errorOf('UNAUTHORIZED', '请先登录');
      const previous = active.get(requestId);
      if (previous) {
        previous.cancelled = true;
        try {
          previous.controller?.abort();
        } catch {
          /* ignore */
        }
      }
      const controller = typeof AbortController === 'undefined' ? null : new AbortController();
      const entry: ActiveTurn = {
        requestId,
        sessionId: typeof request.session_id === 'string' ? request.session_id : '',
        controller,
        cancelled: false,
        terminal: false,
      };
      active.set(requestId, entry);
      void runTurn(entry, request);
      return { request_id: requestId };
    },

    async cancelChat(requestId: string): Promise<boolean> {
      const id = typeof requestId === 'string' ? requestId.trim() : '';
      if (!id) return false;
      const entry = active.get(id);
      if (!entry) {
        try {
          await host.cancelRemote?.(id);
        } catch {
          /* the turn already finished */
        }
        return false;
      }
      if (entry.cancelled) return true;
      entry.cancelled = true;
      try {
        entry.controller?.abort();
      } catch {
        /* ignore */
      }
      if (!entry.terminal) {
        entry.terminal = true;
        await host.emit('ai:event', {
          request_id: entry.requestId,
          session_id: entry.sessionId,
          kind: 'cancelled',
        });
      }
      if (active.get(id) === entry) active.delete(id);
      try {
        await host.cancelRemote?.(id);
      } catch {
        /* best effort: the server also stops when the stream disconnects */
      }
      return true;
    },

    close(): void {
      for (const entry of active.values()) {
        entry.cancelled = true;
        try {
          entry.controller?.abort();
        } catch {
          /* ignore */
        }
      }
      active.clear();
    },
  };
}
