/**
 * Collaboration presentation logic (N32).
 *
 * Pure helpers only: no Svelte, no Tauri, no network. The wire codec
 * ({@link ./collabProtocol}) and the session client ({@link ./collabClient})
 * build on this module, and the components only render what it returns.
 *
 * The Rust model in `crates/znotes-sync/src/collab.rs` is the source of truth
 * for the palette, TTL and envelope version; this file mirrors those constants
 * so both sides agree byte-for-byte.
 */

/** What a collaborating session may do, derived from its share permission. */
export type CollabRole = 'read' | 'write';

/** Cursor / selection, anchored with opaque sticky-position bytes. */
export interface CursorPosition {
  anchor: Uint8Array;
  head: Uint8Array;
}

/** One live collaborator. Presence is ephemeral and never persisted. */
export interface Presence {
  docId: string;
  clientId: number;
  displayName: string;
  color: string;
  cursor: CursorPosition | null;
  /** Paragraph label shown by the server as "who is editing which part". */
  section: string;
  /** Optional device label broadcast by the server (e.g. `DESKTOP-X · Z-Notes · Windows`). */
  device?: string;
  atMs: number;
}

/**
 * One comment or reply. Mirrors the Rust `CommentRecord` the server stores and
 * broadcasts (N87): the client replica is a mirror of that authoritative list,
 * never a local CRDT.
 */
export interface Comment {
  id: string;
  parentId: string | null;
  anchor: Uint8Array;
  /** Paragraph label at the anchor, quoted in the panel as context. */
  section: string;
  body: string;
  author: string;
  createdAtMs: number;
  updatedAtMs: number;
  resolved: boolean;
  deleted: boolean;
}

/** A root comment plus its replies in creation order. */
export interface CommentThread {
  root: Comment;
  replies: Comment[];
}

/** Collaboration envelope version (mirrors Rust `COLLAB_VERSION`). */
export const COLLAB_VERSION = 1;

/** How long presence without a heartbeat stays visible (mirrors Rust). */
export const PRESENCE_TTL_MS = 30_000;

/** Palette shared with the Rust core. */
export const CURSOR_COLORS: readonly string[] = [
  '#e5484d',
  '#f76b15',
  '#ffb224',
  '#46a758',
  '#12a594',
  '#0091ff',
  '#6e56cf',
  '#d6409f',
];

/** Maximum accepted display name length (mirrors Rust). */
export const MAX_DISPLAY_NAME = 64;
/** Maximum accepted section label length. */
export const MAX_SECTION_LABEL = 120;
/** Maximum accepted device label length. */
export const MAX_DEVICE_LABEL = 80;
/** Maximum accepted comment body length. */
export const MAX_COMMENT_BODY = 10_000;

const MASK64 = (1n << 64n) - 1n;

