/**
 * Account-wide "which note is this device viewing" presence
 * (`/api/web/vault` JSON WebSocket).
 *
 * Separate from the per-note cursor room (`PresenceSession`): every signed-in
 * device keeps one lightweight watcher connection open for the whole session,
 * even while no note is open. The browser view uses it to frame the rows of
 * notes other devices (of the same account) are viewing, and to aggregate them
 * onto collapsed folders.
 *
 * Wire format (see `apps/server/src/presence.rs`):
 *
 * * client → server: `{"type":"note-location","note_uid":"<uid>"|null}`
 *   (also acts as the 8 s heartbeat) and `{"type":"note-location-leave"}` on
 *   dispose;
 * * server → watcher on its first report:
 *   `{"type":"note-locations","self_client_id":<own>,"peers":[{client_id,note_uid,name,device,color,at_ms},…]}`
 *   (other watchers of the same account with a non-null note, sorted by id);
 * * server → other watchers of the account:
 *   `{"type":"note-location","client_id":<id>,"note_uid":"<uid>"|null,"name","device","color","at_ms"}`
 *   (`note_uid: null` means that peer closed its note) and
 *   `{"type":"note-location-leave","client_id":<id>}` on leave/disconnect/TTL.
 *
 * The server owns the identity (account email, device label, palette colour
 * from the shared `client_id` space) and ignores any client-sent identity.
 * Only `note-location*` frames are handled here; the vault snapshot / update /
 * `note-text` / `ping` frames on the same socket are ignored, so this session
 * can safely share the endpoint with the vault sync socket.
 */

import {
  MAX_DEVICE_LABEL,
  MAX_DISPLAY_NAME,
  PRESENCE_TTL_MS,
  clampChars,
  cursorColor,
} from './collabModel';
import type {
  CollabRoomTransport,
  CollabRoomTransportHooks,
} from './collabSession';
import {
  PRESENCE_RECONNECT_BASE_MS,
  PRESENCE_RECONNECT_MAX_MS,
  PRESENCE_RECONNECT_STEP_MS,
  presenceSocketUrl,
  websocketTransport,
} from './presenceClient';

/** How often a connected watcher re-announces its current note. */
export const NOTE_PRESENCE_HEARTBEAT_MS = 8_000;
/** How often stale peers are pruned locally. */
export const NOTE_PRESENCE_PRUNE_INTERVAL_MS = 5_000;
/** Maximum accepted length of a snapshot note uid. */
export const MAX_NOTE_UID_CHARS = 120;

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** One other device of the same account that is viewing a note. */
export interface NotePresencePeer {
  clientId: number;
  /** Vault snapshot uid of the note that device has open. */
  noteUid: string;
  /** Account display name (the account email), server-assigned. */
  name: string;
  /** Server-resolved device label (e.g. `DESKTOP-X · Z-Notes · Windows`). */
  device?: string;
  /** Six-digit hex from the shared cursor palette. */
  color: string;
  /** Local receipt time (ms), used for TTL pruning. */
  atMs: number;
}

export interface NotePresenceConfig {
  serverUrl: string;
  token: string;
  /** Transport override (tests inject a fake socket). */
  transportFactory?: (
    url: string,
    token: string,
    hooks: CollabRoomTransportHooks,
  ) => CollabRoomTransport;
  now?: () => number;
  /** Heartbeat interval; 0 disables it (tests). */
  heartbeatMs?: number;
  autoReconnect?: boolean;
  /** Peer time-to-live (default 30 s, mirrors the server). */
  ttlMs?: number;
}

function safeClientId(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.trunc(value);
}

function colorFor(value: unknown, clientId: number): string {
  if (typeof value === 'string' && HEX_COLOR.test(value.trim())) return value.trim();
  return cursorColor(clientId);
}

function normalizeNoteUid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return clampChars(trimmed, MAX_NOTE_UID_CHARS);
}

interface IncomingPeer {
  client_id?: unknown;
  note_uid?: unknown;
  name?: unknown;
  device?: unknown;
  color?: unknown;
}

