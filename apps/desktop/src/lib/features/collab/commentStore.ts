/**
 * Comment replica for the collaboration room (N87).
 *
 * The server is the authority for comments: it stores them, validates the
 * caller's permission and broadcasts the canonical record; on join (and after a
 * catch-up) it sends the whole visible list as a snapshot. This store is the
 * client's mirror of exactly that list — there is no local write path and no
 * outbox, so a rejected operation can never be queued and replayed.
 *
 * Anchors are opaque to the server. The editor stores the ProseMirror document
 * position of the commented text and moves it through each transaction mapping
 * (and through the text remap after a remote edit), so a thread follows its
 * sentence while the document changes.
 */

import type { Comment } from './collabModel';
import { decodePosition, encodePosition, type PositionMapper } from './cursorAnchor';

function orderKey(comment: Comment): string {
  // Deterministic display order: creation time, then id.
  return `${String(comment.createdAtMs).padStart(16, '0')}\u0000${comment.id}`;
}

function sameComment(a: Comment, b: Comment): boolean {
  return (
    a.id === b.id &&
    a.parentId === b.parentId &&
    a.section === b.section &&
    a.body === b.body &&
    a.author === b.author &&
    a.resolved === b.resolved &&
    a.deleted === b.deleted &&
    a.createdAtMs === b.createdAtMs &&
    a.updatedAtMs === b.updatedAtMs &&
    a.anchor.length === b.anchor.length &&
    a.anchor.every((byte, index) => byte === b.anchor[index])
  );
}

/**
 * Merge one canonical record into a comment list.
 *
 * Returns the *same* array when nothing changed, so a replay is cheap to
 * detect. The newest `updatedAtMs` wins; a tombstone is never undone by an
 * older frame, and an equal-timestamp non-delete never resurrects a delete.
 */
export function mergeCommentRecord(
  comments: readonly Comment[],
  record: Comment,
): readonly Comment[] {
  const index = comments.findIndex((comment) => comment.id === record.id);
  if (index === -1) {
    return [...comments, record].sort((a, b) =>
      orderKey(a) < orderKey(b) ? -1 : orderKey(a) > orderKey(b) ? 1 : 0,
    );
  }
  const existing = comments[index];
  if (existing.updatedAtMs > record.updatedAtMs) return comments;
  if (record.updatedAtMs === existing.updatedAtMs && existing.deleted && !record.deleted) {
    return comments;
  }
  if (sameComment(existing, record)) return comments;
  const next = comments.slice();
  next[index] = record;
  return next;
}

/** Replace the whole list with the server snapshot (idempotent). */
export function replaceComments(
  comments: readonly Comment[],
  snapshot: readonly Comment[],
): readonly Comment[] {
  const next = snapshot
    .slice()
    .sort((a, b) => (orderKey(a) < orderKey(b) ? -1 : orderKey(a) > orderKey(b) ? 1 : 0));
  if (next.length === comments.length && next.every((comment, index) => sameComment(comment, comments[index]))) {
    return comments;
  }
  return next;
}

/** The local mirror of the server's comment list. */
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

  private commit(next: readonly Comment[]): boolean {
    if (next === this.comments) return false;
    this.comments = next;
    for (const listener of this.listeners) listener();
    return true;
  }

  /** Apply one canonical record broadcast by the server. */
  upsert(record: Comment): boolean {
    return this.commit(mergeCommentRecord(this.comments, record));
  }

  /** Replace the mirror with the server's snapshot (after Welcome/catch-up). */
  replaceAll(records: readonly Comment[]): boolean {
    return this.commit(replaceComments(this.comments, records));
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
    if (changed) this.commit(next);
  }

  clear(): void {
    this.commit([]);
  }
}