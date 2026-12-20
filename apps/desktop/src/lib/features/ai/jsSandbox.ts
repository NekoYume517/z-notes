/**
 * Browser/desktop JavaScript sandbox host.
 *
 * The model-authored code runs in a dedicated classic Web Worker
 * (`/ai-sandbox-worker.js`): no DOM, no `window`, no `document`, no
 * `localStorage` and no Tauri/Node globals. The worker only reaches the host
 * through `postMessage` proxy calls for `fetch` (desktop: Rust HTTPS proxy;
 * browser: direct fetch) and `notes.*` (Rust note tools on desktop / RPC on
 * the browser). The host enforces a wall-clock timeout (terminating the
 * worker, which also stops infinite loops), caps output/return sizes and
 * collects the ids of any notes mutated by the script.
 */

export interface JsFetchArgs {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | null;
}

export interface JsFetchResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: string;
  truncated?: boolean;
}

export interface JsNoteToolResponse {
  ok: boolean;
  content: string;
  summary?: string;
  mutated: boolean;
  note_id?: number | null;
  created_note_id?: number | null;
  note_ids?: number[];
}

/** Host capabilities exposed to sandboxed code. */
export interface JsHostApi {
  fetch(input: JsFetchArgs): Promise<JsFetchResponse>;
  noteTool(name: string, args: Record<string, unknown>): Promise<JsNoteToolResponse>;
}

export interface JsSandboxResult {
  ok: boolean;
  stdout: string;
  value: string;
  error?: string;
  /** True when a notes tool created/modified at least one note. */
  mutated: boolean;
  /** Local note ids touched by `notes.*` calls, in first-seen order. */
  note_ids: number[];
  timed_out?: boolean;
}

export interface SandboxWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

export interface ExecuteJsOptions {
  timeoutMs?: number;
  workerFactory?: () => SandboxWorkerLike;
  maxOutputChars?: number;
}

export const JS_SANDBOX_TIMEOUT_MS = 10_000;
export const JS_SANDBOX_MAX_OUTPUT_CHARS = 20_000;
export const JS_SANDBOX_WORKER_PATH = '/ai-sandbox-worker.js';

interface WorkerProxyMessage {
  type?: string;
  id?: number;
  api?: string;
  method?: string;
  args?: Record<string, unknown>;
}

interface WorkerDoneMessage {
  type?: string;
  ok?: boolean;
  stdout?: string;
  value?: string;
  error?: string;
}

export function truncateJsOutput(
  text: string,
  limit: number = JS_SANDBOX_MAX_OUTPUT_CHARS,
): { text: string; truncated: boolean } {
  const value = String(text ?? '');
  if (value.length <= limit) return { text: value, truncated: false };
  return { text: `${value.slice(0, limit)}\n…（输出已截断）`, truncated: true };
}

function defaultWorkerFactory(): SandboxWorkerLike {
  if (typeof Worker === 'undefined') {
    throw new Error('当前环境不支持 Web Worker 沙箱');
  }
  return new Worker(JS_SANDBOX_WORKER_PATH) as unknown as SandboxWorkerLike;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return String(error);
}

