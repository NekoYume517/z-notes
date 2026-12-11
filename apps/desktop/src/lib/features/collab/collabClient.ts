/**
 * Collaboration session client (N32).
 *
 * Owns the WebSocket connection state, the presence mirror and the comment
 * update outbox. Everything is injectable (transport factory and clock) so the
 * reconnect and read-only rules are unit-tested without a browser.
 *
 * Design notes:
 *
 * * Document updates (comment creation / replies / resolution are `yrs`
 *   updates) are queued in a FIFO outbox and sent as `CollabMessage::Commit`
 *   frames carrying a per-connection `updateId`. The server answers each one
 *   with a `CommitAck` naming that id, so an ack removes exactly the entry it
 *   confirms; a socket lost between two acks therefore replays only the
 *   unconfirmed entries. The update itself is an unmodified `SyncMessage`
 *   payload (`yrs` update bytes), so re-sending stays idempotent.
 * * `Welcome` is authoritative: remote cursors missing from it are gone.
 *   A new room epoch additionally tells the client its cached snapshot is
 *   stale, so presence is dropped before the fresh list is applied.
 * * A `read` role never puts an update on the wire, even while offline.
 */

import {
  PRESENCE_TTL_MS,
  canWrite,
  mergePresence,
  normalizePresence,
  planReconnect,
  prunePresence,
  removePresence,
  upsertPresence,
  type CollabRole,
  type CollabState,
  type CursorPosition,
  type Presence,
} from './collabModel';
import {
  decodeCollabMessage,
  encodeCollabMessage,
  joinMessage,
  type CollabMessage,
  type SyncMessage,
} from './collabProtocol';
import { COLLAB_VERSION } from './collabModel';

/** The transport surface the client needs; a WebSocket or a test double. */
export interface CollabTransport {
  send(bytes: Uint8Array): void;
  close(): void;
}

/** Callbacks a transport calls back into. */
export interface CollabTransportHooks {
  onMessage: (bytes: Uint8Array) => void;
  onClose: (reason: string) => void;
}

/** Build a transport for `url` with `token`. */
export type TransportFactory = (
  url: string,
  token: string,
  hooks: CollabTransportHooks,
) => CollabTransport;

/** Raised when a read-only session tries to send a document update. */
export class CollabReadOnlyError extends Error {
  constructor() {
    super('只读协作者不能修改内容');
    this.name = 'CollabReadOnlyError';
  }
}

/** Raised for protocol/session misuse. */
export class CollabProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CollabProtocolError';
  }
}

/** One queued comment update. */
export interface PendingUpdate {
  id: string;
  update: Uint8Array;
}

export interface CollabClientOptions {
  docId: string;
  clientId: number;
  displayName: string;
  role: CollabRole;
  serverUrl: string;
  token: string;
  /** Current local `yrs` state vector (v1 bytes). */
  stateVector: () => Uint8Array;
  /** Apply an incoming document update to the local document. */
  onUpdate: (update: Uint8Array) => void;
  transportFactory?: TransportFactory;
  now?: () => number;
  /** Reconnect automatically after an unexpected close (default true). */
  autoReconnect?: boolean;
  /** Delay before the automatic reconnect (default 2000 ms). */
  reconnectDelayMs?: number;
}

/** Convert a sync server base URL into the collaboration socket URL. */
export function collabSocketUrl(base: string): string {
  const trimmed = base.trim().replace(/\/+$/, '');
  if (/\/collab$/.test(trimmed)) return trimmed;
  if (/\/sync$/.test(trimmed)) return `${trimmed.slice(0, -'/sync'.length)}/collab`;
  return `${trimmed}/collab`;
}

