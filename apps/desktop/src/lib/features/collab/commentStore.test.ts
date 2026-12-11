import { describe, expect, it, vi } from 'vitest';

import { CommentStore, mergeCommentRecord, replaceComments } from './commentStore';
import type { Comment } from './collabModel';
import { encodePosition } from './cursorAnchor';

function comment(id: string, overrides: Partial<Comment> = {}): Comment {
  return {
    id,
    parentId: null,
    anchor: encodePosition(5),
    section: '正文',
    body: id,
    author: 'alice',
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    resolved: false,
    deleted: false,
    ...overrides,
  };
}

describe('mergeCommentRecord', () => {
  it('adds a root, a reply, resolves, and is idempotent on replay', () => {
    let comments = mergeCommentRecord([], comment('root'));
    expect(comments.map((c) => c.id)).toEqual(['root']);

    comments = mergeCommentRecord(comments, comment('reply', { parentId: 'root', createdAtMs: 2_000 }));
    expect(comments).toHaveLength(2);

    const resolved = mergeCommentRecord(
      comments,
      comment('root', { resolved: true, updatedAtMs: 3_000 }),
    );
    expect(resolved.find((c) => c.id === 'root')?.resolved).toBe(true);

    // Replaying the same canonical record changes nothing (same identity).
    expect(mergeCommentRecord(resolved, comment('root', { resolved: true, updatedAtMs: 3_000 }))).toBe(
      resolved,
    );
    // An unrelated record leaves the array untouched.
    expect(mergeCommentRecord(resolved, comment('missing', { createdAtMs: 9_000 }))).not.toBe(
      resolved,
    );
  });

  it('replaces a record on a newer update and keeps creation order', () => {
    const first = mergeCommentRecord([], comment('root', { body: 'old' }));
    const second = mergeCommentRecord(first, comment('root', { body: 'new', updatedAtMs: 2_000 }));
    expect(second).toHaveLength(1);
    expect(second[0].body).toBe('new');

    const withEarlier = mergeCommentRecord(
      second,
      comment('earlier', { createdAtMs: 500 }),
    );
    expect(withEarlier.map((c) => c.id)).toEqual(['earlier', 'root']);
  });

  it('never lets a stale frame undo a newer resolve or delete', () => {
    const resolved = [comment('root', { resolved: true, updatedAtMs: 5_000 })];
    expect(mergeCommentRecord(resolved, comment('root', { updatedAtMs: 4_000 }))).toBe(resolved);

    const deleted = [comment('root', { deleted: true, updatedAtMs: 5_000 })];
    // Same timestamp, no delete bit: the tombstone still wins.
    expect(mergeCommentRecord(deleted, comment('root', { updatedAtMs: 5_000 }))).toBe(deleted);
  });
});

describe('replaceComments', () => {
  it('takes the server snapshot and detects a replay', () => {
    const snapshot = [comment('root'), comment('reply', { parentId: 'root', createdAtMs: 2_000 })];
    const replaced = replaceComments([], snapshot);
    expect(replaced.map((c) => c.id)).toEqual(['root', 'reply']);
    expect(replaceComments(replaced, snapshot)).toBe(replaced);
    // A local record the server does not know is dropped: the server is the
    // authority, not a merge partner.
    expect(replaceComments([comment('phantom')], snapshot).map((c) => c.id)).toEqual([
      'root',
      'reply',
    ]);
  });
});

describe('CommentStore', () => {
  it('notifies once per real change', () => {
    const store = new CommentStore();
    const listener = vi.fn();
    store.subscribe(listener);

    expect(store.upsert(comment('root'))).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(store.upsert(comment('root'))).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(store.replaceAll([comment('root')])).toBe(false);
    expect(store.replaceAll([comment('root'), comment('reply', { parentId: 'root' })])).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('remaps anchors through an edit without touching other fields', () => {
    const store = new CommentStore();
    store.upsert(comment('root', { anchor: encodePosition(10) }));
    store.remapAnchors((pos) => pos + 3);
    expect(store.snapshot[0].anchor).toEqual(encodePosition(13));
    expect(store.snapshot[0].body).toBe('root');
  });

  it('clears on teardown', () => {
    const store = new CommentStore();
    store.upsert(comment('root'));
    store.clear();
    expect(store.snapshot).toHaveLength(0);
  });
});