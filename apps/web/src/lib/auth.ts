/**
 * Browser session storage and account endpoints (N70).
 *
 * The desktop app caches a renewable token pair locally; the browser does the
 * same in `localStorage` (the refresh token is rotated by the server on every
 * use). The server address is the origin the page was served from, so the
 * browser never needs a "connect to server" step: signing in *is* connecting.
 */

export interface Session {
  access: string;
  refresh: string;
  userId: string;
  email: string;
  deviceId: string;
  serverUrl: string;
  /**
   * Local issue time (ms) of the current access token. Sessions stored by an
   * older build have no value; `loadSession` reports `0`, which counts as
   * stale so the first use rotates the token.
   */
  issuedAt: number;
}

/**
 * Age after which a session is proactively refreshed before dialing a socket
 * or handing out a collaboration identity (the access token lives 15 min).
 */
export const SESSION_REFRESH_AGE_MS = 12 * 60 * 1000;

const SESSION_KEY = 'znotes.web.session';
const DEVICE_KEY = 'znotes.web.device';

export interface TokenPair {
  access_token: string;
  refresh_token: string;
  user_id: string;
  device_id: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Stable per-browser device id, created once and reused across logins. */
export function browserDeviceId(): string {
  const store = storage();
  const existing = store?.getItem(DEVICE_KEY);
  if (existing) return existing;
  const id =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? `web-${crypto.randomUUID()}`
      : `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    store?.setItem(DEVICE_KEY, id);
  } catch {
    // Storage may be unavailable (private mode); an in-memory id still works.
  }
  return id;
}

export function loadSession(): Session | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const value = parsed as Record<string, unknown>;
    if (
      typeof value.access !== 'string' ||
      typeof value.refresh !== 'string' ||
      typeof value.userId !== 'string'
    ) {
      return null;
    }
    return {
      access: value.access,
      refresh: value.refresh,
      userId: value.userId,
      email: typeof value.email === 'string' ? value.email : '',
      deviceId:
        typeof value.deviceId === 'string' ? value.deviceId : browserDeviceId(),
      serverUrl:
        typeof value.serverUrl === 'string' && value.serverUrl
          ? value.serverUrl
          : originOf(),
      // Older sessions have no issue stamp: treat them as stale (0) so they
      // are refreshed before the next socket connects.
      issuedAt:
        typeof value.issuedAt === 'number' && Number.isFinite(value.issuedAt)
          ? value.issuedAt
          : 0,
    };
  } catch {
    return null;
  }
}

export function saveSession(session: Session): void {
  try {
    storage()?.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    // Non-fatal: the tab keeps working from the in-memory session.
  }
}

export function clearSession(): void {
  try {
    storage()?.removeItem(SESSION_KEY);
  } catch {
    // Ignore.
  }
}

export function originOf(): string {
  if (typeof location !== 'undefined' && location.origin) return location.origin;
  return 'http://127.0.0.1:8787';
}

function errorFrom(response: Response, body: unknown): { code: string; message: string } {
  if (body && typeof body === 'object') {
    const value = body as Record<string, unknown>;
    if (typeof value.error === 'string') {
      return {
        code: value.error,
        message: typeof value.message === 'string' ? value.message : value.error,
      };
    }
  }
  return { code: `http_${response.status}`, message: `服务器返回 ${response.status}` };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function loginWithPassword(
  email: string,
  password: string,
  options: { fetchImpl?: FetchLike; serverUrl?: string } = {},
): Promise<Session> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const serverUrl = options.serverUrl ?? originOf();
  const response = await fetchImpl(`${serverUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email,
      password,
      device_id: browserDeviceId(),
      device_name: '浏览器',
      platform: 'web',
    }),
  });
  const body = await readJson(response);
  if (!response.ok) {
    const error = errorFrom(response, body);
    throw Object.assign(new Error(error.message), error);
  }
  const tokens = body as TokenPair;
  const session: Session = {
    access: tokens.access_token,
    refresh: tokens.refresh_token,
    userId: tokens.user_id,
    email: email.trim(),
    deviceId: tokens.device_id,
    serverUrl,
    issuedAt: Date.now(),
  };
  saveSession(session);
  return session;
}

export type RegistrationMode = 'open' | 'invite' | 'email_code';

const REGISTRATION_MODES: readonly string[] = ['open', 'invite', 'email_code'];

/**
 * Ask the server which registration mode is active so the form can show the
 * matching fields. Any failure falls back to `open` (the login page must keep
 * working even if this probe fails).
 */
export async function fetchRegistrationMode(
  serverUrl: string = originOf(),
  fetchImpl?: FetchLike,
): Promise<RegistrationMode> {
  try {
    const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    if (!doFetch) return 'open';
    const response = await doFetch(`${serverUrl}/api/setup/status`, { method: 'GET' });
    if (!response.ok) return 'open';
    const body = await readJson(response);
    const mode =
      body && typeof body === 'object'
        ? (body as Record<string, unknown>).registration_mode
        : undefined;
    return typeof mode === 'string' && REGISTRATION_MODES.includes(mode)
      ? (mode as RegistrationMode)
      : 'open';
  } catch {
    return 'open';
  }
}

export interface RegisterOptions {
  fetchImpl?: FetchLike;
  serverUrl?: string;
  inviteCode?: string;
  emailCode?: string;
}