function websocketTransport(
  url: string,
  token: string,
  hooks: CollabTransportHooks,
): CollabTransport {
  const WebSocketImpl = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  if (!WebSocketImpl) {
    throw new CollabProtocolError('当前环境没有 WebSocket');
  }
  const separator = url.includes('?') ? '&' : '?';
  const socket = new WebSocketImpl(`${url}${separator}token=${encodeURIComponent(token)}`);
  socket.binaryType = 'arraybuffer';
  socket.onmessage = (event: MessageEvent) => {
    const data = event.data;
    if (data instanceof ArrayBuffer) hooks.onMessage(new Uint8Array(data));
    else if (data instanceof Uint8Array) hooks.onMessage(data);
  };
  socket.onclose = (event: CloseEvent) => hooks.onClose(event.reason || 'socket closed');
  socket.onerror = () => hooks.onClose('socket error');
  return {
    send: (bytes) => socket.send(bytes),
    close: () => socket.close(),
  };
}

/**
 * Largest client id that survives the round trip through `number` and the
 * postcard `u64` field. Both ends decode `client_id` as a safe integer
 * (`collabProtocol.ts`), so ids must never be drawn from the full u64 range.
 */
export const MAX_COLLAB_CLIENT_ID = Number.MAX_SAFE_INTEGER;

/**
 * A random collaboration client id inside the safe-integer range.
 *
 * A full-width u64 (`crypto.getRandomValues(new Uint8Array(8))` read as a
 * number) can exceed `Number.MAX_SAFE_INTEGER`; the peer codec would then throw
 * while parsing presence. This keeps the shared id exact on both sides.
 */
export function randomCollabClientId(): number {
  const source = (globalThis as {
    crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array };
  }).crypto;
  const bytes = new Uint8Array(8);
  if (source?.getRandomValues) source.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  // 1..=MAX_SAFE_INTEGER-1: an exact integer on both sides.
  return Number((value % BigInt(MAX_COLLAB_CLIENT_ID - 1)) + 1n);
}

/**
 * A live collaboration session for one document.
 *
 * Call {@link connect} once, then {@link sendCursor} on every selection change
 * and {@link submitUpdate} for each local comment CRDT update. Subscribe with
 * {@link subscribe} to re-render the status bar / cursor overlay.
 */
export class CollabClient {
  private readonly options: Required<Pick<CollabClientOptions, 'autoReconnect' | 'reconnectDelayMs'>> &
    CollabClientOptions;
  private transport: CollabTransport | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly outbox: PendingUpdate[] = [];
  /** Wire update ids awaiting a `CommitAck`, mapped to their outbox entry id. */
  private inFlight = new Map<number, string>();
  private nextUpdateId = 1;
  private lastCursor: CursorPosition | null = null;
  private lastSection = '';
  private stateValue: CollabState = 'idle';
  private presence: Presence[] = [];
  private epochValue: number | null = null;
  private lastSyncedAtValue: number | null = null;
  private errorValue: string | null = null;
  private intentionalClose = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;
  private readonly transportFactory: TransportFactory;

  constructor(options: CollabClientOptions) {
    this.options = {
      autoReconnect: true,
      reconnectDelayMs: 2_000,
      ...options,
    };
    this.now = options.now ?? (() => Date.now());
    this.transportFactory = options.transportFactory ?? websocketTransport;
  }

  get state(): CollabState {
    return this.stateValue;
  }

  get role(): CollabRole {
    return this.options.role;
  }

  get online(): readonly Presence[] {
    return this.presence;
  }

  get epoch(): number | null {
    return this.epochValue;
  }

  get pendingCount(): number {
    return this.outbox.length;
  }

  get lastSyncedAt(): number | null {
    return this.lastSyncedAtValue;
  }

  get lastError(): string | null {
    return this.errorValue;
  }

  /** Observe state changes; returns an unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private setState(state: CollabState, error: string | null = null): void {
    this.stateValue = state;
    this.errorValue = error;
    this.notify();
  }

  /** Open the collaboration socket and join the room. */
  connect(): void {
    if (this.transport) {
      this.transport.close();
      this.transport = null;
    }
    this.intentionalClose = false;
    this.clearReconnectTimer();
    this.setState('connecting');
    const url = collabSocketUrl(this.options.serverUrl);
    try {
      this.transport = this.transportFactory(url, this.options.token, {
        onMessage: (bytes) => this.handleMessage(bytes),
        onClose: (reason) => this.handleClose(reason),
      });
    } catch (error) {
      this.transport = null;
      this.setState('error', error instanceof Error ? error.message : String(error));
      return;
    }
    this.sendJoin();
  }

