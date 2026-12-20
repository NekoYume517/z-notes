/**
 * Presence (online cursors / selections) for anonymous temporary single-note
 * shares.
 *
 * A temporary share's visitors connect to `/api/web/sync?doc=temp-…&token=…`
 * (the share page does this itself), and the server keys their cursor room by
 * the shared document. While such a share is active for the note open in the
 * desktop editor, the desktop joins that same room over a presence-only
 * `/api/web/sync` socket so the owner's real-time editing cursor appears on
 * every share page (read-only and editable) and visitors' cursors appear in
 * the desktop editor. Text still travels through `tempShareSync`.
 *
 * The owner presents with the share token plus the one-time owner token
 * (`zt1.…`); the server verifies it and labels that peer 「分享者」 /
 * 「Z-Notes 桌面端」. Without a valid owner token it would be an ordinary
 * anonymous guest.
 */

import type {
  CollabRoomConfig,
  CollabRoomTransport,
  CollabRoomTransportHooks,
} from '../collab/collabSession';
import { tokenFromShareLink } from './shareModel';
import type { TempShareMapping } from './tempShare';

/** Display name the server assigns to a verified temporary-share owner. */
export const TEMP_SHARE_OWNER_NAME = '分享者';
/** Device label the server assigns to a verified temporary-share owner. */
export const TEMP_SHARE_OWNER_DEVICE = 'Z-Notes 桌面端';

/** Presence frame types carried on `/api/web/sync`. */
export const SHARE_PRESENCE_TYPES: ReadonlySet<string> = new Set([
  'presence',
  'presence-snapshot',
  'presence-leave',
]);

export type ShareWebSocketImpl = new (url: string) => WebSocket;

/**
 * WebSocket URL of the share JSON socket for `serverUrl` (http/https/ws/wss,
 * optionally with a path prefix), the shared document and a share token. The
 * temporary-share owner token is appended as `owner_token` when present.
 */
export function shareSyncSocketUrl(
  serverUrl: string,
  docId: string,
  token: string,
  ownerToken?: string,
  presenceOnly = false,
): string {
  const trimmed = serverUrl.trim().replace(/\/+$/, '');
  const schemeMapped = trimmed
    .replace(/^http:/i, 'ws:')
    .replace(/^https:/i, 'wss:');
  const base = /\/api\/web\/sync$/.test(schemeMapped)
    ? schemeMapped
    : `${schemeMapped}/api/web/sync`;
  const params = new URLSearchParams({ doc: docId, token });
  if (ownerToken) params.set('owner_token', ownerToken);
  if (presenceOnly) params.set('presence_only', '1');
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}${params.toString()}`;
}

/** Whether a raw socket message is a presence frame this room understands. */
export function isSharePresenceFrame(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as { type?: unknown } | null;
    return !!parsed && typeof parsed === 'object' && typeof parsed.type === 'string' && SHARE_PRESENCE_TYPES.has(parsed.type);
  } catch {
    return false;
  }
}

/**
 * Transport factory for a presence-only room over the share `/api/web/sync`
 * socket. Non-presence frames (`snapshot`, `ack`, `update`, `ping`, `error`)
 * are ignored: document text travels through `tempShareSync`, not this room.
 */
export function createShareSyncPresenceTransport(
  docId: string,
  token: string,
  ownerToken: string | undefined,
  serverUrl: string,
  websocketImpl?: ShareWebSocketImpl,
): (url: string, token: string, hooks: CollabRoomTransportHooks) => CollabRoomTransport {
  return (_url, _token, hooks) => {
    const Impl =
      websocketImpl ?? (globalThis as { WebSocket?: ShareWebSocketImpl }).WebSocket;
    if (!Impl) throw new Error('当前环境没有 WebSocket');
    const socket = new Impl(shareSyncSocketUrl(serverUrl, docId, token, ownerToken, true));
    socket.onopen = () => hooks.onOpen();
    socket.onmessage = (event: MessageEvent) => {
      const data = event.data;
      if (typeof data !== 'string' || !isSharePresenceFrame(data)) return;
      hooks.onMessage(data);
    };
    socket.onclose = (event: CloseEvent) => hooks.onClose(event?.reason || 'socket closed');
    socket.onerror = () => hooks.onClose('socket error');
    return {
      send: (data: string) => {
        if (socket.readyState === 1) socket.send(data);
      },
      close: () => {
        try {
          socket.close();
        } catch {
          // Already closed.
        }
      },
    };
  };
}

/**
 * Presence room the desktop editor joins for the note open right now, or
 * `null` when no temporary share is active for it.
 *
 * The room is scoped to the temporary share document, so every visitor of the
 * same link (read-only or editable) and the desktop owner share one room;
 * different links stay isolated.
 */
export function tempSharePresenceRoom(
  mappings: readonly TempShareMapping[],
  noteId: number | null,
  options: { websocketImpl?: ShareWebSocketImpl; displayName?: string } = {},
): CollabRoomConfig | null {
  if (noteId === null || !Number.isFinite(noteId)) return null;
  const mapping = mappings.find(
    (item) => item.note_id === noteId && item.doc_id.startsWith('temp-'),
  );
  if (!mapping || !mapping.doc_id || !mapping.server_url) return null;
  const token = tokenFromShareLink(mapping.share_url) ?? '';
  if (!token) return null;
  return {
    docId: mapping.doc_id,
    noteUid: mapping.doc_id,
    serverUrl: mapping.server_url,
    token,
    role: 'write',
    displayName: options.displayName ?? TEMP_SHARE_OWNER_NAME,
    presenceOnly: true,
    transportFactory: createShareSyncPresenceTransport(
      mapping.doc_id,
      token,
      mapping.owner_token || undefined,
      mapping.server_url,
      options.websocketImpl,
    ),
  };
}
