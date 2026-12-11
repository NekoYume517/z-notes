import { describe, expect, it } from 'vitest';
import {
  CollabCodecError,
  commentMessage,
  decodeCollabMessage,
  encodeCollabMessage,
  joinMessage,
  type CollabMessage,
  type CommentRecord,
} from './collabProtocol';
import type { Presence } from './collabModel';

const remote: Presence = {
  docId: 'note-1',
  clientId: 2,
  displayName: 'bob',
  color: '#0091ff',
  cursor: { anchor: new Uint8Array([1, 2]), head: new Uint8Array([1, 2]) },
  section: '正文',
  atMs: 1_700,
};

const record: CommentRecord = {
  id: 'c1-1',
  parentId: null,
  anchor: new Uint8Array([0, 0, 0, 4]),
  section: '引言',
  author: 'alice',
  body: '这里需要补充',
  resolved: false,
  deleted: false,
  createdAtMs: 1_000,
  updatedAtMs: 1_000,
};

describe('collab postcard codec', () => {
  it('encodes a sync wrapper with the exact postcard variant order', () => {
    // CollabMessage::Sync = 4, SyncMessage::Ping = 4, nonce 8 as one varint.
    expect(
      Array.from(
        encodeCollabMessage({ kind: 'sync', message: { type: 'ping', nonce: 8 } }),
      ),
    ).toEqual([4, 4, 8]);
    // Join = 0, version 1, doc "n", client 5, name "a", sv [1,2], no epoch.
    expect(
      Array.from(encodeCollabMessage(joinMessage('n', 5, 'a', new Uint8Array([1, 2]), null))),
    ).toEqual([0, 1, 1, 110, 5, 1, 97, 2, 1, 2, 0]);
    // Commit = 5, doc "n", update id 3, update [4,5]; CommitAck = 6.
    expect(
      Array.from(
        encodeCollabMessage({
          kind: 'commit',
          docId: 'n',
          updateId: 3,
          update: new Uint8Array([4, 5]),
        }),
      ),
    ).toEqual([5, 1, 110, 3, 2, 4, 5]);
    expect(
      Array.from(
        encodeCollabMessage({
          kind: 'commitAck',
          docId: 'n',
          updateId: 3,
          stateVector: new Uint8Array([6]),
        }),
      ),
    ).toEqual([6, 1, 110, 3, 1, 6]);
    // Comment = 7, doc "n", op id 2, kind create = 0, record follows.
    const commentBytes = Array.from(
      encodeCollabMessage(commentMessage('n', 2, 'create', { ...record, id: 'r', anchor: new Uint8Array() })),
    );
    expect(commentBytes.slice(0, 5)).toEqual([7, 1, 110, 2, 0]);
    // CommentSnapshot = 8, doc "n", no comments.
    expect(
      Array.from(encodeCollabMessage({ kind: 'commentSnapshot', docId: 'n', comments: [] })),
    ).toEqual([8, 1, 110, 0]);
  });

  it('encodes the comment operation kind in the pinned order', () => {
    for (const [index, op] of (['create', 'reply', 'resolve', 'delete'] as const).entries()) {
      const bytes = encodeCollabMessage(commentMessage('n', 1, op, record));
      // 7 (variant), 1+"n" (doc), 1 (op id), then the kind.
      expect(bytes[4]).toBe(index);
    }
  });

  it('round-trips every envelope variant', () => {
    const frames: CollabMessage[] = [
      joinMessage('note-1', 1, 'alice', new Uint8Array([9]), 3),
      {
        kind: 'welcome',
        protocolVersion: 1,
        docId: 'note-1',
        epoch: 42,
        online: [remote],
        stateVector: new Uint8Array([7]),
      },
      { kind: 'presence', presence: remote },
      { kind: 'presence', presence: { ...remote, cursor: null } },
      { kind: 'leave', docId: 'note-1', clientId: 2 },
      {
        kind: 'sync',
        message: {
          type: 'hello',
          protocolVersion: 1,
          docId: 'note-1',
          clientId: 3,
          stateVector: new Uint8Array([1]),
        },
      },
      { kind: 'sync', message: { type: 'subscribe', docId: 'note-1' } },
      { kind: 'sync', message: { type: 'update', docId: 'note-1', update: new Uint8Array([4, 5]) } },
      { kind: 'sync', message: { type: 'ack', docId: 'note-1', stateVector: new Uint8Array([6]) } },
      { kind: 'sync', message: { type: 'ping', nonce: 12 } },
      { kind: 'sync', message: { type: 'pong', nonce: 12 } },
      {
        kind: 'commit',
        docId: 'note-1',
        updateId: 17,
        update: new Uint8Array([4, 5]),
      },
      {
        kind: 'commitAck',
        docId: 'note-1',
        updateId: 17,
        stateVector: new Uint8Array([6, 7]),
      },
      commentMessage('note-1', 3, 'create', record),
      commentMessage('note-1', 4, 'reply', { ...record, id: 'c2', parentId: 'c1-1', anchor: new Uint8Array() }),
      commentMessage('note-1', 5, 'resolve', { ...record, resolved: true }),
      commentMessage('note-1', 6, 'delete', { ...record, deleted: true }),
      { kind: 'commentSnapshot', docId: 'note-1', comments: [record, { ...record, id: 'c2' }] },
    ];
    for (const frame of frames) {
      expect(decodeCollabMessage(encodeCollabMessage(frame))).toEqual(frame);
    }
  });

  it('rejects truncated, trailing and unknown input', () => {
    expect(() => decodeCollabMessage(new Uint8Array([]))).toThrow(CollabCodecError);
    const valid = encodeCollabMessage({ kind: 'leave', docId: 'n', clientId: 1 });
    expect(() => decodeCollabMessage(valid.subarray(0, valid.length - 1))).toThrow(
      CollabCodecError,
    );
    const trailing = new Uint8Array(valid.length + 1);
    trailing.set(valid);
    expect(() => decodeCollabMessage(trailing)).toThrow(/trailing/);
    expect(() => decodeCollabMessage(new Uint8Array([99]))).toThrow(/variant/);
  });
});