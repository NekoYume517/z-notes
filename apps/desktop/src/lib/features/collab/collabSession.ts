/**
 * Collaboration session for one open document (N86).
 *
 * This is the small orchestration layer between the wire client
 * (`collabClient`), the comment replica (`commentStore`) and the editor. It
 * owns the three rules that are easy to get wrong at the call site:
 *
 * * presence is sent through the client, which already gates it until the
 *   `Welcome` handshake completes, and re-sent on a 15 s heartbeat so a
 *   stationary user never drops from peers' online lists;
 * * a local edit remaps every cached remote cursor and comment anchor through
 *   the transaction mapping, so they follow the text instead of drifting;
 * * an incoming document update (the bytes a peer wrote) is handed to the host,
 *   which applies it through the same Rust pipeline a `/sync` update uses; this
 *   session never interprets those bytes as a comment.
 * * a read-only session refuses to create, reply to or resolve comments, and
 *   never queues an update.
 */

import {
  PRESENCE_HEARTBEAT_MS,
  CollabClient,
  randomCollabClientId,
  type CollabClientOptions,
  type TransportFactory,
} from './collabClient';
import { CommentStore, type CommentOp } from './commentStore';
import { mapCursor, type PositionMapper } from './cursorAnchor';
import {
  buildThreads,
  canWrite,
  validateComment,
  type CollabRole,
  type CollabState,
  type Comment,
  type CommentThread,
  type CursorPosition,
  type Presence,
} from './collabModel';

/** Everything needed to open a collaboration room. */
export interface CollabRoomConfig {
  docId: string;
  serverUrl: string;
  token: string;
  role: CollabRole;
  displayName: string;
  /** Defaults to a random safe-integer id. */
  clientId?: number;
  /** Current local state vector; defaults to empty. */
  stateVector?: () => Uint8Array;
  /**
   * Apply one document update a peer wrote (`CollabMessage::Sync`).
   *
   * The bytes are the untouched N28 `yrs` update. The host hands them to the
   * Rust sync pipeline; comments are *not* carried on the wire in this node, so
   * every update is document content.
   */
  onRemoteUpdate?: (update: Uint8Array) => void;
  transportFactory?: TransportFactory;
  now?: () => number;
  autoReconnect?: boolean;
  reconnectDelayMs?: number;
  /** Heartbeat interval; defaults to 15 s. `0` disables the timer. */
  heartbeatMs?: number;
}

/** Read-only view the editor renders. */
export interface CollabSnapshot {
  state: CollabState;
  presence: readonly Presence[];
  comments: readonly Comment[];
  threads: readonly CommentThread[];
  pendingCount: number;
  lastSyncedAt: number | null;
  lastError: string | null;
  role: CollabRole;
}

export class CollabSession {
  readonly client: CollabClient;
  readonly role: CollabRole;
  private readonly store = new CommentStore();
  private readonly listeners = new Set<() => void>();
  private readonly heartbeatMs: number;
  private readonly now: () => number;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private nonce = 0;
  private disposed = false;

  constructor(config: CollabRoomConfig) {
    this.role = config.role;
    this.now = config.now ?? (() => Date.now());
    this.heartbeatMs = config.heartbeatMs ?? PRESENCE_HEARTBEAT_MS;
    const clientId = config.clientId ?? randomCollabClientId();
    const options: CollabClientOptions = {
      docId: config.docId,
      clientId,
      displayName: config.displayName,
      role: config.role,
      serverUrl: config.serverUrl,
      token: config.token,
      stateVector: config.stateVector ?? (() => new Uint8Array()),
      onUpdate: (bytes) => config.onRemoteUpdate?.(bytes),
      now: this.now,
    };
    if (config.transportFactory) options.transportFactory = config.transportFactory;
    if (config.autoReconnect !== undefined) options.autoReconnect = config.autoReconnect;
    if (config.reconnectDelayMs !== undefined) options.reconnectDelayMs = config.reconnectDelayMs;
    this.client = new CollabClient(options);
    this.client.subscribe(() => this.notify());
    this.store.subscribe(() => this.notify());
  }

  get clientId(): number {
    return this.client.clientId;
  }

