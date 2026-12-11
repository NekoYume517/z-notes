/**
 * Postcard codec for the N32 collaboration envelope.
 *
 * The wire bytes are produced/consumed by `crates/znotes-sync/src/collab.rs`
 * with `postcard`; this module is the desktop counterpart. It mirrors the
 * enum variant order and field order exactly:
 *
 * ```text
 * CollabMessage: Join=0 Welcome=1 Presence=2 Leave=3 Sync=4 Commit=5 CommitAck=6
 *                Comment=7 CommentSnapshot=8
 * SyncMessage:   Hello=0 Subscribe=1 Update=2 Ack=3 Ping=4 Pong=5
 * CommentOpKind: Create=0 Reply=1 Resolve=2 Delete=3
 * ```
 *
 * The variant order is append-only and pinned on both sides: the Rust enum in
 * `crates/znotes-sync/src/collab.rs` encodes by index, so a new frame may only
 * be added at the end.
 *
 * Postcard rules used here: unsigned LEB128 varints for integers, a one-byte
 * `0`/`1` discriminator for `Option`/`bool`, `len` + UTF-8 bytes for strings,
 * `len` + bytes for byte vectors, and a varint variant index for enums.
 *
 * Document updates are carried as the *unmodified* N28 `SyncMessage` inside the
 * `Sync` variant; there is no second document-sync format.
 */

import type { CursorPosition, Presence } from './collabModel';
import { COLLAB_VERSION } from './collabModel';

/** Document sync messages, mirroring `znotes_sync::SyncMessage`. */
export type SyncMessage =
  | { type: 'hello'; protocolVersion: number; docId: string; clientId: number; stateVector: Uint8Array }
  | { type: 'subscribe'; docId: string }
  | { type: 'update'; docId: string; update: Uint8Array }
  | { type: 'ack'; docId: string; stateVector: Uint8Array }
  | { type: 'ping'; nonce: number }
  | { type: 'pong'; nonce: number };

export interface JoinMessage {
  kind: 'join';
  protocolVersion: number;
  docId: string;
  clientId: number;
  displayName: string;
  stateVector: Uint8Array;
  resumeEpoch: number | null;
}

export interface WelcomeMessage {
  kind: 'welcome';
  protocolVersion: number;
  docId: string;
  epoch: number;
  online: Presence[];
  stateVector: Uint8Array;
}

export interface PresenceMessage {
  kind: 'presence';
  presence: Presence;
}

export interface LeaveMessage {
  kind: 'leave';
  docId: string;
  clientId: number;
}

export interface SyncEnvelope {
  kind: 'sync';
  message: SyncMessage;
}

/**
 * An identified document update (client → server).
 *
 * `SyncMessage::Update` has no sequence field, so a plain state-vector `ack`
 * cannot say *which* queued update was applied. This envelope adds the id the
 * server echoes back in {@link CommitAckMessage}; `SyncMessage` itself stays
 * untouched.
 */
export interface CommitMessage {
  kind: 'commit';
  docId: string;
  updateId: number;
  update: Uint8Array;
}

/** Acknowledgement of exactly one {@link CommitMessage}. */
export interface CommitAckMessage {
  kind: 'commitAck';
  docId: string;
  updateId: number;
  stateVector: Uint8Array;
}

/**
 * What one comment operation does (N87). Mirrors Rust `CommentOpKind`; the
 * postcard variant index is pinned: create=0, reply=1, resolve=2, delete=3.
 */
export type CommentOpKind = 'create' | 'reply' | 'resolve' | 'delete';

/**
 * One stored comment (N87). Field order mirrors Rust `CommentRecord`.
 *
 * The server owns the timestamps: a create/reply sent by a client carries its
 * own provisional time, and the canonical broadcast replaces it. `deleted` is a
 * tombstone, `parentId === null` marks a thread root, and `anchor` is the
 * opaque document position the thread is pinned to (empty on replies).
 */
