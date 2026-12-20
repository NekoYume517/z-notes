/**
 * Shared AI assistant API surface.
 *
 * Desktop uses the generated Tauri bindings plus the `ai:event` event stream
 * for streaming chat. The browser bridge implements the same command names;
 * Phase 1 answers them with a friendly "not available in the browser yet"
 * error so the shared UI degrades cleanly (Phase 2 will forward chat to the
 * local desktop through the server).
 */

import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { commands } from '../../ipc/bindings';
import type {
  AiChatRequestDto_Serialize,
  AiConfigUpdateDto_Serialize,
  AiModelsDto_Serialize,
  AiModelsRequestDto_Serialize,
  AiUsageSummaryDto,
  PreferencesDto_Serialize,
  PreferencesUpdateDto_Serialize,
} from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: { code: string; message: string; detail?: string | null } };

/** Streamed agent event (kind is the core `AgentEvent` tag). */
export interface AiEventPayload {
  request_id: string;
  session_id: string;
  kind: 'text_delta' | 'reasoning_delta' | 'tool_started' | 'tool_finished' | 'usage' | 'done' | 'cancelled' | 'error';
  text?: string;
  call_id?: string;
  name?: string;
  label?: string;
  arguments?: unknown;
  ok?: boolean;
  summary?: string;
  mutated?: boolean;
  note_id?: number | null;
  created_note_id?: number | null;
  step?: number;
  model?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  content?: string;
  message?: string;
}

/** The AI command surface the settings page, usage page and panel share. */
export interface AiApi {
  getPreferences(): Promise<PreferencesDto_Serialize>;
  updatePreferences(input: PreferencesUpdateDto_Serialize): Promise<PreferencesDto_Serialize>;
  updateAiConfig(input: AiConfigUpdateDto_Serialize): Promise<PreferencesDto_Serialize>;
  listModels(input: AiModelsRequestDto_Serialize): Promise<AiModelsDto_Serialize>;
  /**
   * Start one chat turn. Events for `request.request_id` are delivered to
   * `onEvent`; the returned handle cancels the turn.
   */
  chat(
    request: AiChatRequestDto_Serialize,
    onEvent: (event: AiEventPayload) => void,
  ): Promise<{ cancel: () => Promise<void> }>;
  usageSummary(days: number): Promise<AiUsageSummaryDto>;
}

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    const detail = envelope.error.detail ? `（${envelope.error.detail}）` : '';
    throw new Error(`${envelope.error.message}${detail}`);
  }
  return envelope.data;
}

/** Human-readable message for anything thrown by an AI command. */
export function describeAiError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    const value = error as { message: string; detail?: unknown };
    return value.detail ? `${value.message}（${String(value.detail)}）` : value.message;
  }
  return String(error);
}

/** Message the browser build shows until Phase 2 forwards chat to desktop. */
export const AI_BROWSER_UNAVAILABLE =
  'AI 助手暂不支持在浏览器端使用。请使用桌面端 Z-Notes（后续版本将支持通过同步服务器连接桌面端）。';

/** Build an injectable API over explicit bindings and an event listener. */
export function createAiApi(
  bindings = commands,
  listenFn: typeof listen = listen,
): AiApi {
  return {
    async getPreferences() {
      return unwrap(await bindings.preferencesGet());
    },
    async updatePreferences(input) {
      return unwrap(await bindings.preferencesUpdate(input));
    },
    async updateAiConfig(input) {
      return unwrap(await bindings.aiConfigUpdate(input));
    },
    async listModels(input) {
      return unwrap(await bindings.aiListModels(input));
    },
    async chat(request, onEvent) {
      let unlisten: UnlistenFn | null = null;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        const stop = unlisten;
        unlisten = null;
        try {
          stop?.();
        } catch {
          /* listener already gone */
        }
      };
      try {
        unlisten = await listenFn<AiEventPayload>('ai:event', (event) => {
          const payload = event?.payload;
          if (!payload || payload.request_id !== request.request_id) return;
          onEvent(payload);
          if (payload.kind === 'done' || payload.kind === 'error' || payload.kind === 'cancelled') {
            finish();
          }
        });
      } catch {
        /* No Tauri event bridge: the invoke below reports the real error. */
      }
      try {
        const envelope = await bindings.aiChat(request);
        if (envelope.status === 'error') {
          const detail = envelope.error.detail ? `（${envelope.error.detail}）` : '';
          throw new Error(`${envelope.error.message}${detail}`);
        }
      } catch (error) {
        finish();
        onEvent({
          kind: 'error',
          request_id: request.request_id,
          session_id: request.session_id,
          message: describeAiError(error),
        });
      }
      return {
        cancel: async () => {
          try {
            await bindings.aiCancel(request.request_id);
          } catch {
            /* best effort: the turn may already have finished */
          }
        },
      };
    },
    async usageSummary(days) {
      return unwrap(await bindings.aiUsageSummary(days));
    },
  };
}

/** Real desktop/browser bridge API. */
export const aiApi: AiApi = createAiApi();