interface IncomingFrame extends IncomingPeer {
  type?: unknown;
  self_client_id?: unknown;
  peers?: unknown;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
}

/**
 * One account-wide note-location watcher connection.
 *
 * Mirrors `PresenceSession`'s reconnect / heartbeat / prune behaviour but is
 * independent of any open note: `setActiveNote` may be called before or after
 * `connect()` and is sent immediately once the socket is open.
 */
export class NotePresenceSession {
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
  private selfIdValue: number | null = null;
  private activeNoteUid: string | null = null;
  private peerList: NotePresencePeer[] = [];
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;

  constructor(config: NotePresenceConfig) {
    this.serverUrl = config.serverUrl;
    this.token = config.token;
    this.transportFactory = config.transportFactory ?? websocketTransport;
    this.now = config.now ?? (() => Date.now());
    this.heartbeatMs = config.heartbeatMs ?? NOTE_PRESENCE_HEARTBEAT_MS;
    this.autoReconnect = config.autoReconnect ?? true;
    this.ttlMs = config.ttlMs ?? PRESENCE_TTL_MS;
  }

  /** Server-assigned connection id, known once the first snapshot arrives. */
  get selfClientId(): number | null {
    return this.selfIdValue;
  }

  /** The note this connection currently reports (null = no note open). */
  get activeNote(): string | null {
    return this.activeNoteUid;
  }

  get connected(): boolean {
    return this.open;
  }

  /** Other devices of the same account that are viewing a note. */
  getPeers(): NotePresencePeer[] {
    return this.peerList.slice();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  connect(): void {
    if (this.disposed) return;
    this.teardownTransport();
    this.clearReconnectTimer();
    this.open = false;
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
    } catch {
      this.transport = null;
      this.scheduleReconnect();
      return;
    }
    if (closedDuringFactory) {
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
    this.selfIdValue = null;
    this.peerList = [];
    this.notify();
  }

  /** Leave the watcher set and release every timer. Safe to call twice. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.open && this.transport) {
      try {
        this.transport.send(JSON.stringify({ type: 'note-location-leave' }));
      } catch {
        // A dying socket cannot be told; the server TTL removes us.
      }
    }
    this.teardownTransport();
    this.clearReconnectTimer();
    this.stopTimers();
    this.open = false;
    this.selfIdValue = null;
    this.peerList = [];
    this.listeners.clear();
  }

  /**
   * Report the note currently visible in this device's editor (`null` when no
   * note is open). No-op when the note did not change; otherwise sent at once
   * if connected, or on the next open.
   */
  setActiveNote(uid: string | null): void {
    if (this.disposed) return;
    const next = normalizeNoteUid(uid);
    if (next === this.activeNoteUid) return;
    this.activeNoteUid = next;
    if (this.open) this.sendLocationNow();
  }

  /* ---- internals ---------------------------------------------------- */

  private handleOpen(): void {
    if (!this.transport || this.open || this.disposed) return;
    this.open = true;
    this.reconnectAttempt = 0;
    this.startTimers();
    // The server answers this first report with the `note-locations` roster.
    this.sendLocationNow();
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
    switch (frame.type) {
      case 'note-locations':
        this.applySnapshot(frame);
        break;
      case 'note-location':
        this.applyLocation(frame);
        break;
      case 'note-location-leave':
        this.applyLeave(frame);
        break;
      default:
        // Vault snapshot / update / note-text / ping / pong / ack / error:
        // not our channel.
        break;
    }
  }

  private toPeer(raw: IncomingPeer, nowMs: number): NotePresencePeer | null {
    const id = safeClientId(raw?.client_id);
    const noteUid = normalizeNoteUid(raw?.note_uid);
    if (id === null || noteUid === null) return null;
    const name =
      typeof raw.name === 'string' && raw.name.trim() !== ''
        ? clampChars(raw.name.trim(), MAX_DISPLAY_NAME)
        : `用户 ${id}`;
    const device =
      typeof raw.device === 'string' && raw.device.trim() !== ''
        ? clampChars(raw.device.trim(), MAX_DEVICE_LABEL)
        : undefined;
    const peer: NotePresencePeer = {
      clientId: id,
      noteUid,
      name,
      color: colorFor(raw.color, id),
      atMs: nowMs,
    };
    if (device !== undefined) peer.device = device;
    return peer;
  }

  private samePeerContent(a: readonly NotePresencePeer[], b: readonly NotePresencePeer[]): boolean {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      const x = a[index];
      const y = b[index];
      if (
        x.clientId !== y.clientId ||
        x.noteUid !== y.noteUid ||
        x.name !== y.name ||
        x.color !== y.color ||
        (x.device ?? '') !== (y.device ?? '')
      ) {
        return false;
      }
    }
    return true;
  }