  get state(): CollabState {
    return this.client.state;
  }

  get snapshot(): CollabSnapshot {
    const comments = this.store.snapshot;
    return {
      state: this.client.state,
      presence: this.client.online,
      comments,
      threads: buildThreads(comments),
      pendingCount: this.client.pendingCount,
      lastSyncedAt: this.client.lastSyncedAt,
      lastError: this.client.lastError,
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

  connect(): void {
    if (this.disposed) return;
    this.client.connect();
    this.startHeartbeat();
  }

  reconnect(): void {
    if (this.disposed) return;
    this.client.reconnect();
    this.startHeartbeat();
  }

  disconnect(): void {
    this.stopHeartbeat();
    this.client.disconnect();
  }

  /** Release timers and the socket. Safe to call more than once. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopHeartbeat();
    this.client.disconnect();
    this.listeners.clear();
  }

  /** Broadcast the local caret/selection. Gated by the client handshake. */
  sendSelection(cursor: CursorPosition | null, section: string): void {
    this.client.sendCursor(cursor, section);
  }

  /**
   * Re-anchor cached remote cursors and comments after a local edit.
   *
   * The editor passes its transaction mapping; both ends move through it so a
   * peer editing elsewhere does not leave a caret pinned to stale text.
   */
  applyLocalMapping(map: PositionMapper): void {
    this.client.remapPresence((cursor) => mapCursor(cursor, map));
    this.store.remapAnchors(map);
  }

  /**
   * Anchor a new thread at a document position. Returns the created comment,
   * or `null` for a read-only session or an invalid body.
   */
  addComment(anchor: Uint8Array, body: string): Comment | null {
    if (!canWrite(this.role) || validateComment(body) !== null) return null;
    const createdAtMs = this.now();
    const comment: Comment = {
      id: `c-${this.clientId}-${createdAtMs}-${this.nextNonce()}`,
      parentId: null,
      anchor,
      body: body.trim(),
      author: this.client.displayName,
      createdAtMs,
      resolved: false,
      deleted: false,
    };
    this.commit({ kind: 'upsert', comment });
    return comment;
  }

  /** Reply to an existing root thread, inheriting its anchor. */
  reply(rootId: string, body: string): Comment | null {
    if (!canWrite(this.role) || validateComment(body) !== null) return null;
    const root = this.store.snapshot.find(
      (comment) => comment.id === rootId && comment.parentId === null,
    );
    if (!root) return null;
    const createdAtMs = this.now();
    const comment: Comment = {
      id: `c-${this.clientId}-${createdAtMs}-${this.nextNonce()}`,
      parentId: rootId,
      anchor: root.anchor,
      body: body.trim(),
      author: this.client.displayName,
      createdAtMs,
      resolved: false,
      deleted: false,
    };
    this.commit({ kind: 'upsert', comment });
    return comment;
  }

  /** Mark a thread resolved (or reopen it). */
  resolve(rootId: string, resolved: boolean): void {
    if (!canWrite(this.role)) return;
    this.commit({ kind: 'resolve', id: rootId, resolved });
  }

  /**
   * Apply locally first, then hand the change to the room.
   *
   * N86 deliberately keeps comment operations **off the wire**: the real
   * server treats a `Commit` payload as a `yrs` document update and closes the
   * socket with `1008` when it is anything else, so a JSON comment operation
   * would disconnect every participant. The local replica below (and the
   * `commentStore`/`encodeCommentOp` machinery it keeps) is the base the N87
   * end-to-end comment node builds on; nothing here can reach the socket.
   */
  private commit(op: CommentOp): void {
    if (!canWrite(this.role)) return;
    this.store.applyOp(op);
    this.notify();
  }

  private nextNonce(): number {
    this.nonce += 1;
    return this.nonce;
  }

  private startHeartbeat(): void {
    if (this.heartbeatMs <= 0 || this.heartbeatTimer !== null) return;
    this.heartbeatTimer = setInterval(() => this.client.heartbeat(), this.heartbeatMs);
    if (typeof (this.heartbeatTimer as { unref?: () => void }).unref === 'function') {
      (this.heartbeatTimer as { unref: () => void }).unref();
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer === null) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}

