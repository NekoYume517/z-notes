/**
 * Collaboration session client (N32 / N87).
 *
 * Owns the WebSocket connection state, the presence mirror and the wire for
 * comment operations.
 *
 * Design notes:
 *
 * * Document updates are queued in a FIFO outbox and sent as
 *   `CollabMessage::Commit` frames carrying a per-connection `updateId`. The
 *   server answers each one with a `CommitAck` naming that id, so an ack removes
 *   exactly the entry it confirms; a socket lost between two acks therefore
 *   replays only the unconfirmed entries. (The N86 editor writes its document
 *   through `/sync`; this path stays available and is not used for comments.)
 * * Comments never enter that outbox. A comment operation is sent **once** as
 *   its own `CollabMessage::Comment` frame; the server broadcasts the canonical
 *   stored record back (to the author too), and a rejected operation closes the
 *   socket with `1008`. Nothing is queued, so a rejection can never become a
 *   resend loop: the comment replica is rebuilt from the server snapshot on the
 *   next connection.
 * * `Welcome` is authoritative: remote cursors missing from it are gone.
 *   A new room epoch additionally tells the client its cached snapshot is
 *   stale, so presence is dropped before the fresh list is applied.
 * * A `read` role never puts an update or a comment on the wire, even while
 *   offline.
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
  commentMessage,
  joinMessage,
  type CollabMessage,
  type CommentOpKind,
  type CommentRecord,
  type SyncMessage,
} from './collabProtocol';
import { COLLAB_VERSION } from './collabModel';
import type { Comment } from './collabModel';

/** The transport surface the client needs; a WebSocket or a test double. */
export interface CollabTransport {
  send(bytes: Uint8Array): void;
  close(): void;
}

