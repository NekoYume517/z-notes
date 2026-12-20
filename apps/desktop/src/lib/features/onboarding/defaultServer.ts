/**
 * Default sync server configuration and address normalisation for onboarding.
 *
 * `DEFAULT_SERVER_URL` is configurable at build time via
 * `VITE_DEFAULT_SERVER_URL`; the fallback is the local development server.
 */

const FALLBACK_SERVER_URL = 'ws://127.0.0.1:8787';

/**
 * Normalise a user-entered server address:
 * trim, `http://` → `ws://`, `https://` → `wss://`, drop a trailing slash.
 * Returns `null` for empty or invalid addresses.
 */
export function normalizeServerUrl(raw: string): string | null {
  let value = raw.trim();
  if (!value) return null;
  if (/^http:\/\//i.test(value)) value = 'ws://' + value.slice(7);
  else if (/^https:\/\//i.test(value)) value = 'wss://' + value.slice(8);
  if (!/^wss?:\/\//i.test(value)) return null;
  if (/\s/.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
  if (!parsed.hostname) return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${path}`;
}

export type ServerUrlCheck =
  | { ok: true; url: string }
  | { ok: false; error: string };

/** Validate and normalise a server address with a readable Chinese error. */
export function validateServerUrl(raw: string): ServerUrlCheck {
  if (!raw.trim()) {
    return { ok: false, error: '请填写服务器地址' };
  }
  const url = normalizeServerUrl(raw);
  if (!url) {
    return {
      ok: false,
      error: '服务器地址格式不正确（需以 ws://、wss://、http:// 或 https:// 开头）',
    };
  }
  return { ok: true, url };
}

function configuredDefault(): string | undefined {
  try {
    return typeof import.meta !== 'undefined' ? import.meta.env?.VITE_DEFAULT_SERVER_URL : undefined;
  } catch {
    return undefined;
  }
}

/** Build-time default server address (normalised). */
export const DEFAULT_SERVER_URL: string =
  normalizeServerUrl(configuredDefault() ?? '') ?? FALLBACK_SERVER_URL;

/** Convert a normalised server address to the browser origin (`http`/`https`). */
export function browserBaseUrl(serverUrl: string): string | null {
  const normalized = normalizeServerUrl(serverUrl);
  if (!normalized) return null;
  return normalized.replace(/^ws:\/\//i, 'http://').replace(/^wss:\/\//i, 'https://');
}

/**
 * Accept only an absolute http(s) `/authorize` URL with no embedded
 * credentials; the desktop opens whatever the server returned in the system
 * browser, so a bad/malicious response must never redirect elsewhere.
 */
export function safeAuthorizeUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    if (url.pathname !== '/authorize') return null;
    return url.href;
  } catch {
    return null;
  }
}
