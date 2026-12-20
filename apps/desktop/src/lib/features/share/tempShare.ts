/**
 * Anonymous temporary single-note share client ("scheme 1").
 *
 * A signed-out (or offline) user shares exactly one note body through the
 * server's temporary-share endpoint. The server stores it as a standalone
 * `temp-<hex>` document, mints an ordinary `zs1.…` share link (read or write)
 * and returns a one-time `zt1.…` owner token. The owner token authorises
 * reading / pushing / revoking that one temporary document only; it is kept in
 * the local vault metadata file (`tempShareMappings.ts`, via Tauri commands)
 * and never enters the note body, Markdown or exports.
 */

import {
  buildSnapshotLink,
  formatExpiry,
  normalizeServerBase,
  type SharePermission,
} from './shareModel';

/** Minimal fetch signature, injectable in tests. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Server answer to `POST /api/temp-shares`. */
export interface TempShareCreated {
  doc_id: string;
  share_id: string;
  /** Share link token (`zs1.…`). */
  token: string;
  /** One-time owner credential (`zt1.…`). */
  owner_token: string;
  permission: SharePermission;
  title: string;
  created_at: number;
  expires_at: number;
}

/** Current temporary document as seen by its owner. */
export interface TempShareDocument {
  doc_id: string;
  title: string;
  markdown: string;
  permission: SharePermission;
  created_at: number;
  expires_at: number;
  version: number;
}

/** Input of creating a temporary share for one local note. */
export interface TempShareCreateInput {
  noteId: number;
  serverUrl: string;
  permission: SharePermission;
  expiresInSecs: number;
  title: string;
  markdown: string;
}

/** Local mapping stored under `<vault>/.znotes/temp-shares.json`. */
export interface TempShareMapping {
  note_id: number;
  server_url: string;
  doc_id: string;
  share_id: string;
  owner_token: string;
  share_url: string;
  permission: SharePermission;
  title: string;
  created_at: number;
  expires_at: number;
}

/** A failed temporary-share call. `serverMarkdown` is set on `409 conflict`. */
export class TempShareApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly serverMarkdown?: string;

  constructor(status: number, code: string, message: string, serverMarkdown?: string) {
    super(message);
    this.name = 'TempShareApiError';
    this.status = status;
    this.code = code;
    this.serverMarkdown = serverMarkdown;
  }
}