/** Callbacks a transport calls back into. */
export interface CollabTransportHooks {
  /**
   * Called once per socket when the connection is OPEN.
   *
   * A browser `WebSocket` throws `Sent before connected` if the client writes
   * on a socket that is still {@link https://developer.mozilla.org/en-US/docs/Web/API/WebSocket/readyState CONNECTING},
   * so the `Join` frame — the server's required first frame — is only sent from
   * here.
   */
  onOpen: () => void;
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
  /** One canonical comment record broadcast by the server (N87). */
  onComment?: (record: Comment) => void;
  /** The server's full visible comment list after Welcome / catch-up (N87). */
  onCommentSnapshot?: (records: readonly Comment[]) => void;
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

/** Account access tokens (`za1.…`) name their document in the query string. */
export function isAccountCollabToken(token: string): boolean {
  return token.trim().startsWith('za1.');
}

/**
 * The socket URL a room is opened with, minus the token (the transport appends
 * that).
 *
 * The server resolves an account access token against the `doc` query
 * parameter and rejects the upgrade without it ("query parameter `doc` is
 * required for account connections"). A share token (`zs1.…`) carries its own
 * document, so its URL stays exactly as it was.
 */
export function collabConnectionUrl(base: string, docId: string, token: string): string {
  const url = collabSocketUrl(base);
  if (!isAccountCollabToken(token)) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}doc=${encodeURIComponent(docId)}`;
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
  socket.onopen = () => hooks.onOpen();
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
 * How often a live session re-announces its presence so a stationary user is
 * not dropped from peers' online lists. The server's TTL is twice this window
 * (see `PRESENCE_TTL_MS`), so one lost heartbeat never makes someone flicker
 * offline.
 */
export const PRESENCE_HEARTBEAT_MS = 15_000;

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
  /** Observational id attached to each comment operation (never a retry key). */
  private nextCommentOpId = 1;
  private lastCursor: CursorPosition | null = null;
  private lastSection = '';
  private stateValue: CollabState = 'idle';
  private presence: Presence[] = [];
  private epochValue: number | null = null;
  private lastSyncedAtValue: number | null = null;
  private errorValue: string | null = null;
  private intentionalClose = false;
  /**
   * Whether the server has answered our `Join` with a `Welcome`.
   *
   * Presence may only reach the wire after this point: the server closes a
   * socket with `1008` if its first frame is not `Join`, and a cursor sent on
   * the heels of a reconnect can otherwise race ahead of the handshake. Until
   * then {@link sendCursor} only records the position, and
   * {@link handleWelcome} re-announces it.
   */
  private hasWelcomed = false;
  /** Whether the current socket reached OPEN (its `Join` may now be sent). */
  private hasOpened = false;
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

  get clientId(): number {
    return this.options.clientId;
  }

  get displayName(): string {
    return this.options.displayName;
  }

  /** Whether the handshake completed (`Welcome` seen) on the current socket. */
  get welcomed(): boolean {
    return this.hasWelcomed;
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
    this.hasWelcomed = false;
    this.hasOpened = false;
    this.clearReconnectTimer();
    this.setState('connecting');
    const url = collabConnectionUrl(
      this.options.serverUrl,
      this.options.docId,
      this.options.token,
    );
    // A fake transport may report OPEN from inside its own factory call, before
    // the assignment below; remember that and join right after it.
    let openedDuringFactory = false;
    const hooks: CollabTransportHooks = {
      onOpen: () => {
        openedDuringFactory = true;
        this.handleOpen();
      },
      onMessage: (bytes) => this.handleMessage(bytes),
      onClose: (reason) => this.handleClose(reason),
    };
    try {
      this.transport = this.transportFactory(url, this.options.token, hooks);
    } catch (error) {
      this.transport = null;
      this.setState('error', error instanceof Error ? error.message : String(error));
      return;
    }
    if (openedDuringFactory && !this.hasOpened) this.handleOpen();
  }

  /**
   * The socket finished connecting: send the server's required first frame.
   *
   * Presence may only reach the wire after this point. Sending on a socket that
   * is still CONNECTING throws (`Sent before connected`) in the webview and the
   * real server closes a socket whose first frame is not `Join` with `1008`.
   */
  private handleOpen(): void {
    if (!this.transport || this.hasOpened) return;
    this.hasOpened = true;
    this.sendJoin();
  }

  /** Reconnect deliberately (for example after the user comes back online). */
  reconnect(): void {
    this.connect();
  }

  /** Close the session and stop reconnecting. */
  disconnect(): void {
    this.intentionalClose = true;
    this.hasWelcomed = false;
    this.hasOpened = false;
    this.clearReconnectTimer();
    this.transport?.close();
    this.transport = null;
    this.presence = [];
    this.setState('idle');
  }

  /**
   * Broadcast the local cursor/selection. Colours are server-assigned.
   *
   * Before the handshake completes the position is only remembered: sending a
   * presence frame before `Welcome` (and therefore before the server has
   * registered our `Join`) is exactly what the server rejects with `1008`.
   */
  sendCursor(cursor: CursorPosition | null, section: string): void {
    this.lastCursor = cursor;
    this.lastSection = section;
    if (!this.transport || !this.hasWelcomed) return;
    const frame = this.presenceFrame(cursor, section);
    this.transport.send(encodeCollabMessage(frame));
  }

  /**
   * Re-announce the last known presence so a stationary user stays online.
   *
   * The session calls this on its heartbeat timer; it is a no-op until the
   * handshake completed, so it can never race the initial `Join`.
   */
  heartbeat(): void {
    if (!this.transport || !this.hasWelcomed) return;
    this.transport.send(encodeCollabMessage(this.presenceFrame(this.lastCursor, this.lastSection)));
  }

  /**
   * Remap every remote cursor through a ProseMirror position mapper.
   *
   * When *we* edit, the absolute document positions in peers' cursors shift;
   * the editor supplies its transaction `mapping` so cached cursors (and the
   * comment anchors) move with the text instead of drifting. Cursors whose
   * anchor was deleted clamp to the edit boundary rather than vanishing.
   */
  remapPresence(mapper: (cursor: CursorPosition) => CursorPosition): void {
    let changed = false;
    const next = this.presence.map((presence) => {
      if (!presence.cursor) return presence;
      changed = true;
      return { ...presence, cursor: mapper(presence.cursor) };
    });
    if (changed) {
      this.presence = next;
      this.notify();
    }
  }

  /**
   * Send one comment operation (create / reply / resolve / delete).
   *
   * Returns whether it was put on the wire. Unlike {@link submitUpdate} this
   * never queues: before the handshake (or while offline) nothing is sent and
   * `false` is returned, so the UI can say "connect first" instead of pretending
   * the comment exists. A server rejection closes the socket with `1008`; the
   * operation was already sent once and is not repeated.
   */
  sendComment(op: CommentOpKind, record: CommentRecord): boolean {
    if (!canWrite(this.options.role)) throw new CollabReadOnlyError();
    if (!this.transport || !this.hasWelcomed) return false;
    const opId = this.nextCommentOpId;
    this.nextCommentOpId += 1;
    this.transport.send(encodeCollabMessage(commentMessage(this.options.docId, opId, op, record)));
    return true;
  }

  /**
   * Queue a comment CRDT update for upload.
   *
   * Retained for the identified document-update path (see the module docs); the
   * comment channel must never use it. Throws {@link CollabReadOnlyError} for a
   * read-only session *before* anything is queued or sent.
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
      case 'comment':
        this.options.onComment?.(message.record);
        this.lastSyncedAtValue = this.now();
        this.notify();
        break;
      case 'commentSnapshot':
        this.options.onCommentSnapshot?.(message.comments);
        this.lastSyncedAtValue = this.now();
        this.notify();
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
    // The server has answered our Join; presence may now reach the wire.
    this.hasWelcomed = true;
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
    this.hasWelcomed = false;
    this.hasOpened = false;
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
    // Updates only leave after the handshake: before it the socket may still be
    // CONNECTING (writing then throws), and the server expects `Join` first.
    if (!this.transport || !this.hasWelcomed) return;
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
    case 'comment':
    case 'commentSnapshot':
      return message.docId;
    case 'presence':
      return message.presence.docId;
    case 'sync':
      return 'docId' in message.message ? message.message.docId : null;
  }
}