  /** Reconnect deliberately (for example after the user comes back online). */
  reconnect(): void {
    this.connect();
  }

  /** Close the session and stop reconnecting. */
  disconnect(): void {
    this.intentionalClose = true;
    this.clearReconnectTimer();
    this.transport?.close();
    this.transport = null;
    this.presence = [];
    this.setState('idle');
  }

  /** Broadcast the local cursor/selection. Colours are server-assigned. */
  sendCursor(cursor: CursorPosition | null, section: string): void {
    this.lastCursor = cursor;
    this.lastSection = section;
    if (!this.transport) return;
    const frame = this.presenceFrame(cursor, section);
    this.transport.send(encodeCollabMessage(frame));
  }

  /**
   * Queue a comment CRDT update for upload.
   *
   * Throws {@link CollabReadOnlyError} for a read-only session *before* anything
   * is queued or sent: the local UI must not pretend the write happened.
   */
  submitUpdate(id: string, update: Uint8Array): void {
    if (!canWrite(this.options.role)) throw new CollabReadOnlyError();
    const pending: PendingUpdate = { id, update };
    this.outbox.push(pending);
    this.flushOutbox();
    this.notify();
  }

  /** Prune presence that stopped heartbeating. */
  tick(nowMs: number = this.now()): void {
    const next = prunePresence(this.presence, nowMs);
    if (next.length !== this.presence.length) {
      this.presence = next;
      this.notify();
    }
  }

  /** Feed one wire frame (exposed for the transport and for tests). */
  handleMessage(bytes: Uint8Array): void {
    let message: CollabMessage;
    try {
      message = decodeCollabMessage(bytes);
    } catch (error) {
      this.setState('error', error instanceof Error ? error.message : String(error));
      return;
    }
    const docId = messageDocId(message);
    if (docId !== null && docId !== this.options.docId) {
      this.setState('error', '协作消息属于其他笔记');
      return;
    }
    switch (message.kind) {
      case 'welcome':
        this.handleWelcome(message.epoch, message.protocolVersion, message.online);
        break;
      case 'presence':
        this.presence = upsertPresence(
          this.presence,
          message.presence,
          this.options.clientId,
          this.now(),
        );
        this.notify();
        break;
      case 'leave':
        this.presence = removePresence(this.presence, message.clientId);
        this.notify();
        break;
      case 'sync':
        this.handleSync(message.message);
        break;
      case 'commitAck':
        this.handleCommitAck(message.updateId);
        break;
      case 'commit':
        // Server-to-client traffic never carries identified client updates.
        this.setState('error', '收到意外的更新消息');
        break;
      case 'join':
        // Server-to-client sessions never receive joins.
        this.setState('error', '收到意外的加入消息');
        break;
    }
  }

  private handleWelcome(epoch: number, protocolVersion: number, online: Presence[]): void {
    if (protocolVersion !== COLLAB_VERSION) {
      this.transport?.close();
      this.transport = null;
      this.setState('error', '服务器协作版本不兼容');
      return;
    }
    const plan = planReconnect(this.options.stateVector(), this.epochValue, epoch);
    this.presence = plan.dropPresence
      ? mergePresence([], online, this.options.clientId)
      : mergePresence(this.presence, online, this.options.clientId);
    this.epochValue = epoch;
    this.lastSyncedAtValue = this.now();
    this.setState('syncing');
    // Re-announce our cursor so peers see us after the (re)join, with the last
    // position we actually reported rather than a blank one.
    this.sendCursor(this.lastCursor, this.lastSection);
    this.flushOutbox();
    this.setState('online');
  }