export interface CommentRecord {
  id: string;
  parentId: string | null;
  anchor: Uint8Array;
  section: string;
  author: string;
  body: string;
  resolved: boolean;
  deleted: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

/**
 * One comment operation on the wire. Client → server it carries the chosen
 * fields; server → every subscriber it carries the canonical stored record.
 * `opId` is only an observational id — the broadcast is the result.
 */
export interface CommentMessage {
  kind: 'comment';
  docId: string;
  opId: number;
  op: CommentOpKind;
  record: CommentRecord;
}

/**
 * Every visible comment of the document, sent after `Welcome` and after each
 * catch-up. Replacement semantics: the client drops its mirror and takes this.
 */
export interface CommentSnapshotMessage {
  kind: 'commentSnapshot';
  docId: string;
  comments: CommentRecord[];
}

/** Every frame that can travel over the collaboration socket. */
export type CollabMessage =
  | JoinMessage
  | WelcomeMessage
  | PresenceMessage
  | LeaveMessage
  | SyncEnvelope
  | CommitMessage
  | CommitAckMessage
  | CommentMessage
  | CommentSnapshotMessage;

/** Build one comment operation frame at the current envelope version. */
export function commentMessage(
  docId: string,
  opId: number,
  op: CommentOpKind,
  record: CommentRecord,
): CommentMessage {
  return { kind: 'comment', docId, opId, op, record };
}

/** Build a join frame at the current envelope version. */
export function joinMessage(
  docId: string,
  clientId: number,
  displayName: string,
  stateVector: Uint8Array,
  resumeEpoch: number | null,
): JoinMessage {
  return {
    kind: 'join',
    protocolVersion: COLLAB_VERSION,
    docId,
    clientId,
    displayName,
    stateVector,
    resumeEpoch,
  };
}

/** Malformed or truncated postcard input. */
export class CollabCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CollabCodecError';
  }
}

class Writer {
  private readonly bytes: number[] = [];
  private readonly encoder = new TextEncoder();

  u8(value: number): void {
    this.bytes.push(value & 0xff);
  }

  /** Unsigned LEB128, used for u16/u32/u64 fields. */
  varint(value: number | bigint): void {
    let rest = typeof value === 'bigint' ? value : BigInt(Math.max(0, Math.trunc(value)));
    if (rest < 0n) throw new CollabCodecError('postcard integers are unsigned');
    while (rest >= 0x80n) {
      this.bytes.push(Number((rest & 0x7fn) | 0x80n));
      rest >>= 7n;
    }
    this.bytes.push(Number(rest));
  }

  option(present: boolean): void {
    this.u8(present ? 1 : 0);
  }

  bool(value: boolean): void {
    this.u8(value ? 1 : 0);
  }

  str(value: string): void {
    const encoded = this.encoder.encode(value);
    this.varint(encoded.length);
    for (const byte of encoded) this.bytes.push(byte);
  }

