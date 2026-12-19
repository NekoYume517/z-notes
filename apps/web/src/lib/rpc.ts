/**
 * The HTTP transport behind the generated IPC command surface (N70).
 *
 * Every generated accessor in `apps/desktop/src/lib/ipc/bindings.ts` funnels
 * through `invoke(command, args)`. In the browser build that function is backed
 * by this module: one POST per command, the account access token as a bearer
 * header, and the same `{ status: "ok" | "error" }` envelope the Tauri bridge
 * produces. A 401 triggers one refresh-and-retry with the rotating refresh
 * token, exactly like the desktop client.
 */

import {
  isTransientAuthError,
  refreshSessionSingleFlight,
  type FetchLike,
  type Session,
} from './auth';

/** The call never reached the server (offline / DNS / connection reset). */
export class NetworkFailure extends Error {
  readonly offline = true;
  constructor(message = '无法连接服务器') {
    super(message);
    this.name = 'NetworkFailure';
  }
}

/** A structured server error carrying the same fields as `AppError`. */
export interface CommandError {
  code: string;
  message: string;
  detail?: string | null;
}

export interface RpcHost {
  fetchImpl: FetchLike;
  getSession(): Session | null;
  setSession(session: Session | null): void;
  /** Origin of the server serving this page. */
  origin: string;
  onSessionLost?: () => void;
}

function commandUrl(host: RpcHost, command: string): string {
  return `${host.origin}/api/web/rpc/${encodeURIComponent(command)}`;
}

function parseError(result: Response, body: unknown): CommandError {
  if (body && typeof body === 'object') {
    const value = body as Record<string, unknown>;
    if (value.error && typeof value.error === 'object') {
      const error = value.error as Record<string, unknown>;
      return {
        code: typeof error.code === 'string' ? error.code : 'INTERNAL',
        message: typeof error.message === 'string' ? error.message : '操作失败',
        detail: typeof error.detail === 'string' ? error.detail : null,
      };
    }
    if (typeof value.error === 'string') {
      return {
        code: value.error,
        message: typeof value.message === 'string' ? value.message : value.error,
      };
    }
  }
  return { code: `http_${result.status}`, message: `服务器返回 ${result.status}` };
}

async function post(
  host: RpcHost,
  command: string,
  args: Record<string, unknown> | undefined,
  access: string,
): Promise<Response> {
  try {
    return await host.fetchImpl(commandUrl(host, command), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${access}`,
      },
      body: JSON.stringify(args ?? {}),
    });
  } catch (error) {
    throw new NetworkFailure(error instanceof Error ? error.message : '无法连接服务器');
  }
}

/**
 * Run one IPC command. Resolves with the unwrapped `data` payload; rejects with
 * a {@link CommandError} (a plain object, so the specta envelope can carry it)
 * or a {@link NetworkFailure}.
 */
export async function callCommand(
  host: RpcHost,
  command: string,
  args?: Record<string, unknown>,
): Promise<unknown> {
  let session = host.getSession();
  if (!session) {
    throw { code: 'UNAUTHORIZED', message: '请先登录' } satisfies CommandError;
  }
  let response = await post(host, command, args, session.access);
  if (response.status === 401) {
    try {
      session = await refreshSessionSingleFlight(session, host.fetchImpl);
      host.setSession(session);
    } catch (error) {
      if (isTransientAuthError(error)) {
        // Network / server hiccup while refreshing: keep the session so the
        // next action can retry instead of signing the user out.
        throw new NetworkFailure(
          error instanceof Error ? error.message : '无法连接服务器',
        );
      }
      host.setSession(null);
      host.onSessionLost?.();
      throw { code: 'UNAUTHORIZED', message: '登录已过期，请重新登录' } satisfies CommandError;
    }
    response = await post(host, command, args, session.access);
  }
  const body = await response.json().catch(() => null);
  if (response.status === 401) {
    host.setSession(null);
    host.onSessionLost?.();
    throw parseError(response, body);
  }
  if (body && typeof body === 'object' && 'status' in body) {
    const envelope = body as { status: string; data?: unknown; error?: CommandError };
    if (envelope.status === 'ok') return envelope.data;
    throw {
      code: envelope.error?.code ?? 'INTERNAL',
      message: envelope.error?.message ?? '操作失败',
      detail: envelope.error?.detail ?? null,
    } satisfies CommandError;
  }
  if (!response.ok) throw parseError(response, body);
  return body;
}

/** Whether a thrown value is an offline connection failure. */
export function isNetworkFailure(error: unknown): error is NetworkFailure {
  return error instanceof NetworkFailure;
}

/** Whether a thrown value is a structured command error with `code`. */
export function isCommandError(error: unknown): error is CommandError {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as CommandError).code === 'string' &&
    typeof (error as CommandError).message === 'string'
  );
}