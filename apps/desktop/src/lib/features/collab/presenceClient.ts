/**
 * Lightweight JSON online-presence room (`/api/web/vault` WebSocket).
 *
 * Used by signed-in accounts in whole-vault sync mode: presence and remote
 * cursors travel as plain JSON on the vault socket, which also carries vault
 * `snapshot` / `update` / `ping` frames (ignored here). Unlike the postcard
 * `/collab` room there are no document updates and no comments; this session
 * only mirrors who is online and where their cursor / selection sits.
 *
 * Wire format (agreed with the server):
 *
 * * client → server: `{"type":"presence","note_uid","client_id","cursor":{anchor,head}|null,"section","name"}`
 *   and `{"type":"presence-leave"}`;
 * * server → client: one `presence` frame per update (`client_id`, `name`,
 *   `color`, `cursor`, `section`, `at_ms`), a `presence-leave` frame, and after
 *   entering the room a `presence-snapshot` whose `peers` replace the roster
 *   (its own `client_id` field names this connection, so echoes of ourselves
 *   are filtered out).
 */

import {
  MAX_DEVICE_LABEL,
  MAX_DISPLAY_NAME,
  MAX_SECTION_LABEL,
  PRESENCE_TTL_MS,
  clampChars,
  cursorColor,
  removePresence,
  type CollabRole,
  type CollabState,
  type CursorPosition,
  type Presence,
} from './collabModel';
import type {
  CollabRoomConfig,
  CollabRoomTransport,
  CollabRoomTransportHooks,
  CollabSnapshot,
} from './collabSession';
import { randomCollabClientId } from './collabClient';
import {
  decodeCursor,
  decodePosition,
  encodePosition,
  mapCursor,
  type PositionMapper,
} from './cursorAnchor';

