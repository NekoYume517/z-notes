/**
 * Typed HTTP client for the server's share management API (N38).
 *
 * The server requires the account access token (`Authorization: Bearer`) on every
 * management call; anonymous recipients use the minted token instead. This
 * module only speaks management: create, list, update and revoke.
 *
 * The transport is injected (`fetchImpl`) for two reasons: tests drive it with
 * a fake, and the packaged Tauri WebView can hand the shell a different
 * transport when its CSP does not allow direct connections to the sync server.
 * All URL and wording rules live in `./shareModel`, which keeps this file about
 * the wire shapes.
 */

import {
  normalizeServerBase,
  type IssuedShare,
  type SharePermission,
  type ShareSummary,
} from './shareModel';

/** Minimal fetch signature, injectable in tests. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Management calls the share dialog needs. */
export interface ShareApi {
  list(): Promise<ShareSummary[]>;
  create(input: CreateShareInput): Promise<IssuedShare>;
  update(shareId: string, update: ShareUpdate): Promise<ShareSummary>;
  revoke(shareId: string): Promise<void>;
}

/** Create a new link for one document. `expiresInSecs: null` = never expires. */
export interface CreateShareInput {
  docId: string;
  permission: SharePermission;
  expiresInSecs: number | null;
}

/** In-place policy change; omitted fields stay unchanged. */
export interface ShareUpdate {
  permission?: SharePermission;
  /** New lifetime from now; ignored when `neverExpires` is true. */
  expiresInSecs?: number;
  /** Clear the expiry. */
  neverExpires?: boolean;
}

/** A failed management call, with the server's HTTP status and error code. */
export class ShareApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ShareApiError';
    this.status = status;
    this.code = code;
  }
}

/** Turn any thrown value into one actionable sentence for the dialog. */
export function describeShareError(error: unknown): string {
  if (error instanceof ShareApiError) {
    switch (error.code) {
      case 'missing_token':
      case 'invalid_token':
      case 'session_revoked':
      case 'admin_required':
        return '请先登录账号，再分享笔记';
      case 'sharing_disabled':
        return '服务器未启用分享管理（需要在服务器上设置 ZNOTES_ADMIN_TOKEN）';
      case 'share_revoked':
      case 'share_expired':
        return '这个链接已经失效';
      case 'share_not_found':
        return '链接不存在或已被撤销';
      case 'invalid_ttl':
        return '有效期需要至少 1 秒、最多 10 年';
      case 'network_error':
        return '无法连接服务器，请检查地址和网络';
      default:
        return error.message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

interface ApiOptions {
  /** `ws(s)://` or `http(s)://` address of the default server. */
  serverUrl: string;
  /** Administrator token configured on the server. */
  accessToken: string | (() => string);
  /** Injectable transport; defaults to `globalThis.fetch`. */
  fetchImpl?: FetchLike;
}

/** Build a `ShareApi` over one server and account access token. */
export function createShareApi(options: ApiOptions): ShareApi {
  const base = `${normalizeServerBase(options.serverUrl).replace(/^ws/, 'http')}`;
  const accessToken = options.accessToken;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  async function call(path: string, init: RequestInit = {}): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${typeof accessToken === 'function' ? accessToken() : accessToken}`);
    if (init.body !== undefined) headers.set('content-type', 'application/json');
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, { ...init, headers });
    } catch (error) {
      throw new ShareApiError(
        0,
        'network_error',
        error instanceof Error ? error.message : 'network failure',
      );
    }
    if (!response.ok) {
      let code = `http_${response.status}`;
      let message = response.statusText || `HTTP ${response.status}`;
      try {
        const body = (await response.json()) as { error?: unknown; message?: unknown };
        if (typeof body.error === 'string' && body.error.length > 0) code = body.error;
        if (typeof body.message === 'string' && body.message.length > 0) message = body.message;
      } catch {
        // A non-JSON error body keeps the status text.
      }
      throw new ShareApiError(response.status, code, message);
    }
    if (response.status === 204) return null;
    const text = await response.text();
    if (text.length === 0) return null;
    return JSON.parse(text);
  }

  return {
    async list() {
      const body = await call('/api/shares');
      if (!Array.isArray(body)) throw invalidResponse();
      return body.map(parseSummary);
    },

    async create(input) {
      const body = await call('/api/shares', {
        method: 'POST',
        body: JSON.stringify({
          doc_id: input.docId,
          permission: input.permission,
          expires_in_secs: input.expiresInSecs,
        }),
      });
      return parseIssued(body);
    },

    async update(shareId, update) {
      const payload: Record<string, unknown> = {};
      if (update.permission !== undefined) payload.permission = update.permission;
      if (update.neverExpires === true) payload.never_expires = true;
      else if (update.expiresInSecs !== undefined) payload.expires_in_secs = update.expiresInSecs;
      const body = await call(`/api/shares/${encodeURIComponent(shareId)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      return parseSummary(body);
    },

    async revoke(shareId) {
      await call(`/api/shares/${encodeURIComponent(shareId)}`, { method: 'DELETE' });
    },
  };
}

function invalidResponse(): ShareApiError {
  return new ShareApiError(502, 'invalid_response', '服务器返回了无法识别的分享数据');
}

function asPermission(value: unknown): SharePermission {
  if (value === 'read' || value === 'write') return value;
  throw invalidResponse();
}

function asString(value: unknown): string {
  if (typeof value === 'string' && value.length > 0) return value;
  throw invalidResponse();
}

function asTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw invalidResponse();
}

function asExpiry(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw invalidResponse();
}

/** Validate and narrow one list/get row. */
export function parseSummary(raw: unknown): ShareSummary {
  if (typeof raw !== 'object' || raw === null) throw invalidResponse();
  const row = raw as Record<string, unknown>;
  return {
    share_id: asString(row.share_id),
    doc_id: asString(row.doc_id),
    permission: asPermission(row.permission),
    expires_at: asExpiry(row.expires_at),
    revoked: row.revoked === true,
    created_at: asTimestamp(row.created_at),
  };
}

/** Validate and narrow the one-time create response. */
export function parseIssued(raw: unknown): IssuedShare {
  if (typeof raw !== 'object' || raw === null) throw invalidResponse();
  const row = raw as Record<string, unknown>;
  const token = asString(row.token);
  if (!token.startsWith('zs1.')) throw invalidResponse();
  return {
    share_id: asString(row.share_id),
    doc_id: asString(row.doc_id),
    permission: asPermission(row.permission),
    expires_at: asExpiry(row.expires_at),
    created_at: asTimestamp(row.created_at),
    token,
  };
}