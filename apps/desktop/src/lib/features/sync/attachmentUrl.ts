/**
 * Server attachment URL resolution for the browser workspace and share pages.
 *
 * The desktop editor resolves `assets/<name>` references against the local
 * vault (`createAssetResolver` → Tauri's `asset:` protocol). The browser has no
 * local vault: the same Markdown references must point at the server endpoints
 * that serve the account's uploaded attachment bytes:
 *
 * * account web workspace — `${baseUrl}/api/vault/attachments/<name>?token=<access>`
 * * share link page      — `${baseUrl}/api/web/share/attachment/<name>?token=<share>`
 *
 * Media tags (`<img>`, `<video>`, `<embed>`, `<audio>`) cannot send an
 * `Authorization` header, so the token rides in the query string (the server
 * accepts it for these GET endpoints only).
 *
 * Pure module (no Tauri / DOM) so both desktop and web tests exercise it.
 */
import { stripWidthRef } from '../editor/md/attachment-markdown';

/** Server route serving one account's attachments. */
export const ACCOUNT_ATTACHMENT_ROUTE = '/api/vault/attachments';
/** Server route serving one shared note's attachments via a share token. */
export const SHARE_ATTACHMENT_ROUTE = '/api/web/share/attachment';

/** What the browser needs to resolve attachments against the server. */
export interface AttachmentServerInfo {
  /** HTTP(S) origin of the Z-Notes server (no trailing slash). */
  baseUrl: string;
  /** Account access token or share token. */
  token: string;
}

/** Schemes that are already loadable and must pass through untouched. */
const DISPLAYABLE_SCHEME = /^(?:https?|data|blob|asset|tauri):/i;

/**
 * Extract the stored attachment name from a Markdown `assets/<name>` href.
 *
 * Returns `null` for external URLs, absolute paths, traversal, and any other
 * shape: only the canonical note-relative `assets/<name>` form maps onto the
 * server attachment namespace. The editor-only `#znotes-w=<px>` width fragment
 * is ignored.
 */
export function attachmentNameFromHref(href: string | null | undefined): string | null {
  const raw = stripWidthRef((href ?? '').trim());
  if (raw.length === 0 || raw.includes('\0')) return null;
  if (DISPLAYABLE_SCHEME.test(raw)) return null;
  if (raw.startsWith('/') || raw.startsWith('\\')) return null;
  if (/^[A-Za-z]:[\\/]/.test(raw)) return null;
  const segments = raw
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.length !== 2 || segments[0] !== 'assets') return null;
  const name = segments[1];
  if (!name || name === '.' || name === '..') return null;
  return name;
}

/**
 * Build an href → URL resolver for one server route.
 *
 * External/displayable URLs pass through; `assets/<name>` maps to
 * `${baseUrl}${route}/${encodeURIComponent(name)}?token=…`; everything else
 * returns `null` (rendered as a missing card, never a stray request).
 */
export function createServerAssetResolver(
  baseUrl: string,
  token: string,
  route: string = ACCOUNT_ATTACHMENT_ROUTE,
): (href: string | null | undefined) => string | null {
  const base = (baseUrl ?? '').trim().replace(/\/+$/, '');
  const cleanToken = (token ?? '').trim();
  return (href) => {
    const raw = stripWidthRef((href ?? '').trim());
    if (raw.length === 0) return null;
    if (DISPLAYABLE_SCHEME.test(raw)) return raw;
    const name = attachmentNameFromHref(raw);
    if (name === null) return null;
    const query = cleanToken.length > 0 ? `?token=${encodeURIComponent(cleanToken)}` : '';
    return `${base}${route}/${encodeURIComponent(name)}${query}`;
  };
}

/** Resolver for the signed-in browser workspace. */
export function createAccountAssetResolver(
  baseUrl: string,
  token: string,
): (href: string | null | undefined) => string | null {
  return createServerAssetResolver(baseUrl, token, ACCOUNT_ATTACHMENT_ROUTE);
}

/** Resolver for a share link page. */
export function createShareAssetResolver(
  baseUrl: string,
  token: string,
): (href: string | null | undefined) => string | null {
  return createServerAssetResolver(baseUrl, token, SHARE_ATTACHMENT_ROUTE);
}

/** Validate the raw reply of the `attachment_server_info` browser command. */
export function normalizeAttachmentServerInfo(raw: unknown): AttachmentServerInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const baseUrl = typeof record.baseUrl === 'string' ? record.baseUrl.trim() : '';
  const token = typeof record.token === 'string' ? record.token.trim() : '';
  if (baseUrl.length === 0 || token.length === 0) return null;
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token };
}