/** How often a connected room re-announces its own presence. */
export const PRESENCE_HEARTBEAT_MS_JSON = 8_000;
/** Minimum gap between two outgoing presence frames (leading + trailing). */
export const PRESENCE_SEND_GAP_MS = 50;
/** Reconnect backoff: 1 s, 3 s, 5 s, … capped at 10 s. */
export const PRESENCE_RECONNECT_BASE_MS = 1_000;
export const PRESENCE_RECONNECT_STEP_MS = 2_000;
export const PRESENCE_RECONNECT_MAX_MS = 10_000;
/** How often stale peers are pruned locally. */
export const PRESENCE_PRUNE_INTERVAL_MS = 5_000;

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** WebSocket URL for the vault/presence socket of `serverUrl`. */
export function presenceSocketUrl(serverUrl: string, token: string): string {
  const trimmed = serverUrl.trim().replace(/\/+$/, '');
  const schemeMapped = trimmed
    .replace(/^http:/i, 'ws:')
    .replace(/^https:/i, 'wss:');
  const base = /\/api\/web\/vault$/.test(schemeMapped)
    ? schemeMapped
    : `${schemeMapped}/api/web/vault`;
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}token=${encodeURIComponent(token)}`;
}

/** Default transport over the browser `WebSocket` (text frames). */
export function websocketTransport(
  url: string,
  _token: string,
  hooks: CollabRoomTransportHooks,
): CollabRoomTransport {
  const Impl = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  if (!Impl) throw new Error('当前环境没有 WebSocket');
  const socket = new Impl(url);
  socket.onopen = () => hooks.onOpen();
  socket.onmessage = (event: MessageEvent) => {
    const data = event.data;
    if (typeof data === 'string') hooks.onMessage(data);
  };
  socket.onclose = (event: CloseEvent) => hooks.onClose(event.reason || 'socket closed');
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
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function safeClientId(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.trunc(value);
}

function colorFor(value: unknown, clientId: number): string {
  if (typeof value === 'string' && HEX_COLOR.test(value.trim())) return value.trim();
  return cursorColor(clientId);
}

interface IncomingPeer {
  client_id?: unknown;
  name?: unknown;
  color?: unknown;
  cursor?: unknown;
  section?: unknown;
  device?: unknown;
}

interface IncomingFrame {
  type?: unknown;
  note_uid?: unknown;
  client_id?: unknown;
  name?: unknown;
  color?: unknown;
  cursor?: unknown;
  section?: unknown;
  device?: unknown;
  peers?: unknown;
}

type PresenceRoom = 'connecting' | 'online' | 'offline';

/** Extra knobs the presence session reads from the shared room config. */
export interface PresenceSessionOptions {
  /** Presence time-to-live before a silent peer is dropped (default 30 s). */
  ttlMs?: number;
}

export class PresenceSession {
  /** The online room never carries comments. */
  readonly presenceOnly = true;
  readonly supportsComments = false;
  readonly role: CollabRole;
  private readonly noteUid: string;
  private readonly displayNameValue: string;
  private readonly deviceValue: string | undefined;
  private readonly serverUrl: string;
  private readonly token: string;
  private readonly transportFactory: (
    url: string,
    token: string,
    hooks: CollabRoomTransportHooks,
  ) => CollabRoomTransport;
  private readonly now: () => number;
  private readonly heartbeatMs: number;
  private readonly autoReconnect: boolean;
  private readonly ttlMs: number;
  private readonly listeners = new Set<() => void>();

  private transport: CollabRoomTransport | null = null;
  private open = false;
  private disposed = false;
  private stateValue: PresenceRoom = 'connecting';
  private errorValue: string | null = null;
  private lastSyncedAtValue: number | null = null;
  private selfIdValue: number;
  private peers: Presence[] = [];
  private lastCursor: CursorPosition | null = null;
  private lastSection = '';
  private lastSentAt = -Infinity;
  private sendTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  constructor(config: CollabRoomConfig, options: PresenceSessionOptions = {}) {
    this.role = config.role;
    this.noteUid = config.noteUid ?? config.docId;
    this.serverUrl = config.serverUrl;
    this.token = config.token;
    this.displayNameValue = config.displayName;
    const ownDevice =
      typeof config.device === 'string' && config.device.trim() !== ''
        ? clampChars(config.device.trim(), MAX_DEVICE_LABEL)
        : undefined;
    this.deviceValue = ownDevice;
    this.selfIdValue = config.clientId ?? randomCollabClientId();
    this.now = config.now ?? (() => Date.now());
    this.heartbeatMs = config.heartbeatMs ?? PRESENCE_HEARTBEAT_MS_JSON;
    this.autoReconnect = config.autoReconnect ?? true;
    this.ttlMs = options.ttlMs ?? PRESENCE_TTL_MS;
    this.transportFactory = config.transportFactory ?? websocketTransport;
  }

  get clientId(): number {
    return this.selfIdValue;
  }

  get displayName(): string {
    return this.displayNameValue;
  }

  get state(): CollabState {
    return this.stateValue;
  }

  get snapshot(): CollabSnapshot {
    return {
      state: this.stateValue,
      presence: this.peers.slice(),
      comments: [],
      threads: [],
      pendingCount: 0,
      lastSyncedAt: this.lastSyncedAtValue,
      lastError: this.errorValue,
      role: this.role,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private setState(state: PresenceRoom, error: string | null = null): void {
    if (this.stateValue === state && this.errorValue === error) return;
    this.stateValue = state;
    this.errorValue = error;
    this.notify();
  }

  connect(): void {
    if (this.disposed) return;
    this.teardownTransport();
    this.clearReconnectTimer();
    this.open = false;
    this.setState('connecting');
    const url = presenceSocketUrl(this.serverUrl, this.token);
    let openedDuringFactory = false;
    let closedDuringFactory = false;
    const hooks: CollabRoomTransportHooks = {
      onOpen: () => {
        openedDuringFactory = true;
        this.handleOpen();
      },
      onMessage: (data: unknown) => this.handleMessage(data),
      onClose: (reason: string) => {
        closedDuringFactory = true;
        this.handleClose(reason);
      },
    };
    let created: CollabRoomTransport;
    try {
      created = this.transportFactory(url, this.token, hooks);
    } catch (error) {
      this.transport = null;
      this.setState('offline', error instanceof Error ? error.message : String(error));
      this.scheduleReconnect();
      return;
    }
    if (closedDuringFactory) {
      // The connection failed before the factory even returned: drop it.
      try {
        created.close();
      } catch {
        // Already closed.
      }
      return;
    }
    this.transport = created;
    if (openedDuringFactory && !this.open) this.handleOpen();
  }

  reconnect(): void {
    if (this.disposed) return;
    this.reconnectAttempt = 0;
    this.connect();
  }

  disconnect(): void {
    this.teardownTransport();
    this.clearReconnectTimer();
    this.stopTimers();
    this.open = false;
    this.peers = [];
    this.stateValue = 'offline';
    this.errorValue = null;
    this.notify();
  }

  /** Leave the room and release every timer. Safe to call more than once. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.open && this.transport) {
      try {
        this.transport.send(JSON.stringify({ type: 'presence-leave' }));
      } catch {
        // A dying socket cannot be told; the server TTL removes us.
      }
    }
    this.teardownTransport();
    this.clearReconnectTimer();
    this.stopTimers();
    this.open = false;
    this.peers = [];
    this.stateValue = 'offline';
    this.errorValue = null;
    this.listeners.clear();
  }

  /** Broadcast the local caret/selection. Coalesced to one frame per 50 ms. */
  sendSelection(cursor: CursorPosition | null, section: string): void {
    this.lastCursor = cursor;
    this.lastSection = section;
    this.scheduleSend();
  }

  /**
   * Re-anchor every cached remote cursor after a local edit, exactly like
   * `CollabSession.applyLocalMapping`.
   */
  applyLocalMapping(map: PositionMapper): void {
    let changed = false;
    const next = this.peers.map((peer) => {
      if (!peer.cursor) return peer;
      const mapped = mapCursor(peer.cursor, map);
      const before = decodeCursor(peer.cursor);
      const after = decodeCursor(mapped);
      if (
        before &&
        after &&
        before.anchor === after.anchor &&
        before.head === after.head
      ) {
        return peer;
      }
      changed = true;
      return { ...peer, cursor: mapped };
    });
    if (!changed) return;
    this.peers = next;
    this.notify();
  }

  /* ---- comment surface: the online presence room has no comments ---- */

  addComment(): null {
    return null;
  }

  reply(): null {
    return null;
  }

  resolve(): boolean {
    return false;
  }

  deleteComment(): boolean {
    return false;
  }

  /* ---- internals ---------------------------------------------------- */

  private handleOpen(): void {
    // A fake transport may report OPEN from inside its factory call, before
    // `this.transport` is assigned; the post-assignment call finishes the open.
    if (!this.transport || this.open || this.disposed) return;
    this.open = true;
    this.reconnectAttempt = 0;
    this.lastSentAt = -Infinity;
    this.lastSyncedAtValue = this.now();
    this.setState('online', null);
    this.startTimers();
    this.sendPresenceNow();
  }

  private handleMessage(data: unknown): void {
    if (this.disposed) return;
    let frame: IncomingFrame;
    try {
      const text = typeof data === 'string' ? data : '';
      if (!text) return;
      frame = JSON.parse(text) as IncomingFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;
    const uid = typeof frame.note_uid === 'string' ? frame.note_uid : null;
    if (uid !== null && uid !== this.noteUid) return;
    switch (frame.type) {
      case 'presence':
        this.applyPresence(frame);
        break;
      case 'presence-leave': {
        const id = safeClientId(frame.client_id);
        if (id === null || id === this.selfIdValue) return;
        const next = removePresence(this.peers, id);
        if (next.length === this.peers.length) return;
        this.peers = next;
        this.notify();
        break;
      }
      case 'presence-snapshot':
        this.applySnapshot(frame);
        break;
      default:
        // Vault snapshot / update / ping / pong / ack frames: ignored.
        break;
    }
  }

  private applySnapshot(frame: IncomingFrame): void {
    // The snapshot names this connection; use it to filter our own echoes.
    const own = safeClientId(frame.client_id);
    if (own !== null) this.selfIdValue = own;
    const nowMs = this.now();
    const peers = Array.isArray(frame.peers) ? (frame.peers as IncomingPeer[]) : [];
    const next: Presence[] = [];
    for (const raw of peers) {
      const id = safeClientId(raw?.client_id);
      if (id === null || id === this.selfIdValue) continue;
      next.push(this.toPresence(raw, nowMs));
    }
    next.sort((a, b) => a.clientId - b.clientId);
    this.peers = next;
    this.lastSyncedAtValue = nowMs;
    this.notify();
  }

  private applyPresence(frame: IncomingFrame): void {
    const id = safeClientId(frame.client_id);
    if (id === null || id === this.selfIdValue) return;
    const nowMs = this.now();
    const incoming = this.toPresence(frame, nowMs);
    const next = this.peers.filter((peer) => peer.clientId !== id);
    next.push(incoming);
    next.sort((a, b) => a.clientId - b.clientId);
    this.peers = next;
    this.notify();
  }

  private toPresence(raw: IncomingPeer, nowMs: number): Presence {
    const id = safeClientId(raw.client_id) ?? 0;
    const name =
      typeof raw.name === 'string' && raw.name.trim() !== ''
        ? clampChars(raw.name.trim(), MAX_DISPLAY_NAME)
        : `用户 ${id}`;
    const section = typeof raw.section === 'string' ? clampChars(raw.section, MAX_SECTION_LABEL) : '';
    const device =
      typeof raw.device === 'string' && raw.device.trim() !== ''
        ? clampChars(raw.device.trim(), MAX_DEVICE_LABEL)
        : undefined;
    const presence: Presence = {
      docId: this.noteUid,
      clientId: id,
      displayName: name,
      color: colorFor(raw.color, id),
      cursor: parseCursor(raw.cursor),
      section,
      // Local receipt time keeps TTL pruning independent of server clock skew.
      atMs: nowMs,
    };
    if (device !== undefined) presence.device = device;
    return presence;
  }

  private handleClose(reason: string): void {
    if (this.disposed) return;
    this.open = false;
    this.transport = null;
    this.stopTimers();
    this.lastSentAt = -Infinity;
    this.setState('offline', reason || null);
    this.scheduleReconnect();
  }

  private teardownTransport(): void {
    const transport = this.transport;
    this.transport = null;
    this.open = false;
    if (!transport) return;
    try {
      transport.close();
    } catch {
      // Already closed.
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || !this.autoReconnect || this.reconnectTimer !== null) return;
    const delay = Math.min(
      PRESENCE_RECONNECT_MAX_MS,
      PRESENCE_RECONNECT_BASE_MS + this.reconnectAttempt * PRESENCE_RECONNECT_STEP_MS,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed) return;
      this.connect();
    }, delay);
    unrefTimer(this.reconnectTimer);
  }

  private startTimers(): void {
    if (this.heartbeatMs > 0 && this.heartbeatTimer === null) {
      this.heartbeatTimer = setInterval(() => {
        if (this.open) this.sendPresenceNow();
      }, this.heartbeatMs);
      unrefTimer(this.heartbeatTimer);
    }
    if (this.pruneTimer === null) {
      this.pruneTimer = setInterval(() => this.prune(), PRESENCE_PRUNE_INTERVAL_MS);
      unrefTimer(this.pruneTimer);
    }
  }

  private stopTimers(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.sendTimer !== null) {
      clearTimeout(this.sendTimer);
      this.sendTimer = null;
    }
  }

  /** Drop peers whose last update is older than the TTL. */
  private prune(): void {
    if (this.disposed) return;
    const nowMs = this.now();
    const next = this.peers.filter((peer) => nowMs - peer.atMs <= this.ttlMs);
    if (next.length === this.peers.length) return;
    this.peers = next;
    this.notify();
  }

  private scheduleSend(): void {
    if (this.disposed || !this.open) return;
    const elapsed = this.now() - this.lastSentAt;
    if (elapsed >= PRESENCE_SEND_GAP_MS) {
      if (this.sendTimer !== null) {
        clearTimeout(this.sendTimer);
        this.sendTimer = null;
      }
      this.sendPresenceNow();
      return;
    }
    if (this.sendTimer !== null) return;
    const wait = Math.max(0, PRESENCE_SEND_GAP_MS - elapsed);
    this.sendTimer = setTimeout(() => {
      this.sendTimer = null;
      if (!this.disposed && this.open) this.sendPresenceNow();
    }, wait);
    unrefTimer(this.sendTimer);
  }

  private sendPresenceNow(): void {
    if (!this.transport || !this.open) return;
    const frame: Record<string, unknown> = {
      type: 'presence',
      note_uid: this.noteUid,
      client_id: this.selfIdValue,
      cursor: encodeWireCursor(this.lastCursor),
      section: clampChars(this.lastSection, MAX_SECTION_LABEL),
      name: this.displayNameValue,
    };
    const ownDevice = this.deviceValue;
    if (ownDevice) frame.device = ownDevice;
    this.lastSentAt = this.now();
    try {
      this.transport.send(JSON.stringify(frame));
    } catch {
      // A failing send surfaces through the socket's close callback.
    }
  }
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
}

/** Encode the local cursor as wire integers (`{anchor, head}`), or null. */
export function encodeWireCursor(cursor: CursorPosition | null): { anchor: number; head: number } | null {
  if (!cursor) return null;
  const anchor = decodePosition(cursor.anchor);
  const head = decodePosition(cursor.head);
  if (anchor === null || head === null) return null;
  return { anchor, head };
}

/** Decode a wire cursor (`{anchor, head}` integers) into `CursorPosition`. */
export function parseCursor(value: unknown): CursorPosition | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { anchor?: unknown; head?: unknown };
  const anchor = finiteNumber(raw.anchor);
  const head = finiteNumber(raw.head);
  if (anchor === null || head === null) return null;
  return {
    anchor: encodePosition(Math.trunc(anchor)),
    head: encodePosition(Math.trunc(head)),
  };
}

/** Open the lightweight online-presence room for `config`. */
export function createPresenceSession(
  config: CollabRoomConfig,
  options?: PresenceSessionOptions,
): PresenceSession {
  return new PresenceSession(config, options);
}
