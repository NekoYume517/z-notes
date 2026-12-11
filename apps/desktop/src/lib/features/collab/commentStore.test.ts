import { describe, expect, it, vi } from 'vitest';

import { CommentStore, applyCommentOp, decodeCommentOp, encodeCommentOp } from './commentStore';
import type { CommentOp } from './commentStore';
import type { Comment } from './collabModel';
import { encodePosition } from './cursorAnchor';

function comment(id: string, overrides: Partial<Comment> = {}): Comment {
  return {
    id,
    parentId: null,
    anchor: encodePosition(5),
    body: id,
    author: 'alice',
    createdAtMs: 1_000,
    resolved: false,
    deleted: false,
    ...overrides,
  };
}

describe('comment operation codec', () => {
  it('round-trips an upsert with the anchor bytes intact', () => {
    const op: CommentOp = { kind: 'upsert', comment: comment('root') };
    expect(decodeCommentOp(encodeCommentOp(op))).toEqual(op);
  });

  it('round-trips resolve and delete operations', () => {
    expect(decodeCommentOp(encodeCommentOp({ kind: 'resolve', id: 'r', resolved: true }))).toEqual({
      kind: 'resolve',
      id: 'r',
      resolved: true,
    });
    expect(decodeCommentOp(encodeCommentOp({ kind: 'delete', id: 'r' }))).toEqual({
      kind: 'delete',
      id: 'r',
    });
  });

  it('rejects malformed payloads', () => {
    expect(() => decodeCommentOp(new TextEncoder().encode('not json'))).toThrow();
    expect(() => decodeCommentOp(new TextEncoder().encode('{"k":"nope"}'))).toThrow();
    expect(() => decodeCommentOp(new TextEncoder().encode('{"k":"upsert","c":null}'))).toThrow();
  });
});

describe('applyCommentOp', () => {
  it('adds a root, a reply, resolves, and is idempotent on replay', () => {
    let comments = applyCommentOp([], { kind: 'upsert', comment: comment('root') });
    expect(comments.map((c) => c.id)).toEqual(['root']);

    comments = applyCommentOp(comments, {
      kind: 'upsert',
      comment: comment('reply', { parentId: 'root', createdAtMs: 2_000 }),
    });
    expect(comments).toHaveLength(2);

    const resolved = applyCommentOp(comments, { kind: 'resolve', id: 'root', resolved: true });
    expect(resolved.find((c) => c.id === 'root')?.resolved).toBe(true);

    // Replaying the same resolve changes nothing (same array identity).
    expect(applyCommentOp(resolved, { kind: 'resolve', id: 'root', resolved: true })).toBe(resolved);
    // An unrelated resolve also leaves the array untouched.
    expect(applyCommentOp(resolved, { kind: 'resolve', id: 'missing', resolved: true })).toBe(
      resolved,
    );
  });

  it('replaces an existing record on upsert by id', () => {
    const first = applyCommentOp([], { kind: 'upsert', comment: comment('root', { body: 'old' }) });
    const second = applyCommentOp(first, {
      kind: 'upsert',
      comment: comment('root', { body: 'new' }),
    });
    expect(second).toHaveLength(1);
    expect(second[0].body).toBe('new');
  });
});

describe('CommentStore', () => {
  it('notifies once per real change and ignores malformed updates', () => {
    const store = new CommentStore();
    const listener = vi.fn();
    store.subscribe(listener);

    expect(store.apply(encodeCommentOp({ kind: 'upsert', comment: comment('root') }))).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(store.apply(new TextEncoder().encode('garbage'))).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('remaps anchors through an edit without touching other fields', () => {
    const store = new CommentStore();
    store.applyOp({ kind: 'upsert', comment: comment('root', { anchor: encodePosition(10) }) });
    store.remapAnchors((pos) => pos + 3);
    expect(store.snapshot[0].anchor).toEqual(encodePosition(13));
    expect(store.snapshot[0].body).toBe('root');
  });

  it('clears on teardown', () => {
    const store = new CommentStore();
    store.applyOp({ kind: 'upsert', comment: comment('root') });
    store.clear();
    expect(store.snapshot).toHaveLength(0);
  });
});