/** splitmix64 finaliser; must match `collab::cursor_color` in Rust. */
function mix64(value: bigint): bigint {
  let x = (value + 0x9e3779b97f4a7c15n) & MASK64;
  x = ((x ^ (x >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
  x = ((x ^ (x >> 27n)) * 0x94d049bb133111ebn) & MASK64;
  return (x ^ (x >> 31n)) & MASK64;
}

/**
 * Deterministic cursor colour for a client id.
 *
 * Accepts `bigint` as well as `number` because a CRDT client id is 64-bit; a
 * JavaScript number is only exact up to 2^53-1, so callers that keep the full
 * id should pass a bigint.
 */
export function cursorColor(clientId: bigint | number): string {
  const id = typeof clientId === 'bigint' ? clientId : BigInt(Math.trunc(clientId));
  const index = Number(mix64(id < 0n ? -id : id) % BigInt(CURSOR_COLORS.length));
  return CURSOR_COLORS[index];
}

/** Clamp a string to `max` code points. */
export function clampChars(value: string, max: number): string {
  return Array.from(value).slice(0, max).join('');
}

/**
 * Normalise a presence row. The server owns the colour: a value from the
 * shared palette is kept as-is, because a 64-bit client id may exceed the
 * precision of a JavaScript number and a local re-derivation could disagree.
 * Locally constructed rows fall back to {@link cursorColor}.
 */
export function normalizePresence(presence: Presence, nowMs: number): Presence {
  const device =
    typeof presence.device === 'string' && presence.device.trim() !== ''
      ? clampChars(presence.device.trim(), MAX_DEVICE_LABEL)
      : undefined;
  const normalized: Presence = {
    ...presence,
    color: CURSOR_COLORS.includes(presence.color)
      ? presence.color
      : cursorColor(presence.clientId),
    displayName: clampChars(presence.displayName, MAX_DISPLAY_NAME),
    section: clampChars(presence.section, MAX_SECTION_LABEL),
    atMs: nowMs,
  };
  if (device === undefined) delete normalized.device;
  else normalized.device = device;
  return normalized;
}

/** Upsert one collaborator, excluding ourselves. */
export function upsertPresence(
  list: readonly Presence[],
  presence: Presence,
  selfClientId: number,
  nowMs: number,
): Presence[] {
  const incoming = normalizePresence(presence, nowMs);
  const next = list.filter(
    (item) => item.clientId !== incoming.clientId && item.clientId !== selfClientId,
  );
  if (incoming.clientId !== selfClientId) next.push(incoming);
  next.sort((a, b) => a.clientId - b.clientId);
  return next;
}

/** Drop collaborators whose last heartbeat is older than `ttlMs`. */
export function prunePresence(
  list: readonly Presence[],
  nowMs: number,
  ttlMs: number = PRESENCE_TTL_MS,
): Presence[] {
  return list
    .filter((presence) => nowMs - presence.atMs <= ttlMs)
    .sort((a, b) => a.clientId - b.clientId);
}

/**
 * After `Welcome`, the server's list is authoritative: anyone missing from it
 * is gone. Our own row is filtered out.
 */
export function mergePresence(
  _local: readonly Presence[],
  welcome: readonly Presence[],
  selfClientId: number,
): Presence[] {
  return welcome
    .filter((presence) => presence.clientId !== selfClientId)
    .map((presence) => normalizePresence(presence, presence.atMs))
    .sort((a, b) => a.clientId - b.clientId);
}

/** Drop a departing collaborator. */
export function removePresence(list: readonly Presence[], clientId: number): Presence[] {
  return list.filter((presence) => presence.clientId !== clientId);
}

/** Short label for the paragraph containing a UTF-16 `index`. */
export function sectionLabel(text: string, index: number): string {
  const target = Math.max(0, Math.trunc(index));
  let offset = 0;
  for (const line of text.split('\n')) {
    const length = Array.from(line).length;
    if (offset + length >= target) {
      const label = line.trim();
      return label ? clampChars(label, 24) : '正文';
    }
    offset += length + 1;
  }
  return '正文';
}

/** Whether a role may send document updates (and therefore comments). */
export function canWrite(role: CollabRole): boolean {
  return role === 'write';
}

/**
 * Whether the current session is the author of a comment (N89).
 *
 * The server is the real gate: it keeps a private identity key per comment and
 * rejects a resolve/delete from anyone but that author. This helper only
 * decides which entries the panel offers, and it compares the name the server
 * broadcasts as `author` (an account's email, a share guest's registered
 * display name, or the administrator label) with this session's own display
 * name. An empty session name matches nothing, so a session without a usable
 * identity sees no edit entries at all.
 */
export function isOwnComment(comment: Pick<Comment, 'author'>, selfAuthor: string): boolean {
  const name = selfAuthor.trim();
  return name.length > 0 && comment.author === name;
}

/** Human label for a role. */
export function roleLabel(role: CollabRole): string {
  return role === 'write' ? '可编辑' : '只读';
}

/**
 * Validate a proposed comment locally, matching the server limits. Returns a
 * user-facing message, or `null` when it is acceptable.
 */
export function validateComment(body: string): string | null {
  const length = Array.from(body.trim()).length;
  if (length === 0) return '写点什么再发送';
  if (length > MAX_COMMENT_BODY) return `评论不能超过 ${MAX_COMMENT_BODY} 字`;
  return null;
}

/** Group visible comments into root threads with their replies. */
export function buildThreads(comments: readonly Comment[]): CommentThread[] {
  const visible = comments.filter((comment) => !comment.deleted);
  const roots = visible
    .filter((comment) => comment.parentId === null)
    .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
  return roots.map((root) => ({
    root,
    replies: visible
      .filter((comment) => comment.parentId === root.id)
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id)),
  }));
}

/** Resolved / unresolved split, for the sidebar counter. */
export function threadCounts(threads: readonly CommentThread[]): {
  open: number;
  resolved: number;
} {
  let open = 0;
  let resolved = 0;
  for (const thread of threads) {
    if (thread.root.resolved) resolved += 1;
    else open += 1;
  }
  return { open, resolved };
}

/** One-line presence summary for the status bar. */
export function presenceSummary(presence: readonly Presence[]): string {
  if (presence.length === 0) return '仅你在线';
  const names = presence.map((item) => item.displayName || `用户 ${item.clientId}`);
  if (names.length <= 2) return `${names.join('、')} 也在编辑`;
  return `${names.slice(0, 2).join('、')} 等 ${names.length} 人在编辑`;
}

/** What a reconnecting client must do after `Welcome` (mirrors Rust). */
export interface ReconnectPlan {
  stateVector: Uint8Array;
  dropPresence: boolean;
}

/** Decide whether cached remote cursors are still valid after a reconnect. */
export function planReconnect(
  localStateVector: Uint8Array,
  lastEpoch: number | null,
  serverEpoch: number,
): ReconnectPlan {
  return {
    stateVector: localStateVector,
    dropPresence: lastEpoch !== serverEpoch,
  };
}

/** Status of one collaboration session, aligned with the N30 sync states. */
export type CollabState = 'idle' | 'connecting' | 'syncing' | 'online' | 'offline' | 'error';

/** Human label for the session state. */
export function collabStateLabel(state: CollabState): string {
  switch (state) {
    case 'idle':
      return '未连接协作';
    case 'connecting':
      return '正在连接协作…';
    case 'syncing':
      return '正在同步协作状态…';
    case 'online':
      return '协作中';
    case 'offline':
      return '协作已断开，正在重试';
    case 'error':
      return '协作连接失败';
  }
}