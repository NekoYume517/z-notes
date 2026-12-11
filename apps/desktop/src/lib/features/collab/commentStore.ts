/**
 * Comment replica for the collaboration room (N86).
 *
 * Comments are anchored into the note like a CRDT map entry: a root carries a
 * document anchor, replies point at their root, and resolution is a field
 * toggle. The Rust core keeps the authoritative map inside the note's `yrs`
 * document; on the desktop this store is the local replica, and each change is
 * an application update carried in the existing `Commit` envelope. The wire
 * envelope and postcard codec are reused unchanged; this module only defines
 * the payload of a comment operation.
 *
 * Every operation is idempotent by comment id, so a replayed update after a
 * reconnect neither duplicates a thread nor flips a resolution back.
 */

import type { Comment } from './collabModel';
import { encodePosition, decodePosition, type PositionMapper } from './cursorAnchor';

export type CommentOpKind = 'upsert' | 'resolve' | 'delete';

/** One replicated comment change. */
export interface CommentOp {
  kind: CommentOpKind;
  /** Full record for `upsert` (root creation or reply). */
  comment?: Comment;
  /** Target id for `resolve` / `delete`. */
  id?: string;
  /** New resolution state for `resolve`. */
  resolved?: boolean;
}

const OP_KINDS: readonly CommentOpKind[] = ['upsert', 'resolve', 'delete'];

function encodeAnchor(anchor: Uint8Array): number[] {
  return Array.from(anchor);
}

/**
 * Encode one comment operation.
 *
 * A compact JSON payload is enough: it is carried as an opaque application
 * update inside `Commit`, and both desktop replicas read the same shape. It is
 * never handed to the Rust core as a document update.
 */
export function encodeCommentOp(op: CommentOp): Uint8Array {
  const payload = {
    k: op.kind,
    c: op.comment
      ? { ...op.comment, anchor: encodeAnchor(op.comment.anchor) }
      : null,
    i: op.id ?? null,
    r: op.resolved ?? null,
  };
  return new TextEncoder().encode(JSON.stringify(payload));
}

/** Decode a comment operation, rejecting anything malformed. */
export function decodeCommentOp(bytes: Uint8Array): CommentOp {
  const raw: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!raw || typeof raw !== 'object') throw new Error('comment op is not an object');
  const record = raw as { k?: unknown; c?: unknown; i?: unknown; r?: unknown };
  const kind = record.k as CommentOpKind;
  if (!OP_KINDS.includes(kind)) throw new Error(`unknown comment op ${String(kind)}`);
  if (kind === 'upsert') {
    const comment = decodeComment(record.c);
    if (!comment) throw new Error('upsert without a comment record');
    return { kind, comment };
  }
  if (typeof record.i !== 'string') throw new Error('comment op without an id');
  if (kind === 'resolve') {
    return { kind, id: record.i, resolved: record.r === true };
  }
  return { kind, id: record.i };
}

function decodeComment(value: unknown): Comment | null {
  if (!value || typeof value !== 'object') return null;
  const c = value as Record<string, unknown>;
  if (typeof c.id !== 'string') return null;
  const anchor = Array.isArray(c.anchor) ? Uint8Array.from(c.anchor as number[]) : new Uint8Array();
  return {
    id: c.id,
    parentId: typeof c.parentId === 'string' ? c.parentId : null,
    anchor,
    body: typeof c.body === 'string' ? c.body : '',
    author: typeof c.author === 'string' ? c.author : '',
    createdAtMs: typeof c.createdAtMs === 'number' ? c.createdAtMs : 0,
    resolved: c.resolved === true,
    deleted: c.deleted === true,
  };
}

/**
 * Merge one operation into a comment list.
 *
 * Returns the *same* array when nothing changed, so callers can detect a
 * replayed update cheaply. Upserts replace by id (creation, reply edits),
 * resolve toggles one record, delete marks a tombstone.
 */
export function applyCommentOp(comments: readonly Comment[], op: CommentOp): readonly Comment[] {
  switch (op.kind) {
    case 'upsert': {
      const incoming = op.comment;
      if (!incoming) return comments;
      const index = comments.findIndex((comment) => comment.id === incoming.id);
      if (index === -1) return [...comments, incoming];
      const next = comments.slice();
      next[index] = { ...comments[index], ...incoming };
      return next;
    }
    case 'resolve': {
      let changed = false;
      const next = comments.map((comment) => {
        if (comment.id !== op.id || comment.resolved === (op.resolved === true)) return comment;
        changed = true;
        return { ...comment, resolved: op.resolved === true };
      });
      return changed ? next : comments;
    }
    case 'delete': {
      let changed = false;
      const next = comments.map((comment) => {
        if (comment.id !== op.id || comment.deleted) return comment;
        changed = true;
        return { ...comment, deleted: true };
      });
      return changed ? next : comments;
    }
  }
}

/** The local comment replica: an observable, idempotent comment list. */
export class CommentStore {
  private comments: readonly Comment[] = [];
  private readonly listeners = new Set<() => void>();

  get snapshot(): readonly Comment[] {
    return this.comments;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Apply a wire update; malformed payloads are ignored, not thrown. */
  apply(bytes: Uint8Array): boolean {
    let op: CommentOp;
    try {
      op = decodeCommentOp(bytes);
    } catch {
      return false;
    }
    return this.applyOp(op);
  }

  /** Apply a decoded operation locally and notify observers on change. */
  applyOp(op: CommentOp): boolean {
    const next = applyCommentOp(this.comments, op);
    if (next === this.comments) return false;
    this.comments = next;
    for (const listener of this.listeners) listener();
    return true;
  }

  /** Shift every anchor through a local edit mapping. */
  remapAnchors(map: PositionMapper): void {
    let changed = false;
    const next = this.comments.map((comment) => {
      const pos = decodePosition(comment.anchor);
      if (pos === null) return comment;
      const moved = Math.max(0, Math.trunc(map(pos, 1)));
      if (moved === pos) return comment;
      changed = true;
      return { ...comment, anchor: encodePosition(moved) };
    });
    if (changed) {
      this.comments = next;
      for (const listener of this.listeners) listener();
    }
  }

  clear(): void {
    if (this.comments.length === 0) return;
    this.comments = [];
    for (const listener of this.listeners) listener();
  }
}