  /**
   * Remove exactly the outbox entry confirmed by one `CommitAck`.
   *
   * Acks are per update id: an acknowledgement of an earlier update must never
   * discard a later one that is still in flight.
   */
  private handleCommitAck(updateId: number): void {
    const pendingId = this.inFlight.get(updateId);
    if (pendingId === undefined) return;
    this.inFlight.delete(updateId);
    const index = this.outbox.findIndex((pending) => pending.id === pendingId);
    if (index !== -1) this.outbox.splice(index, 1);
    this.lastSyncedAtValue = this.now();
    this.notify();
  }

  private handleSync(message: SyncMessage): void {
    switch (message.type) {
      case 'update':
        this.options.onUpdate(message.update);
        this.lastSyncedAtValue = this.now();
        this.notify();
        break;
      case 'ack': {
        // A state-vector ack (catch-up / subscribe) tells us the document is
        // synchronised, but it does not name the updates it covers. Outbox
        // entries leave only on a per-update `CommitAck`.
        this.lastSyncedAtValue = this.now();
        this.notify();
        break;
      }
      case 'ping':
        if (this.transport) {
          this.transport.send(
            encodeCollabMessage({
              kind: 'sync',
              message: { type: 'pong', nonce: message.nonce },
            }),
          );
        }
        break;
      default:
        break;
    }
  }

  private handleClose(reason: string): void {
    this.transport = null;
    this.inFlight = new Map();
    if (this.intentionalClose) {
      this.setState('idle');
      return;
    }
    // Everything still in the outbox was never confirmed; the next connection
    // re-sends it with fresh ids.
    this.setState('offline', reason);
    if (this.options.autoReconnect) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.intentionalClose) this.connect();
    }, this.options.reconnectDelayMs);
    // Node's timers keep a process alive; tests and the Tauri shutdown path do
    // not need that.
    if (typeof (this.reconnectTimer as { unref?: () => void }).unref === 'function') {
      (this.reconnectTimer as { unref: () => void }).unref();
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendJoin(): void {
    if (!this.transport) return;
    this.transport.send(
      encodeCollabMessage(
        joinMessage(
          this.options.docId,
          this.options.clientId,
          this.options.displayName,
          this.options.stateVector(),
          this.epochValue,
        ),
      ),
    );
  }

  private flushOutbox(): void {
    if (!this.transport) return;
    const sent = new Set(this.inFlight.values());
    for (const pending of this.outbox) {
      if (sent.has(pending.id)) continue;
      const updateId = this.nextUpdateId;
      this.nextUpdateId += 1;
      this.transport.send(
        encodeCollabMessage({
          kind: 'commit',
          docId: this.options.docId,
          updateId,
          update: pending.update,
        }),
      );
      this.inFlight.set(updateId, pending.id);
      sent.add(pending.id);
    }
    // Entries stay in the outbox until their own `CommitAck` arrives: a dropped
    // socket re-sends only what was not confirmed, and the CRDT makes the
    // duplicate application a no-op.
  }

  private presenceFrame(cursor: CursorPosition | null, section: string): CollabMessage {
    const presence = normalizePresence(
      {
        docId: this.options.docId,
        clientId: this.options.clientId,
        displayName: this.options.displayName,
        color: '',
        cursor,
        section,
        atMs: this.now(),
      },
      this.now(),
    );
    return { kind: 'presence', presence };
  }

  /** Test seam: how many updates are currently waiting for an ack. */
  get awaitingAck(): number {
    return this.inFlight.size;
  }

  /** Test seam: whether a reconnect timer is armed. */
  get reconnectPending(): boolean {
    return this.reconnectTimer !== null;
  }

  /** Test seam: default TTL used by {@link tick}. */
  static readonly presenceTtlMs = PRESENCE_TTL_MS;
}

function messageDocId(message: CollabMessage): string | null {
  switch (message.kind) {
    case 'join':
    case 'welcome':
    case 'leave':
    case 'commit':
    case 'commitAck':
      return message.docId;
    case 'presence':
      return message.presence.docId;
    case 'sync':
      return 'docId' in message.message ? message.message.docId : null;
  }
}