  private applySnapshot(frame: IncomingFrame): void {
    const own = safeClientId(frame.self_client_id);
    if (own !== null) this.selfIdValue = own;
    const nowMs = this.now();
    const raw = Array.isArray(frame.peers) ? (frame.peers as IncomingPeer[]) : [];
    const next: NotePresencePeer[] = [];
    for (const item of raw) {
      const peer = this.toPeer(item, nowMs);
      if (!peer || peer.clientId === this.selfIdValue) continue;
      next.push(peer);
    }
    next.sort((a, b) => a.clientId - b.clientId);
    const changed = !this.samePeerContent(this.peerList, next);
    this.peerList = next;
    if (changed) this.notify();
  }

  private applyLocation(frame: IncomingFrame): void {
    const id = safeClientId(frame.client_id);
    if (id === null || id === this.selfIdValue) return;
    const noteUid = normalizeNoteUid(frame.note_uid);
    if (noteUid === null) {
      // The peer closed its note: drop its marker (still a live watcher, so
      // no leave frame is needed).
      const next = this.peerList.filter((peer) => peer.clientId !== id);
      if (next.length === this.peerList.length) return;
      this.peerList = next;
      this.notify();
      return;
    }
    const incoming = this.toPeer({ ...frame, note_uid: noteUid }, this.now());
    if (!incoming) return;
    const next = this.peerList.filter((peer) => peer.clientId !== id);
    next.push(incoming);
    next.sort((a, b) => a.clientId - b.clientId);
    const changed = !this.samePeerContent(this.peerList, next);
    // Heartbeats refresh atMs (for TTL pruning) without changing the roster;
    // do not wake subscribers for those.
    this.peerList = next;
    if (changed) this.notify();
  }

  private applyLeave(frame: IncomingFrame): void {
    const id = safeClientId(frame.client_id);
    if (id === null || id === this.selfIdValue) return;
    const next = this.peerList.filter((peer) => peer.clientId !== id);
    if (next.length === this.peerList.length) return;
    this.peerList = next;
    this.notify();
  }

  private handleClose(_reason: string): void {
    if (this.disposed) return;
    this.open = false;
    this.transport = null;
    this.stopTimers();
    this.selfIdValue = null;
    if (this.peerList.length > 0) {
      this.peerList = [];
      this.notify();
    }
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
        if (this.open) this.sendLocationNow();
      }, this.heartbeatMs);
      unrefTimer(this.heartbeatTimer);
    }
    if (this.pruneTimer === null) {
      this.pruneTimer = setInterval(() => this.prune(), NOTE_PRESENCE_PRUNE_INTERVAL_MS);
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
  }

  private prune(): void {
    if (this.disposed) return;
    const nowMs = this.now();
    const next = this.peerList.filter((peer) => nowMs - peer.atMs <= this.ttlMs);
    if (next.length === this.peerList.length) return;
    this.peerList = next;
    this.notify();
  }

  private sendLocationNow(): void {
    if (!this.transport || !this.open) return;
    try {
      this.transport.send(
        JSON.stringify({ type: 'note-location', note_uid: this.activeNoteUid }),
      );
    } catch {
      // A failing send surfaces through the socket's close callback.
    }
  }
}

/** Open the account-wide note-location watcher for `config`. */
export function createNotePresenceSession(config: NotePresenceConfig): NotePresenceSession {
  return new NotePresenceSession(config);
}
