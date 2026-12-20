/**
 * Shared logic for the browser/desktop share editor page.
 *
 * Pure functions only (no DOM, no sockets): the page component drives the
 * network and the editor, while the rules that are easy to get wrong —
 * which incoming text may replace the local document, how server error codes
 * turn into plain-language next steps, and the read-only collaboration room
 * that locks the editor — live here so both surfaces share one implementation
 * and unit tests can pin them.
 */

import { COLLAB_VERSION } from '../collab/collabModel';
import { encodeCollabMessage } from '../collab/collabProtocol';
import type { CollabRoomConfig } from '../collab/collabSession';

export type SharePermission = 'read' | 'write';

export interface SharedNoteInfo {
  doc_id: string;
  title: string;
  text: string;
  permission: SharePermission;
  can_write: boolean;
}

/** First meaningful line of a Markdown body, matching the server's rule. */
export function titleFromSharedMarkdown(markdown: string): string {
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const title = trimmed
      .replace(/^#+/, '')
      .replace(/^>+/, '')
      .trim()
      .replace(/^[-*]\s+/, '')
      .trim();
    if (title) return [...title].slice(0, 120).join('');
  }
  return '无标题笔记';
}

export interface ShareFailureCopy {
  /** Short heading shown on the full-page error card. */
  title: string;
  /** What happened. */
  message: string;
  /** What the person can do next. */
  hint: string;
  /** True when the link cannot be used any more and the socket must stop. */
  stop: boolean;
  /** True when the link is still readable but no longer editable. */
  readOnly?: boolean;
}

/** Turn a server error code (or HTTP failure) into product copy. */
export function describeShareFailure(code: string | undefined, fallback?: string): ShareFailureCopy {
  switch (code) {
    case 'share_revoked':
    case 'revoked':
      return {
        title: '分享链接已被撤销',
        message: '分享者撤销了这个链接，无法再打开这篇笔记。',
        hint: '请联系分享者重新生成一个分享链接。',
        stop: true,
      };
    case 'share_expired':
    case 'expired':
      return {
        title: '分享链接已过期',
        message: '这个链接的有效期已经结束。',
        hint: '请联系分享者重新生成一个分享链接。',
        stop: true,
      };
    case 'missing_token':
    case 'invalid_token':
    case 'wrong_document':
    case 'unauthorized':
      return {
        title: '分享链接无效',
        message: '链接不完整，或者已经失效。',
        hint: '请确认复制的链接完整，或请分享者重新发送。',
        stop: true,
      };
    case 'read_only':
      return {
        title: '链接只能查看',
        message: '这个链接当前只允许阅读，改动不会保存。',
        hint: '如果需要编辑，请联系分享者把链接改为可编辑。',
        stop: false,
        readOnly: true,
      };
    case 'too_large':
      return {
        title: '内容过大',
        message: '这次改动太大了，没有发送成功。',
        hint: '可以把内容分成几段编辑，保存后再继续补充。',
        stop: false,
      };
    case 'write_failed':
      return {
        title: '保存失败',
        message: '改动没有同步到服务器。',
        hint: '请检查网络后再试一次，内容仍保留在当前页面。',
        stop: false,
      };
    default:
      return {
        title: '无法打开这篇笔记',
        message: fallback || '服务器暂时没有返回内容。',
        hint: '请稍后再试，或联系分享者重新生成链接。',
        stop: false,
      };
  }
}

export function describeShareHttpFailure(status: number, body: unknown): ShareFailureCopy {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  const code = record && typeof record.error === 'string' ? record.error : undefined;
  const message = record && typeof record.message === 'string' ? record.message : undefined;
  if (!code && status === 401) return describeShareFailure('invalid_token');
  if (!code && status === 410) return describeShareFailure('share_expired');
  if (!code && status === 403) return describeShareFailure('read_only');
  return describeShareFailure(code, message || `服务器返回 ${status}，请稍后再试。`);
}

export type IncomingDecision = 'apply' | 'ignore';

export interface IncomingTextInput {
  kind: 'snapshot' | 'update' | 'ack';
  incoming: string;
  current: string;
  /** Text of the latest local update we put on the wire and not yet acked. */
  lastLocalSent: string | null;
  /** True while the user has unsent keystrokes waiting for the debounce. */
  typing: boolean;
}

/**
 * Decide whether an incoming text frame should replace the local document.
 *
 * * `ack` never replaces text: it only confirms what we sent. Applying it
 *   while the user has typed ahead would roll the caret back.
 * * `update` echoes our own send back; that echo (or any frame arriving while
 *   local keystrokes are still waiting to be sent) is ignored so typing is
 *   never interrupted. Otherwise a remote change is folded in.
 * * `snapshot` is the fresh state after a (re)connect. Local text that is
 *   still typing or unacknowledged is kept and resent by the caller; an
 *   untouched editor takes the server copy.
 */
