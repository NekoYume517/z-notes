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
}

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
  };
  saveSession(session);
  return session;
}

export async function registerAccount(
  email: string,
  password: string,
  options: { fetchImpl?: FetchLike; serverUrl?: string } = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const serverUrl = options.serverUrl ?? originOf();
  const response = await fetchImpl(`${serverUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) {
    const error = errorFrom(response, await readJson(response));
    throw Object.assign(new Error(error.message), error);
  }
}

/** Exchange the refresh token for a new pair. The server rotates it. */
export async function refreshSession(
  session: Session,
  fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
): Promise<Session> {
  const response = await fetchImpl(`${session.serverUrl}/api/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refresh_token: session.refresh }),
  });
  if (!response.ok) {
    clearSession();
    throw Object.assign(new Error('登录已过期，请重新登录'), {
      code: 'session_expired',
    });
  }
  const tokens = (await readJson(response)) as TokenPair;
  const next: Session = {
    ...session,
    access: tokens.access_token,
    refresh: tokens.refresh_token,
    userId: tokens.user_id,
    deviceId: tokens.device_id || session.deviceId,
  };
  saveSession(next);
  return next;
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