/** Execute `code` in the sandbox worker and return a structured result. */
export function executeJavaScriptInSandbox(
  code: string,
  host: JsHostApi,
  options: ExecuteJsOptions = {},
): Promise<JsSandboxResult> {
  const timeoutMs = Math.min(30_000, Math.max(1_000, options.timeoutMs ?? JS_SANDBOX_TIMEOUT_MS));
  const maxChars = options.maxOutputChars ?? JS_SANDBOX_MAX_OUTPUT_CHARS;
  let worker: SandboxWorkerLike;
  try {
    worker = (options.workerFactory ?? defaultWorkerFactory)();
  } catch (error) {
    return Promise.resolve({
      ok: false,
      stdout: '',
      value: '',
      error: errorText(error),
      mutated: false,
      note_ids: [],
    });
  }

  return new Promise<JsSandboxResult>((resolve) => {
    let settled = false;
    const mutatedIds: number[] = [];
    const seenIds = new Set<number>();
    const collectMutated = (response: JsNoteToolResponse) => {
      const ids: number[] = [];
      if (Array.isArray(response.note_ids)) ids.push(...response.note_ids);
      if (typeof response.note_id === 'number') ids.push(response.note_id);
      if (typeof response.created_note_id === 'number') ids.push(response.created_note_id);
      for (const id of ids) {
        if (typeof id === 'number' && Number.isFinite(id) && !seenIds.has(id)) {
          seenIds.add(id);
          mutatedIds.push(id);
        }
      }
    };

    const finish = (result: JsSandboxResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.onmessage = null;
      try {
        worker.terminate();
      } catch {
        /* already gone */
      }
      const stdout = truncateJsOutput(result.stdout ?? '', maxChars).text;
      const value = truncateJsOutput(result.value ?? '', maxChars).text;
      resolve({
        ...result,
        stdout,
        value,
        mutated: result.mutated || mutatedIds.length > 0,
        note_ids: [...mutatedIds],
      });
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        stdout: '',
        value: '',
        error: `代码执行超时（${Math.round(timeoutMs / 1000)} 秒）`,
        mutated: false,
        note_ids: [],
        timed_out: true,
      });
    }, timeoutMs);

    const reply = (id: number, ok: boolean, valueOrError: unknown): void => {
      if (settled) return;
      try {
        if (ok) worker.postMessage({ type: 'proxy-result', id, ok: true, value: valueOrError });
        else worker.postMessage({ type: 'proxy-result', id, ok: false, error: String(valueOrError) });
      } catch {
        /* worker already terminated */
      }
    };

    worker.onmessage = (event) => {
      const message = event?.data as WorkerProxyMessage & WorkerDoneMessage;
      if (!message || typeof message !== 'object') return;
      if (message.type === 'proxy') {
        const id = Number(message.id);
        const api = message.api;
        const method = String(message.method ?? '');
        const args = message.args && typeof message.args === 'object' ? message.args : {};
        void (async () => {
          try {
            if (api === 'fetch') {
              const response = await host.fetch({
                url: String(args.url ?? ''),
                method: typeof args.method === 'string' ? args.method : 'GET',
                headers:
                  args.headers && typeof args.headers === 'object'
                    ? (args.headers as Record<string, string>)
                    : {},
                body: typeof args.body === 'string' ? args.body : null,
              });
              reply(id, true, {
                status: response.status,
                ok: response.ok,
                headers: response.headers ?? {},
                body: truncateJsOutput(response.body ?? '', maxChars).text,
                truncated: response.truncated === true || (response.body ?? '').length > maxChars,
              });
            } else if (api === 'notes') {
              const response = await host.noteTool(method, args);
              if (response.mutated) collectMutated(response);
              let parsed: unknown = null;
              try {
                parsed = JSON.parse(response.content);
              } catch {
                parsed = null;
              }
              if (!response.ok || (parsed && typeof parsed === 'object' && (parsed as { ok?: unknown }).ok === false)) {
                const messageText =
                  parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
                    ? (parsed as { error: string }).error
                    : response.summary || '笔记工具调用失败';
                reply(id, false, messageText);
              } else {
                reply(id, true, parsed ?? response.content);
              }
            } else {
              reply(id, false, `未知沙箱 API：${String(api)}`);
            }
          } catch (error) {
            reply(id, false, errorText(error));
          }
        })();
        return;
      }
      if (message.type === 'done') {
        const stdout = truncateJsOutput(message.stdout ?? '', maxChars).text;
        const value = truncateJsOutput(message.value ?? '', maxChars).text;
        finish({
          ok: message.ok === true,
          stdout,
          value,
          error: message.ok === true ? undefined : message.error || '代码执行失败',
          mutated: mutatedIds.length > 0,
          note_ids: [...mutatedIds],
        });
      }
    };

    try {
      worker.postMessage({ type: 'run', code: String(code ?? '') });
    } catch (error) {
      finish({
        ok: false,
        stdout: '',
        value: '',
        error: errorText(error),
        mutated: false,
        note_ids: [],
      });
    }
  });
}
