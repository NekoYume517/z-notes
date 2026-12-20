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
import {
  executeJavaScriptInSandbox,
  type JsFetchArgs,
  type JsFetchResponse,
  type JsHostApi,
  type JsNoteToolResponse,
  type JsSandboxResult,
} from './jsSandbox';
import type {
  AiChatRequestDto_Serialize,
  AiConfigUpdateDto_Serialize,
  AiModelsDto_Serialize,
  AiModelsRequestDto_Serialize,
  AiSummarizeRequestDto_Serialize,
  AiSummarizeResultDto,
  AiUsageSummaryDto,
  PreferencesDto_Serialize,
  PreferencesUpdateDto_Serialize,
} from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: { code: string; message: string; detail?: string | null } };

/** Streamed agent event (kind is the core `AgentEvent` tag). */
export interface AiEventPayload {
  request_id: string;
  session_id: string;
  kind: 'text_delta' | 'reasoning_delta' | 'tool_started' | 'tool_finished' | 'usage' | 'done' | 'cancelled' | 'error' | 'js_request';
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
  /** `js_request` payload (frontend sandbox execution request). */
  js_id?: string;
  code?: string;
  timeout_ms?: number;
  /** Every note id touched by a tool call (JS batches can touch several). */
  note_ids?: number[];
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
  /** One-shot non-tool summary used by automatic context compaction. */
  summarize(request: AiSummarizeRequestDto_Serialize): Promise<AiSummarizeResultDto>;
  /** Best-effort cancellation of a running chat or summary request. */
  cancel(requestId: string): Promise<void>;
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
export type JsSandboxRunner = (
  code: string,
  host: JsHostApi,
  options?: { timeoutMs?: number },
) => Promise<JsSandboxResult>;

export function createAiApi(
  bindings = commands,
  listenFn: typeof listen = listen,
  jsRunner: JsSandboxRunner = executeJavaScriptInSandbox,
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
      const runJsRequest = async (payload: AiEventPayload): Promise<void> => {
        const jsId = payload.js_id;
        if (!jsId) return;
        const host: JsHostApi = {
          async fetch(input: JsFetchArgs): Promise<JsFetchResponse> {
            const envelope = await bindings.aiFetch(
              input.url,
              input.method ?? null,
              input.headers ?? null,
              input.body ?? null,
              payload.timeout_ms ?? null,
            );
            const data = unwrap(envelope);
            return {
              status: Number(data.status) || 0,
              ok: data.ok === true,
              headers: data.headers ?? {},
              body: data.body ?? '',
              truncated: data.truncated === true,
            };
          },
          async noteTool(name: string, args: Record<string, unknown>): Promise<JsNoteToolResponse> {
            const envelope = await bindings.aiNoteTool(name, JSON.stringify(args ?? {}));
            const data = unwrap(envelope);
            return {
              ok: data.ok === true,
              content: data.content ?? '',
              summary: data.summary ?? '',
              mutated: data.mutated === true,
              note_id: data.note_id ?? null,
              created_note_id: data.created_note_id ?? null,
              note_ids: data.note_ids ?? [],
            };
          },
        };
        let result: JsSandboxResult;
        try {
          result = await jsRunner(payload.code ?? '', host, {
            timeoutMs: payload.timeout_ms ?? 10_000,
          });
        } catch (error) {
          result = {
            ok: false,
            stdout: '',
            value: '',
            error: describeAiError(error),
            mutated: false,
            note_ids: [],
          };
        }
        try {
          if (typeof bindings.aiJsResult === 'function') {
            await bindings.aiJsResult(jsId, {
              ok: result.ok,
              value: result.value ?? '',
              stdout: result.stdout ?? '',
              error: result.error ?? null,
              note_ids: (result.note_ids ?? []).filter((id) => Number.isFinite(id)),
              mutated: result.mutated === true,
            });
          }
        } catch {
          /* the Rust runner will time out and report the failure */
        }
      };
      try {
        unlisten = await listenFn<AiEventPayload>('ai:event', (event) => {
          const payload = event?.payload;
          if (!payload || payload.request_id !== request.request_id) return;
          if (payload.kind === 'js_request') {
            void runJsRequest(payload);
            return;
          }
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
    async summarize(request) {
      return unwrap(await bindings.aiSummarize(request));
    },
    async cancel(requestId) {
      try {
        await bindings.aiCancel(requestId);
      } catch {
        /* best effort: the turn may already have finished */
      }
    },
    async usageSummary(days) {
      return unwrap(await bindings.aiUsageSummary(days));
    },
  };
}

/** Real desktop/browser bridge API. */
export const aiApi: AiApi = createAiApi();