/** Turn any thrown value into one actionable Chinese sentence. */
export function describeTempShareError(error: unknown): string {
  if (error instanceof TempShareApiError) {
    switch (error.code) {
      case 'network_error':
        return '无法连接分享服务器，请检查服务器地址和网络';
      case 'rate_limited':
        return '创建临时分享太频繁了，请稍后再试';
      case 'too_large':
        return '这篇笔记内容过大，无法临时分享';
      case 'invalid_ttl':
        return '有效期需要在 1 秒到 7 天之间';
      case 'share_expired':
      case 'temp_share_not_found':
        return '这个临时分享已过期或已被撤销';
      case 'invalid_token':
      case 'missing_token':
        return '临时分享凭证无效，请重新创建分享';
      default:
        return error.message || '分享服务器返回了错误';
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/** HTTP origin for a server address (`ws://` → `http://`). */
export function tempShareHttpBase(serverUrl: string): string {
  return normalizeServerBase(serverUrl).replace(/^ws/, 'http');
}

/** Expiry choices offered for temporary shares (server caps at 7 days). */
export const TEMP_SHARE_TTL_OPTIONS: ReadonlyArray<{ label: string; seconds: number }> = [
  { label: '1 小时', seconds: 3_600 },
  { label: '24 小时', seconds: 86_400 },
  { label: '7 天', seconds: 604_800 },
];

/** Longest lifetime the server accepts for a temporary share. */
export const TEMP_SHARE_MAX_TTL_SECS = 604_800;

/** Operations the temporary-share client performs. */
export interface TempShareApi {
  create(input: {
    serverUrl: string;
    title: string;
    markdown: string;
    permission: SharePermission;
    expiresInSecs: number;
  }): Promise<TempShareCreated>;
  get(serverUrl: string, docId: string, ownerToken: string): Promise<TempShareDocument>;
  push(
    serverUrl: string,
    docId: string,
    ownerToken: string,
    markdown: string,
    baseMarkdown?: string,
  ): Promise<{ markdown: string; version: number }>;
  revoke(serverUrl: string, docId: string, ownerToken: string): Promise<void>;
}

/** Build a temporary-share client over `fetch` (injectable for tests). */
export function createTempShareApi(options: { fetchImpl?: FetchLike } = {}): TempShareApi {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  async function call(
    serverUrl: string,
    path: string,
    init: RequestInit = {},
    ownerToken?: string,
  ): Promise<unknown> {
    const base = tempShareHttpBase(serverUrl);
    const headers = new Headers(init.headers);
    if (init.body !== undefined) headers.set('content-type', 'application/json');
    if (ownerToken) headers.set('authorization', `Bearer ${ownerToken}`);
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, { ...init, headers });
    } catch (error) {
      throw new TempShareApiError(
        0,
        'network_error',
        error instanceof Error ? error.message : 'network failure',
      );
    }
    let body: Record<string, unknown> | null = null;
    const text = await response.text();
    if (text.length > 0) {
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    if (!response.ok) {
      const code =
        body && typeof body.error === 'string' && body.error.length > 0
          ? body.error
          : `http_${response.status}`;
      const message =
        body && typeof body.message === 'string' && body.message.length > 0
          ? body.message
          : response.statusText || `HTTP ${response.status}`;
      const serverMarkdown =
        response.status === 409 && body && typeof body.markdown === 'string' ? body.markdown : undefined;
      throw new TempShareApiError(response.status, code, message, serverMarkdown);
    }
    return body;
  }

  return {
    async create(input) {
      const body = (await call(input.serverUrl, '/api/temp-shares', {
        method: 'POST',
        body: JSON.stringify({
          markdown: input.markdown,
          title: input.title,
          permission: input.permission,
          expires_in_secs: input.expiresInSecs,
        }),
      })) as Record<string, unknown> | null;
      if (!body) throw new TempShareApiError(502, 'invalid_response', '服务器返回了无法识别的临时分享数据');
      const docId = body.doc_id;
      const shareId = body.share_id;
      const token = body.token;
      const ownerToken = body.owner_token;
      if (
        typeof docId !== 'string' ||
        !docId.startsWith('temp-') ||
        typeof shareId !== 'string' ||
        typeof token !== 'string' ||
        !token.startsWith('zs1.') ||
        typeof ownerToken !== 'string' ||
        !ownerToken.startsWith('zt1.')
      ) {
        throw new TempShareApiError(502, 'invalid_response', '服务器返回了无法识别的临时分享数据');
      }
      return {
        doc_id: docId,
        share_id: shareId,
        token,
        owner_token: ownerToken,
        permission: body.permission === 'write' ? 'write' : 'read',
        title: typeof body.title === 'string' ? body.title : input.title,
        created_at: typeof body.created_at === 'number' ? body.created_at : Math.floor(Date.now() / 1000),
        expires_at:
          typeof body.expires_at === 'number'
            ? body.expires_at
            : Math.floor(Date.now() / 1000) + input.expiresInSecs,
      };
    },

    async get(serverUrl, docId, ownerToken) {
      const body = (await call(
        serverUrl,
        `/api/temp-shares/${encodeURIComponent(docId)}`,
        { method: 'GET' },
        ownerToken,
      )) as Record<string, unknown> | null;
      if (!body || typeof body.markdown !== 'string') {
        throw new TempShareApiError(502, 'invalid_response', '服务器返回了无法识别的临时分享数据');
      }
      return {
        doc_id: typeof body.doc_id === 'string' ? body.doc_id : docId,
        title: typeof body.title === 'string' ? body.title : '',
        markdown: body.markdown,
        permission: body.permission === 'write' ? 'write' : 'read',
        created_at: typeof body.created_at === 'number' ? body.created_at : 0,
        expires_at: typeof body.expires_at === 'number' ? body.expires_at : 0,
        version: typeof body.version === 'number' ? body.version : 0,
      };
    },

    async push(serverUrl, docId, ownerToken, markdown, baseMarkdown) {
      const payload: Record<string, unknown> = { markdown };
      if (baseMarkdown !== undefined) payload.base_markdown = baseMarkdown;
      const body = (await call(
        serverUrl,
        `/api/temp-shares/${encodeURIComponent(docId)}`,
        { method: 'PUT', body: JSON.stringify(payload) },
        ownerToken,
      )) as Record<string, unknown> | null;
      return {
        markdown: typeof body?.markdown === 'string' ? body.markdown : markdown,
        version: typeof body?.version === 'number' ? body.version : 0,
      };
    },

    async revoke(serverUrl, docId, ownerToken) {
      await call(
        serverUrl,
        `/api/temp-shares/${encodeURIComponent(docId)}`,
        { method: 'DELETE' },
        ownerToken,
      );
    },
  };
}

/** Build the local mapping from a create response. */
export function mappingFromCreated(input: {
  noteId: number;
  serverUrl: string;
  title: string;
  created: TempShareCreated;
}): TempShareMapping {
  return {
    note_id: input.noteId,
    server_url: input.serverUrl,
    doc_id: input.created.doc_id,
    share_id: input.created.share_id,
    owner_token: input.created.owner_token,
    share_url: buildSnapshotLink(input.serverUrl, input.created.token),
    permission: input.created.permission,
    title: input.created.title || input.title,
    created_at: input.created.created_at,
    expires_at: input.created.expires_at,
  };
}

/** Whether a stored mapping is still live at `now` (Unix seconds). */
export function tempShareMappingActive(mapping: Pick<TempShareMapping, 'expires_at'>, now: number): boolean {
  return mapping.expires_at > now;
}

/** Remaining-time wording for a mapping ("3 天后过期" / "已过期"). */
export function tempShareRemaining(expiresAt: number, now: number): string {
  return formatExpiry(expiresAt, now);
}

/** Normalise a DTO from the Rust command (timestamps may be nullable). */
export function normalizeTempShareMapping(raw: {
  note_id: number;
  server_url: string;
  doc_id: string;
  share_id: string;
  owner_token: string;
  share_url: string;
  permission: string;
  title: string;
  created_at: number | null;
  expires_at: number | null;
}): TempShareMapping {
  return {
    note_id: raw.note_id,
    server_url: raw.server_url,
    doc_id: raw.doc_id,
    share_id: raw.share_id,
    owner_token: raw.owner_token,
    share_url: raw.share_url,
    permission: raw.permission === 'write' ? 'write' : 'read',
    title: raw.title,
    created_at: raw.created_at ?? 0,
    expires_at: raw.expires_at ?? 0,
  };
}

/** Convert a local mapping to the IPC DTO shape. */
export function toTempShareMappingDto(mapping: TempShareMapping) {
  return {
    note_id: mapping.note_id,
    server_url: mapping.server_url,
    doc_id: mapping.doc_id,
    share_id: mapping.share_id,
    owner_token: mapping.owner_token,
    share_url: mapping.share_url,
    permission: mapping.permission,
    title: mapping.title,
    created_at: mapping.created_at,
    expires_at: mapping.expires_at,
  };
}