export function decideIncomingText(input: IncomingTextInput): IncomingDecision {
  const { kind, incoming, current, lastLocalSent, typing } = input;
  if (kind === 'ack') return 'ignore';
  if (incoming === current) return 'ignore';
  if (kind === 'update') {
    if (typing) return 'ignore';
    if (lastLocalSent !== null && incoming === lastLocalSent) return 'ignore';
    return 'apply';
  }
  // snapshot
  if (typing) return 'ignore';
  if (lastLocalSent !== null && incoming !== current) return 'ignore';
  return 'apply';
}

export interface SharePermissionChange {
  canWrite: boolean;
  notice: string;
}

/** Copy for a `permission` frame from the share socket. */
export function describePermissionChange(permission: string): SharePermissionChange {
  const canWrite = permission === 'write';
  return {
    canWrite,
    notice: canWrite
      ? '分享者已允许编辑，现在可以修改内容。'
      : '分享者已把这个链接改为只读，你仍可以查看最新内容。',
  };
}

/** Label shown in the share page's top bar for the connection state. */
export function shareConnectionLabel(state: 'connecting' | 'connected' | 'reconnecting'): string {
  if (state === 'connected') return '已连接';
  if (state === 'connecting') return '正在连接…';
  return '连接已断开，正在重连…';
}

/** Editor state badge beside the connection label. */
export function shareModeLabel(canWrite: boolean): string {
  return canWrite ? '协同编辑' : '只读查看';
}

/**
 * A collaboration room whose transport is an in-memory handshake with an
 * empty presence list.
 *
 * It never touches the network; the editor only needs a `read` session to
 * lock its surface and toolbar (no typing, no block handles, native context
 * menu). Real-time text arrives over the share text socket instead.
 */
export function readonlyCollabRoom(docId: string): CollabRoomConfig {
  const displayName = '访客';
  return {
    docId,
    serverUrl: '',
    token: '',
    role: 'read',
    displayName,
    transportFactory: (_url, _token, hooks) => {
      const deliverWelcome = () => {
        hooks.onOpen();
        hooks.onMessage(
          encodeCollabMessage({
            kind: 'welcome',
            protocolVersion: COLLAB_VERSION,
            docId,
            epoch: 1,
            online: [],
            stateVector: new Uint8Array(),
          }),
        );
      };
      if (typeof queueMicrotask === 'function') queueMicrotask(deliverWelcome);
      else setTimeout(deliverWelcome, 0);
      return {
        send: () => {
          // The read-only room never writes document or presence frames.
        },
        close: () => {},
      };
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Live presence on the share socket                                          */
/* -------------------------------------------------------------------------- */

/** How long a peer stays visible without a fresh presence frame (ms). */
export const SHARE_PRESENCE_TTL_MS = 30_000;

/** One peer as carried by the share JSON presence messages. */
export interface SharePeer {
  clientId: number;
  noteUid: string;
  displayName: string;
  color: string;
  /** Editor positions from the wire (`null` = online but not placing a caret). */
  cursor: { anchor: number; head: number } | null;
  section: string;
  /** Optional device label broadcast by the server (not used in the top-bar label). */
  device?: string;
  atMs: number;
}

export interface PresenceCursorWire {
  anchor: number;
  head: number;
}

export interface PresenceFrameWire {
  type: 'presence' | 'presence-leave' | 'presence-snapshot';
  note_uid?: string;
  client_id?: number;
  name?: string;
  color?: string;
  cursor?: PresenceCursorWire | null;
  section?: string;
  device?: string;
  at_ms?: number;
  peers?: unknown[];
}

function wireString(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return [...value].slice(0, max).join('');
}

function wireCursor(value: unknown): { anchor: number; head: number } | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const anchor = Number(record.anchor);
  const head = Number(record.head);
  if (!Number.isFinite(anchor) || !Number.isFinite(head)) return null;
  return { anchor, head };
}

/** Parse one wire peer object (`presence` frame or a snapshot entry). */
export function parseSharePeer(raw: unknown, nowMs: number): SharePeer | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const clientId = Number(record.client_id ?? record.clientId);
  if (!Number.isSafeInteger(clientId) || clientId === 0) return null;
  const atMs = Number(record.at_ms ?? record.atMs);
  const device = wireString(record.device, 80).trim();
  const peer: SharePeer = {
    clientId,
    noteUid: wireString(record.note_uid ?? record.noteUid, 128),
    displayName: wireString(record.name ?? record.display_name, 64) || `访客 ${clientId}`,
    color: wireString(record.color, 32),
    cursor: wireCursor(record.cursor),
    section: wireString(record.section, 120),
    atMs: Number.isFinite(atMs) && atMs > 0 ? atMs : nowMs,
  };
  if (device) peer.device = device;
  return peer;
}

/**
 * Apply one presence frame to the peer list.
 *
 * * `presence` upserts the peer (dropping our own `clientId`);
 * * `presence-leave` removes the peer;
 * * `presence-snapshot` replaces the list with the server's online set,
 *   still dropping our own `clientId` and keeping only valid rows.
 *
 * Returns the next list; callers compare identity/contents for re-renders.
 */
export function applyPresenceFrame(
  peers: readonly SharePeer[],
  frame: PresenceFrameWire,
  selfClientId: number,
  nowMs: number,
): SharePeer[] {
  if (frame.type === 'presence-snapshot') {
    const next: SharePeer[] = [];
    for (const raw of Array.isArray(frame.peers) ? frame.peers : []) {
      const peer = parseSharePeer(raw, nowMs);
      if (peer && peer.clientId !== selfClientId && !next.some((item) => item.clientId === peer.clientId)) {
        next.push(peer);
      }
    }
    next.sort((a, b) => a.clientId - b.clientId);
    return next;
  }
  if (frame.type === 'presence-leave') {
    const clientId = Number(frame.client_id);
    if (!Number.isFinite(clientId)) return [...peers];
    return peers.filter((peer) => peer.clientId !== clientId);
  }
  if (frame.type === 'presence') {
    const peer = parseSharePeer(frame, nowMs);
    if (!peer || peer.clientId === selfClientId) return [...peers];
    const next = peers.filter((item) => item.clientId !== peer.clientId);
    next.push(peer);
    next.sort((a, b) => a.clientId - b.clientId);
    return next;
  }
  return [...peers];
}

/** Whether two peer lists have the same visible roster (ignores cursor/atMs). */
export function sameSharePeerRoster(
  a: readonly SharePeer[],
  b: readonly SharePeer[],
): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const x = a[index];
    const y = b[index];
    if (
      x.clientId !== y.clientId ||
      (x.displayName ?? '') !== (y.displayName ?? '') ||
      (x.color ?? '') !== (y.color ?? '')
    ) {
      return false;
    }
  }
  return true;
}

