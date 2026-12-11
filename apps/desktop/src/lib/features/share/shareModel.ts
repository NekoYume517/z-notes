/**
 * Share-link presentation logic (N38).
 *
 * Pure helpers only: no Svelte, no Tauri, no network. The component and the API
 * client both build on these so a unit test can pin the wording, status and URL
 * rules without a WebView.
 *
 * A share grants anonymous, token-scoped access to exactly one document with
 * one of two permissions:
 *
 * * `read` — only read the document;
 * * `write` — read and edit.
 *
 * The token itself is returned by the server exactly once (only its hash is
 * stored), so the UI can copy a link right after it is issued but can never
 * recover one later. Revoking or changing a link acts on the stored row and
 * takes effect on the server's next check.
 */

/** What a share link may do. */
export type SharePermission = 'read' | 'write';

/**
 * Outcome of ensuring a note is on the sync server before sharing it (N94).
 *
 * Mirrors the Rust `PublishOutcomeDto`; `not_synced` is what the dialog turns
 * into a plain-language message instead of the server's raw `document not found`.
 */
export type PublishOutcome = 'already_published' | 'pushed' | 'not_synced';

/** Answer of the host's "ensure this note is published" command. */
export interface PublishNoteResult {
  outcome: PublishOutcome;
  doc_id: string;
  /** One human sentence for the not-synced case; empty otherwise. */
  message: string;
}

/** Fallback wording when the host reports a note that could not be synced. */
export const NOTE_NOT_SYNCED_MESSAGE = '这篇笔记还没有同步到服务器，连接同步后再试';

/** Whether a link is usable at a given instant. */
export type ShareStatus = 'active' | 'expired' | 'revoked';

/** Metadata of one share row; never contains the token or its hash. */
export interface ShareSummary {
  share_id: string;
  doc_id: string;
  permission: SharePermission;
  expires_at: number | null;
  revoked: boolean;
  created_at: number;
}

/** A freshly created share, including the one-time plaintext token. */
export interface IssuedShare {
  share_id: string;
  doc_id: string;
  permission: SharePermission;
  expires_at: number | null;
  created_at: number;
  token: string;
}

/** One selectable expiry. `null` means the link never expires. */
export interface TtlOption {
  label: string;
  seconds: number | null;
}

/** Expiry choices offered by the dialog. */
export const SHARE_TTL_OPTIONS: readonly TtlOption[] = [
  { label: '1 小时', seconds: 3_600 },
  { label: '24 小时', seconds: 86_400 },
  { label: '7 天', seconds: 604_800 },
  { label: '30 天', seconds: 2_592_000 },
  { label: '永久有效', seconds: null },
];

/** Permissions in the order the UI offers them. */
export const SHARE_PERMISSIONS: readonly SharePermission[] = ['read', 'write'];

/** Sync documents are named `note-<numeric note id>` everywhere. */
export function docIdForNote(noteId: number): string {
  return `note-${Math.trunc(noteId)}`;
}

/** Human label for a permission. */
export function permissionLabel(permission: SharePermission): string {
  return permission === 'write' ? '可编辑' : '只读';
}

/** Short explanation shown next to the permission choice. */
export function permissionHint(permission: SharePermission): string {
  return permission === 'write'
    ? '拿到链接的人无需登录即可阅读和编辑这篇笔记'
    : '拿到链接的人无需登录即可阅读，但不能修改';
}

/** Judge a stored row at `now` (Unix seconds). */
export function shareStatus(share: Pick<ShareSummary, 'revoked' | 'expires_at'>, now: number): ShareStatus {
  if (share.revoked) return 'revoked';
  if (share.expires_at !== null && now >= share.expires_at) return 'expired';
  return 'active';
}

/** Human label for a status. */
export function statusLabel(status: ShareStatus): string {
  switch (status) {
    case 'active':
      return '有效';
    case 'expired':
      return '已过期';
    case 'revoked':
      return '已撤销';
  }
}

/** Describe when a link stops working, relative to `now`. */
export function formatExpiry(expiresAt: number | null, now: number): string {
  if (expiresAt === null) return '永久有效';
  const remaining = expiresAt - now;
  if (remaining <= 0) return '已过期';
  if (remaining < 60) return '不到 1 分钟后过期';
  if (remaining < 3_600) return `${Math.ceil(remaining / 60)} 分钟后过期`;
  if (remaining < 86_400) return `${Math.ceil(remaining / 3_600)} 小时后过期`;
  return `${Math.ceil(remaining / 86_400)} 天后过期`;
}

/** Format a Unix timestamp for the "created" column. */
export function formatCreatedAt(createdAt: number): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return '—';
  return new Date(createdAt * 1_000).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Show enough of a token to recognise it without revealing the secret. */
export function maskToken(token: string): string {
  const parts = token.split('.');
  if (parts.length !== 3) return '••••••';
  return `${parts[0]}.${parts[1].slice(0, 8)}…`;
}

/**
 * Normalise a server address to a WebSocket base.
 *
 * Accepted inputs are `ws://`, `wss://`, `http://` and `https://` addresses,
 * optionally with a reverse-proxy path prefix. A pasted sync endpoint
 * (`/sync?token=…`) is reduced to its base so a rebuilt link never nests two
 * endpoint paths. Throws on an unusable address.
 */
export function normalizeServerBase(serverUrl: string): string {
  const trimmed = serverUrl.trim();
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)([^?#]*)$/i.exec(trimmed);
  if (!match) throw new Error('服务器地址需要以 ws://、wss://、http:// 或 https:// 开头');
  const scheme = match[1].toLowerCase();
  const authority = match[2];
  const path = match[3].replace(/\/+$/, '');
  const mapped = scheme === 'http' ? 'ws' : scheme === 'https' ? 'wss' : scheme;
  if (mapped !== 'ws' && mapped !== 'wss') {
    throw new Error('服务器地址只支持 ws://、wss://、http:// 或 https://');
  }
  if (authority.length === 0) throw new Error('服务器地址缺少主机名');
  const endpoint = /\/sync$/.exec(path);
  const prefix = endpoint ? path.slice(0, endpoint.index) : path;
  return `${mapped}://${authority}${prefix.replace(/\/+$/, '')}`;
}

/** Validate an admin token before connecting. */
export function validateAdminToken(token: string): string | null {
  if (token.trim().length === 0) return '请输入管理令牌';
  return null;
}

/**
 * Build the link handed to a recipient — the one the dialog displays and
 * copies verbatim.
 *
 * The link is a plain `http(s)://` URL for the server's share page,
 * with the token as the only credential: the token identifies the shared
 * document and carries its read/write permission, so the recipient needs no
 * account, and opening the link in a browser shows the document instead of
 * hitting a WebSocket upgrade endpoint. The `doc` id is deliberately absent
 * — the server resolves it from the token.
 */
export function buildSnapshotLink(serverUrl: string, token: string): string {
  const base = normalizeServerBase(serverUrl).replace(/^ws/, 'http');
  return `${base}/share?${new URLSearchParams({ token }).toString()}`;
}

/**
 * Extract a share token from a pasted share link, for tests and import flows.
 * Returns `null` when the text is not a share link.
 */
export function tokenFromShareLink(link: string): string | null {
  try {
    const url = new URL(link);
    const token = url.searchParams.get('token');
    return token && token.startsWith('zs1.') ? token : null;
  } catch {
    return null;
  }
}