export async function registerAccount(
  email: string,
  password: string,
  options: RegisterOptions = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const serverUrl = options.serverUrl ?? originOf();
  const payload: Record<string, string> = { email, password };
  const inviteCode = options.inviteCode?.trim();
  if (inviteCode) payload.invite_code = inviteCode;
  const emailCode = options.emailCode?.trim();
  if (emailCode) payload.email_code = emailCode;
  const response = await fetchImpl(`${serverUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const error = errorFrom(response, await readJson(response));
    throw Object.assign(new Error(error.message), error);
  }
}

/** Request a 6-digit registration verification code by email. */
export async function requestEmailCode(
  email: string,
  options: { fetchImpl?: FetchLike; serverUrl?: string } = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const serverUrl = options.serverUrl ?? originOf();
  const response = await fetchImpl(`${serverUrl}/api/auth/email-code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  if (!response.ok) {
    const error = errorFrom(response, await readJson(response));
    throw Object.assign(new Error(error.message), error);
  }
}

/** A refresh failure that means the stored session can never work again. */
export function isTransientAuthError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    (error as { code?: unknown }).code === 'network_error' &&
    (error as { transient?: unknown }).transient === true
  );
}

/**
 * Whether a session's access token is old enough (or has no issue stamp) to
 * be refreshed before dialing a socket or handing out an identity.
 */
export function sessionNeedsRefresh(
  session: Pick<Session, 'issuedAt'>,
  nowMs: number = Date.now(),
): boolean {
  const issuedAt = session.issuedAt;
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt) || issuedAt <= 0) return true;
  return nowMs - issuedAt >= SESSION_REFRESH_AGE_MS;
}

/**
 * Exchange the refresh token for a new pair. The server rotates the refresh
 * token on every use, and reusing one revokes the device's sessions, so:
 *
 * * a rejected refresh token (401/403/410 or a malformed answer) clears the
 *   stored session and throws `{ code: 'session_expired' }`;
 * * a network failure or a 5xx/429 answer throws `{ code: 'network_error',
 *   transient: true }` and keeps the session so a later attempt can succeed.
 */
export async function refreshSession(
  session: Session,
  fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
): Promise<Session> {
  let response: Response;
  try {
    response = await fetchImpl(`${session.serverUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: session.refresh }),
    });
  } catch {
    throw Object.assign(new Error('无法连接服务器，请检查网络'), {
      code: 'network_error',
      transient: true,
    });
  }
  if (!response.ok) {
    if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 410) {
      clearSession();
      throw Object.assign(new Error('登录已过期，请重新登录'), {
        code: 'session_expired',
      });
    }
    throw Object.assign(new Error(`刷新登录状态失败（${response.status}），稍后重试`), {
      code: 'network_error',
      transient: true,
    });
  }
  const tokens = (await readJson(response)) as Partial<TokenPair> | null;
  if (!tokens || typeof tokens.access_token !== 'string' || typeof tokens.refresh_token !== 'string') {
    clearSession();
    throw Object.assign(new Error('登录已过期，请重新登录'), {
      code: 'session_expired',
    });
  }
  const next: Session = {
    ...session,
    access: tokens.access_token,
    refresh: tokens.refresh_token,
    userId: typeof tokens.user_id === 'string' && tokens.user_id ? tokens.user_id : session.userId,
    deviceId: tokens.device_id || session.deviceId,
    issuedAt: Date.now(),
  };
  saveSession(next);
  return next;
}

interface InflightRefresh {
  serverUrl: string;
  userId: string;
  refresh: string;
  promise: Promise<Session>;
}

let inflightRefresh: InflightRefresh | null = null;

/**
 * Single-flight wrapper around {@link refreshSession}.
 *
 * The server treats a reused refresh token as a stolen one and revokes every
 * session of the device, so concurrent callers (RPC 401 retry, vault socket
 * reconnect, collaboration identity) must share one request. Callers that
 * still hold an older session object get the stored result once another
 * caller has already rotated the token.
 */
export function refreshSessionSingleFlight(
  session: Session,
  fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
): Promise<Session> {
  const stored = loadSession();
  if (
    stored &&
    stored.serverUrl === session.serverUrl &&
    stored.userId === session.userId &&
    stored.refresh !== session.refresh
  ) {
    // Another caller (or tab) already rotated this session.
    return Promise.resolve(stored);
  }
  if (
    inflightRefresh &&
    inflightRefresh.serverUrl === session.serverUrl &&
    inflightRefresh.userId === session.userId &&
    inflightRefresh.refresh === session.refresh
  ) {
    return inflightRefresh.promise;
  }
  const entry: InflightRefresh = {
    serverUrl: session.serverUrl,
    userId: session.userId,
    refresh: session.refresh,
    promise: Promise.resolve(session),
  };
  const promise = refreshSession(session, fetchImpl).finally(() => {
    if (inflightRefresh === entry) inflightRefresh = null;
  });
  entry.promise = promise;
  inflightRefresh = entry;
  return promise;
}

export async function logoutSession(
  session: Session,
  fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
): Promise<void> {
  try {
    await fetchImpl(`${session.serverUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${session.access}` },
    });
  } catch {
    // Offline logout still clears the local session.
  }
  clearSession();
}

/** HTTP origin → WebSocket origin for the sync socket. */
export function websocketOrigin(serverUrl: string): string {
  return serverUrl.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
}