/** Drop peers whose last presence frame is older than the TTL. */
export function pruneSharePeers(
  peers: readonly SharePeer[],
  nowMs: number,
  ttlMs: number = SHARE_PRESENCE_TTL_MS,
): SharePeer[] {
  return peers.filter((peer) => nowMs - peer.atMs <= ttlMs);
}

/** Count label for the share top bar: `已连接 · 2 人正在编辑` style. */
export function sharePresenceLabel(peers: readonly SharePeer[]): string {
  if (peers.length === 0) return '';
  if (peers.length === 1) {
    const name = peers[0].displayName || '访客';
    return `${name} 也在编辑`;
  }
  if (peers.length === 2) {
    return `${peers[0].displayName}、${peers[1].displayName} 正在编辑`;
  }
  return `${peers[0].displayName} 等 ${peers.length} 人正在编辑`;
}

/** Names shown beside the count in the top bar (first two peers). */
export function sharePeerNames(peers: readonly SharePeer[]): string[] {
  return peers.slice(0, 2).map((peer) => peer.displayName || `访客 ${peer.clientId}`);
}

/**
 * Anonymous guest name for a share visitor, remembered per tab session.
 * Returns `访客-XXXX` with four random alphanumerics (crypto when available).
 */
export function shareGuestName(storage?: Pick<Storage, 'getItem' | 'setItem'> | null): string {
  const key = 'znotes.share.guestName';
  let store: Pick<Storage, 'getItem' | 'setItem'> | null = storage ?? null;
  if (store === undefined || store === null) {
    try {
      store = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
    } catch {
      store = null;
    }
  }
  if (store) {
    try {
      const existing = store.getItem(key);
      if (existing && existing.trim()) return existing;
    } catch {
      // Storage may be blocked; fall through to a fresh name.
    }
  }
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  const cryptoApi = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto;
  if (cryptoApi?.getRandomValues) {
    const bytes = new Uint8Array(4);
    cryptoApi.getRandomValues(bytes);
    for (const byte of bytes) suffix += alphabet[byte % alphabet.length];
  } else {
    for (let i = 0; i < 4; i += 1) suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  const name = `访客-${suffix}`;
  if (store) {
    try {
      store.setItem(key, name);
    } catch {
      // Non-fatal: the name still works for this connection.
    }
  }
  return name;
}

/** A random safe-integer client id for presence frames. */
export function shareClientId(): number {
  const cryptoApi = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto;
  const bytes = new Uint8Array(6);
  if (cryptoApi?.getRandomValues) cryptoApi.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  return (value % 0x001f_ffff_ffff_ffff) + 1;
}