  vec(value: Uint8Array): void {
    this.varint(value.length);
    for (const byte of value) this.bytes.push(byte);
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

class Reader {
  private readonly decoder = new TextDecoder();
  private position = 0;

  constructor(private readonly bytes: Uint8Array) {}

  private need(count: number): void {
    if (this.position + count > this.bytes.length) {
      throw new CollabCodecError('truncated postcard frame');
    }
  }

  u8(): number {
    this.need(1);
    return this.bytes[this.position++];
  }

  varint(max: number): number {
    let value = 0n;
    let shift = 0n;
    for (;;) {
      const byte = this.u8();
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7n;
      if (shift > 63n) throw new CollabCodecError('varint too long');
    }
    if (value > BigInt(max)) throw new CollabCodecError('varint out of range');
    return Number(value);
  }

  option(): boolean {
    const flag = this.u8();
    if (flag > 1) throw new CollabCodecError('invalid option discriminator');
    return flag === 1;
  }

  bool(): boolean {
    const flag = this.u8();
    if (flag > 1) throw new CollabCodecError('invalid bool');
    return flag === 1;
  }

  str(): string {
    const length = this.varint(0xffff_ffff);
    this.need(length);
    const slice = this.bytes.subarray(this.position, this.position + length);
    this.position += length;
    return this.decoder.decode(slice);
  }

  vec(): Uint8Array {
    const length = this.varint(0xffff_ffff);
    this.need(length);
    const slice = this.bytes.slice(this.position, this.position + length);
    this.position += length;
    return slice;
  }

  done(): boolean {
    return this.position === this.bytes.length;
  }

  getOffset(): number {
    return this.position;
  }
}

const COLLAB_JOIN = 0;
const COLLAB_WELCOME = 1;
const COLLAB_PRESENCE = 2;
const COLLAB_LEAVE = 3;
const COLLAB_SYNC = 4;
const COLLAB_COMMIT = 5;
const COLLAB_COMMIT_ACK = 6;
const COLLAB_COMMENT = 7;
const COLLAB_COMMENT_SNAPSHOT = 8;

const COMMENT_CREATE = 0;
const COMMENT_REPLY = 1;
const COMMENT_RESOLVE = 2;
const COMMENT_DELETE = 3;

const COMMENT_OP_KINDS: readonly CommentOpKind[] = ['create', 'reply', 'resolve', 'delete'];

const SYNC_HELLO = 0;
const SYNC_SUBSCRIBE = 1;
const SYNC_UPDATE = 2;
const SYNC_ACK = 3;
const SYNC_PING = 4;
const SYNC_PONG = 5;

function writeCursor(writer: Writer, cursor: CursorPosition | null): void {
  writer.option(cursor !== null);
  if (cursor) {
    writer.vec(cursor.anchor);
    writer.vec(cursor.head);
  }
}

function readCursor(reader: Reader): CursorPosition | null {
  if (!reader.option()) return null;
  return { anchor: reader.vec(), head: reader.vec() };
}

function writePresence(writer: Writer, presence: Presence): void {
  writer.str(presence.docId);
  writer.varint(presence.clientId);
  writer.str(presence.displayName);
  writer.str(presence.color);
  writeCursor(writer, presence.cursor);
  writer.str(presence.section);
  writer.varint(presence.atMs);
}

function readPresence(reader: Reader): Presence {
  return {
    docId: reader.str(),
    clientId: reader.varint(Number.MAX_SAFE_INTEGER),
    displayName: reader.str(),
    color: reader.str(),
    cursor: readCursor(reader),
    section: reader.str(),
    atMs: reader.varint(Number.MAX_SAFE_INTEGER),
  };
}

function commentOpIndex(op: CommentOpKind): number {
  switch (op) {
    case 'create':
      return COMMENT_CREATE;
    case 'reply':
      return COMMENT_REPLY;
    case 'resolve':
      return COMMENT_RESOLVE;
    case 'delete':
      return COMMENT_DELETE;
  }
}

function readCommentOp(reader: Reader): CommentOpKind {
  const variant = reader.varint(0xff);
  const op = COMMENT_OP_KINDS[variant];
  if (op === undefined) throw new CollabCodecError(`unknown comment op ${variant}`);
  return op;
}

/** Field order mirrors the Rust `CommentRecord` exactly. */
function writeCommentRecord(writer: Writer, record: CommentRecord): void {
  writer.str(record.id);
  writer.option(record.parentId !== null);
  if (record.parentId !== null) writer.str(record.parentId);
  writer.vec(record.anchor);
  writer.str(record.section);
  writer.str(record.author);
  writer.str(record.body);
  writer.bool(record.resolved);
  writer.bool(record.deleted);
  writer.varint(record.createdAtMs);
  writer.varint(record.updatedAtMs);
}

function readCommentRecord(reader: Reader): CommentRecord {
  const id = reader.str();
  const parentId = reader.option() ? reader.str() : null;
  return {
    id,
    parentId,
    anchor: reader.vec(),
    section: reader.str(),
    author: reader.str(),
    body: reader.str(),
    resolved: reader.bool(),
    deleted: reader.bool(),
    createdAtMs: reader.varint(Number.MAX_SAFE_INTEGER),
    updatedAtMs: reader.varint(Number.MAX_SAFE_INTEGER),
  };
}

function writeSync(writer: Writer, message: SyncMessage): void {
  switch (message.type) {
    case 'hello':
      writer.varint(SYNC_HELLO);
      writer.varint(message.protocolVersion);
      writer.str(message.docId);
      writer.varint(message.clientId);
      writer.vec(message.stateVector);
      break;
    case 'subscribe':
      writer.varint(SYNC_SUBSCRIBE);
      writer.str(message.docId);
      break;
    case 'update':
      writer.varint(SYNC_UPDATE);
      writer.str(message.docId);
      writer.vec(message.update);
      break;
    case 'ack':
      writer.varint(SYNC_ACK);
      writer.str(message.docId);
      writer.vec(message.stateVector);
      break;
    case 'ping':
      writer.varint(SYNC_PING);
      writer.varint(message.nonce);
      break;
    case 'pong':
      writer.varint(SYNC_PONG);
      writer.varint(message.nonce);
      break;
  }
}

function readSync(reader: Reader): SyncMessage {
  const variant = reader.varint(0xffff_ffff);
  switch (variant) {
    case SYNC_HELLO:
      return {
        type: 'hello',
        protocolVersion: reader.varint(0xffff),
        docId: reader.str(),
        clientId: reader.varint(Number.MAX_SAFE_INTEGER),
        stateVector: reader.vec(),
      };
    case SYNC_SUBSCRIBE:
      return { type: 'subscribe', docId: reader.str() };
    case SYNC_UPDATE:
      return { type: 'update', docId: reader.str(), update: reader.vec() };
    case SYNC_ACK:
      return { type: 'ack', docId: reader.str(), stateVector: reader.vec() };
    case SYNC_PING:
      return { type: 'ping', nonce: reader.varint(Number.MAX_SAFE_INTEGER) };
    case SYNC_PONG:
      return { type: 'pong', nonce: reader.varint(Number.MAX_SAFE_INTEGER) };
    default:
      throw new CollabCodecError(`unknown sync variant ${variant}`);
  }
}

/** Encode one collaboration frame. */
export function encodeCollabMessage(message: CollabMessage): Uint8Array {
  const writer = new Writer();
  switch (message.kind) {
    case 'join':
      writer.varint(COLLAB_JOIN);
      writer.varint(message.protocolVersion);
      writer.str(message.docId);
      writer.varint(message.clientId);
      writer.str(message.displayName);
      writer.vec(message.stateVector);
      writer.option(message.resumeEpoch !== null);
      if (message.resumeEpoch !== null) writer.varint(message.resumeEpoch);
      break;
    case 'welcome': {
      writer.varint(COLLAB_WELCOME);
      writer.varint(message.protocolVersion);
      writer.str(message.docId);
      writer.varint(message.epoch);
      writer.varint(message.online.length);
      for (const presence of message.online) writePresence(writer, presence);
      writer.vec(message.stateVector);
      break;
    }
    case 'presence':
      writer.varint(COLLAB_PRESENCE);
      writePresence(writer, message.presence);
      break;
    case 'leave':
      writer.varint(COLLAB_LEAVE);
      writer.str(message.docId);
      writer.varint(message.clientId);
      break;
    case 'sync':
      writer.varint(COLLAB_SYNC);
      writeSync(writer, message.message);
      break;
    case 'commit':
      writer.varint(COLLAB_COMMIT);
      writer.str(message.docId);
      writer.varint(message.updateId);
      writer.vec(message.update);
      break;
    case 'commitAck':
      writer.varint(COLLAB_COMMIT_ACK);
      writer.str(message.docId);
      writer.varint(message.updateId);
      writer.vec(message.stateVector);
      break;
    case 'comment':
      writer.varint(COLLAB_COMMENT);
      writer.str(message.docId);
      writer.varint(message.opId);
      writer.varint(commentOpIndex(message.op));
      writeCommentRecord(writer, message.record);
      break;
    case 'commentSnapshot':
      writer.varint(COLLAB_COMMENT_SNAPSHOT);
      writer.str(message.docId);
      writer.varint(message.comments.length);
      for (const record of message.comments) writeCommentRecord(writer, record);
      break;
  }
  return writer.finish();
}

/** Decode one collaboration frame. Trailing bytes are rejected. */
export function decodeCollabMessage(bytes: Uint8Array): CollabMessage {
  const reader = new Reader(bytes);
  const variant = reader.varint(0xffff_ffff);
  let message: CollabMessage;
  switch (variant) {
    case COLLAB_JOIN: {
      const protocolVersion = reader.varint(0xffff);
      const docId = reader.str();
      const clientId = reader.varint(Number.MAX_SAFE_INTEGER);
      const displayName = reader.str();
      const stateVector = reader.vec();
      const resumeEpoch = reader.option() ? reader.varint(Number.MAX_SAFE_INTEGER) : null;
      message = { kind: 'join', protocolVersion, docId, clientId, displayName, stateVector, resumeEpoch };
      break;
    }
    case COLLAB_WELCOME: {
      const protocolVersion = reader.varint(0xffff);
      const docId = reader.str();
      const epoch = reader.varint(Number.MAX_SAFE_INTEGER);
      const count = reader.varint(100_000);
      const online: Presence[] = [];
      for (let i = 0; i < count; i += 1) online.push(readPresence(reader));
      message = { kind: 'welcome', protocolVersion, docId, epoch, online, stateVector: reader.vec() };
      break;
    }
    case COLLAB_PRESENCE:
      message = { kind: 'presence', presence: readPresence(reader) };
      break;
    case COLLAB_LEAVE:
      message = { kind: 'leave', docId: reader.str(), clientId: reader.varint(Number.MAX_SAFE_INTEGER) };
      break;
    case COLLAB_SYNC:
      message = { kind: 'sync', message: readSync(reader) };
      break;
    case COLLAB_COMMIT:
      message = {
        kind: 'commit',
        docId: reader.str(),
        updateId: reader.varint(Number.MAX_SAFE_INTEGER),
        update: reader.vec(),
      };
      break;
    case COLLAB_COMMIT_ACK:
      message = {
        kind: 'commitAck',
        docId: reader.str(),
        updateId: reader.varint(Number.MAX_SAFE_INTEGER),
        stateVector: reader.vec(),
      };
      break;
    case COLLAB_COMMENT:
      message = {
        kind: 'comment',
        docId: reader.str(),
        opId: reader.varint(Number.MAX_SAFE_INTEGER),
        op: readCommentOp(reader),
        record: readCommentRecord(reader),
      };
      break;
    case COLLAB_COMMENT_SNAPSHOT: {
      const docId = reader.str();
      const count = reader.varint(100_000);
      const comments: CommentRecord[] = [];
      for (let i = 0; i < count; i += 1) comments.push(readCommentRecord(reader));
      message = { kind: 'commentSnapshot', docId, comments };
      break;
    }
    default:
      throw new CollabCodecError(`unknown collaboration variant ${variant}`);
  }
  if (!reader.done()) {
    throw new CollabCodecError('trailing bytes after collaboration frame');
  }
  return message;
}