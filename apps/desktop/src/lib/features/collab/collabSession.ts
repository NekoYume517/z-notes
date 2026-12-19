/**
 * Collaboration session for one open document (N87).
 *
 * This is the small orchestration layer between the wire client
 * (`collabClient`), the comment mirror (`commentStore`) and the editor. It
 * owns the rules that are easy to get wrong at the call site:
 *
 * * presence is sent through the client, which already gates it until the
 *   `Welcome` handshake completes, and re-sent on a 15 s heartbeat so a
 *   stationary user never drops from peers' online lists;
 * * a local edit remaps every cached remote cursor and comment anchor through
 *   the transaction mapping, so they follow the text instead of drifting;
 * * an incoming document update (the bytes a peer wrote) is handed to the host,
 *   which applies it through the same Rust pipeline a `/sync` update uses; this
 *   session never interprets those bytes as a comment;
 * * comment creation, replies, resolution and deletion travel on the server's
 *   own comment channel, are sent exactly once, and the panel renders only what
 *   the server broadcasts or sends as a snapshot. Nothing is queued locally;
 * * a read-only session refuses every comment write and never sends a frame.
 */

import {
  PRESENCE_HEARTBEAT_MS,
  CollabClient,
  randomCollabClientId,
  type CollabClientOptions,
} from './collabClient';
import { CommentStore } from './commentStore';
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

/**
 * Transport hooks a room factory receives.
 *
 * The `/collab` postcard room passes `Uint8Array` frames; the lightweight
 * JSON presence room (`/api/web/vault`) passes text frames. The hooks accept
 * either so one factory shape fits both rooms, while each room only ever
 * hands its own kind of data to the transport.
 */
export interface CollabRoomTransportHooks {
  onOpen(): void;
  // The room decides whether `data` is bytes or text; transports forward as-is.
  onMessage(data: any): void;
  onClose(reason: string): void;
}

/** Transport surface for a room: bytes for `/collab`, text for presence rooms. */
export interface CollabRoomTransport {
  send(data: any): void;
  close(): void;
}

/** Build a room transport for `url` with `token`. */
export type CollabRoomTransportFactory = (
  url: string,
  token: string,
  hooks: CollabRoomTransportHooks,
) => CollabRoomTransport;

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
  transportFactory?: CollabRoomTransportFactory;
  now?: () => number;
  autoReconnect?: boolean;
  reconnectDelayMs?: number;
  /** Heartbeat interval; defaults to 15 s. `0` disables the timer. */
  heartbeatMs?: number;
  /**
   * Open the lightweight JSON online-presence room (`/api/web/vault`) instead
   * of the postcard `/collab` room. Only presence/cursors travel; comments are
   * not available and document updates are ignored.
   */
  presenceOnly?: boolean;
  /** Vault note uid for the online-presence room (defaults to `docId`). */
  noteUid?: string;
  /** Optional device label announced with this connection's presence. */
  device?: string;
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
  /** The postcard `/collab` room carries documents and comments; not presence-only. */
  readonly presenceOnly = false;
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
      // The comment mirror takes exactly what the server announces: canonical
      // records one by one, and a full replacement after a join / catch-up.
      onComment: (record) => this.store.upsert(record),
      onCommentSnapshot: (records) => this.store.replaceAll(records),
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

  /** Whether comment tools and the comment panel apply to this room. */
  get supportsComments(): boolean {
    return true;
  }

  /**
   * The display name this session posts under (N89).
   *
   * It is the same name the server records as a comment's `author` for this
   * session, so the panel can tell its own comments from other people's. The
   * server remains the authority: it checks a private identity key that this
   * name never replaces.
   */
  get displayName(): string {
    return this.client.displayName;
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
   * Create a thread root anchored at a document position.
   *
   * Returns the record that was put on the wire, or `null` for a read-only
   * session, an invalid body, or a session that is not connected yet (nothing
   * is queued: the comment exists only once the server stored it and broadcast
   * it back).
   */
  addComment(anchor: Uint8Array, body: string, section = ''): Comment | null {
    if (!canWrite(this.role) || validateComment(body) !== null) return null;
    if (anchor.length === 0) return null;
    const now = this.now();
    const record = this.draftComment(null, anchor, section, body, now);
    return this.client.sendComment('create', record) ? record : null;
  }

  /** Reply to an existing root thread, inheriting its anchor. */
  reply(rootId: string, body: string, section = ''): Comment | null {
    if (!canWrite(this.role) || validateComment(body) !== null) return null;
    const root = this.store.snapshot.find(
      (comment) => comment.id === rootId && comment.parentId === null && !comment.deleted,
    );
    if (!root) return null;
    const now = this.now();
    const record = this.draftComment(rootId, root.anchor, section || root.section, body, now);
    return this.client.sendComment('reply', record) ? record : null;
  }

  /** Mark a thread resolved (or reopen it). */
  resolve(rootId: string, resolved: boolean): boolean {
    if (!canWrite(this.role)) return false;
    return this.client.sendComment('resolve', this.targetRecord(rootId, { resolved }));
  }

  /** Soft-delete a comment (kept as a tombstone on the server). */
  deleteComment(id: string): boolean {
    if (!canWrite(this.role)) return false;
    return this.client.sendComment('delete', this.targetRecord(id, { deleted: true }));
  }

  /**
   * Build the operation payload. Timestamps and author are provisional: the
   * server fills the canonical ones in the record it broadcasts back.
   *
   * `author` is deliberately left empty — the server assigns it from the
   * session's own identity (the account's email, the share session's
   * registered name, or the administrator label) and ignores whatever the
   * frame claims, so the local `displayName` is never treated as authorship.
   */
  private draftComment(
    parentId: string | null,
    anchor: Uint8Array,
    section: string,
    body: string,
    createdAtMs: number,
  ): Comment {
    return {
      id: this.nextCommentId(createdAtMs),
      parentId,
      anchor,
      section,
      body: body.trim(),
      author: '',
      createdAtMs,
      updatedAtMs: createdAtMs,
      resolved: false,
      deleted: false,
    };
  }

  /** A resolve/delete operation only carries the target id and new state. */
  private targetRecord(id: string, overrides: Partial<Comment>): Comment {
    return {
      id,
      parentId: null,
      anchor: new Uint8Array(),
      section: '',
      body: '',
      // Not an input: the server keeps the stored row's author.
      author: '',
      createdAtMs: 0,
      updatedAtMs: 0,
      resolved: false,
      deleted: false,
      ...overrides,
    };
  }

  private nextCommentId(nowMs: number): string {
    return `c${this.clientId}-${nowMs}-${this.nextNonce()}`;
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

