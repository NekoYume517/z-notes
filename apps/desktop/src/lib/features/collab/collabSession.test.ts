import { describe, expect, it, vi } from 'vitest';

import {
  decodeCollabMessage,
  encodeCollabMessage,
  type CollabMessage,
  type CommentOpKind,
} from './collabProtocol';
import { CollabSession } from './collabSession';
import type { CollabRoomConfig } from './collabSession';
import { CommentStore } from './commentStore';
import { cursorColor, type Comment, type Presence } from './collabModel';
import { decodeCursor, encodeCursor, encodePosition } from './cursorAnchor';
import { PRESENCE_HEARTBEAT_MS, type CollabTransportHooks } from './collabClient';

interface Member {
  send: (bytes: Uint8Array) => void;
  presence: Presence | null;
}

/**
 * A minimal in-memory collaboration server for two-client tests.
 *
 * It speaks the same postcard envelope the real server does: Join -> Welcome
 * with the online snapshot, then the comment snapshot; Presence fan-out;
 * Commit -> CommitAck to the author plus a Sync(Update) broadcast to the
 * others; and a Comment operation stored by *this* hub, which then broadcasts
 * the canonical record to everyone **including the author** — exactly the real
 * server's N87 channel.
 */
class MemHub {
  private readonly rooms = new Map<string, Map<number, Member>>();
  private readonly comments = new Map<string, CommentStore>();
  readonly commitsByClient = new Map<number, number>();
  readonly commentOpsByClient = new Map<number, number>();
  /** The `record` exactly as each client put it on the wire. */
  readonly commentRecordsByClient = new Map<number, Comment[]>();
  private time = 10_000;

  factory(clientId: number): CollabRoomConfig['transportFactory'] {
    return (_url, _token, hooks) => {
      hooks.onOpen();
      return {
        send: (bytes) => this.handle(clientId, bytes, hooks),
        close: () => {
          this.leave(clientId);
          hooks.onClose('closed by client');
        },
      };
    };
  }

  private room(docId: string): Map<number, Member> {
    let members = this.rooms.get(docId);
    if (!members) {
      members = new Map();
      this.rooms.set(docId, members);
    }
    return members;
  }

  private handle(clientId: number, bytes: Uint8Array, hooks: CollabTransportHooks): void {
    const message = decodeCollabMessage(bytes);
    const docId = docIdOf(message);
    if (docId === null) return;
    const members = this.room(docId);
    switch (message.kind) {
      case 'join': {
        const presence: Presence = {
          docId,
          clientId,
          displayName: message.displayName,
          color: cursorColor(clientId),
          cursor: null,
          section: '正文',
          atMs: 1,
        };
        const online = [...members.values()]
          .map((member) => member.presence)
          .filter((row): row is Presence => row !== null);
        members.set(clientId, { send: (out) => hooks.onMessage(out), presence });
        this.send(clientId, docId, {
          kind: 'welcome',
          protocolVersion: 1,
          docId,
          epoch: 1,
          online,
          stateVector: new Uint8Array(),
        });
        this.send(clientId, docId, {
          kind: 'commentSnapshot',
          docId,
          comments: [...this.commentStore(docId).snapshot],
        });
        this.broadcast(docId, clientId, { kind: 'presence', presence });
        break;
      }
      case 'presence': {
        const member = members.get(clientId);
        if (member) member.presence = { ...message.presence };
        this.broadcast(docId, clientId, message);
        break;
      }
      case 'leave':
        members.delete(clientId);
        this.broadcast(docId, clientId, message);
        break;
      case 'commit': {
        this.commitsByClient.set(clientId, (this.commitsByClient.get(clientId) ?? 0) + 1);
        this.send(clientId, docId, {
          kind: 'commitAck',
          docId,
          updateId: message.updateId,
          stateVector: new Uint8Array(),
        });
        this.broadcast(docId, clientId, {
          kind: 'sync',
          message: { type: 'update', docId, update: message.update },
        });
        break;
      }
      case 'comment': {
        this.commentOpsByClient.set(clientId, (this.commentOpsByClient.get(clientId) ?? 0) + 1);
        const sent = this.commentRecordsByClient.get(clientId) ?? [];
        sent.push(message.record);
        this.commentRecordsByClient.set(clientId, sent);
        // Like the real server: the author is the sender's registered identity,
        // never the `author` inside the frame.
        const author = members.get(clientId)?.presence?.displayName ?? '';
        const canonical = this.applyComment(docId, message.op, message.record, author);
        // Broadcast to everyone, author included: the canonical record is the
        // acknowledgement.
        this.broadcast(docId, -1, {
          kind: 'comment',
          docId,
          opId: message.opId,
          op: message.op,
          record: canonical,
        });
        break;
      }
      default:
        break;
    }
  }

  private applyComment(
    docId: string,
    op: CommentOpKind,
    record: Comment,
    author: string,
  ): Comment {
    this.time += 1;
    const store = this.commentStore(docId);
    const existing = store.snapshot.find((comment) => comment.id === record.id);
    if (op === 'resolve') {
      const next = { ...(existing ?? record), resolved: record.resolved, updatedAtMs: this.time };
      store.upsert(next);
      return next;
    }
    if (op === 'delete') {
      const next = { ...(existing ?? record), deleted: true, updatedAtMs: this.time };
      store.upsert(next);
      return next;
    }
    if (existing) return existing;
    const canonical = {
      ...record,
      author,
      createdAtMs: this.time,
      updatedAtMs: this.time,
    };
    store.upsert(canonical);
    return canonical;
  }

  private leave(clientId: number): void {
    for (const [docId, members] of this.rooms) {
      if (members.delete(clientId)) {
        this.broadcast(docId, clientId, { kind: 'leave', docId, clientId });
      }
    }
  }

  private send(clientId: number, docId: string, message: CollabMessage): void {
    this.room(docId).get(clientId)?.send(encodeCollabMessage(message));
  }

  private broadcast(docId: string, except: number, message: CollabMessage): void {
    const bytes = encodeCollabMessage(message);
    for (const [clientId, member] of this.room(docId)) {
      if (clientId !== except) member.send(bytes);
    }
  }

  commentStore(docId: string): CommentStore {
    let store = this.comments.get(docId);
    if (!store) {
      store = new CommentStore();
      this.comments.set(docId, store);
    }
    return store;
  }
}

function docIdOf(message: CollabMessage): string | null {
  switch (message.kind) {
    case 'join':
    case 'welcome':
    case 'leave':
    case 'commit':
    case 'commitAck':
    case 'comment':
    case 'commentSnapshot':
      return message.docId;
    case 'presence':
      return message.presence.docId;
    case 'sync':
      return 'docId' in message.message ? message.message.docId : null;
  }
}

function config(overrides: Partial<CollabRoomConfig> = {}): CollabRoomConfig {
  return {
    docId: 'note-1',
    serverUrl: 'ws://hub',
    token: 'tok',
    role: 'write',
    displayName: 'alice',
    clientId: 1,
    heartbeatMs: 0,
    autoReconnect: false,
    now: () => 1_000,
    ...overrides,
  };
}

function welcome(online: Presence[] = []): CollabMessage {
  return {
    kind: 'welcome',
    protocolVersion: 1,
    docId: 'note-1',
    epoch: 1,
    online,
    stateVector: new Uint8Array(),
  };
}

function solo(overrides: Partial<CollabRoomConfig> = {}) {
  const sent: CollabMessage[] = [];
  let captured: CollabTransportHooks | null = null;
  const session = new CollabSession(
    config({
      transportFactory: (_url, _token, hooks) => {
        captured = hooks;
        hooks.onOpen();
        return {
          send: (bytes) => sent.push(decodeCollabMessage(bytes)),
          close: () => hooks.onClose('closed'),
        };
      },
      ...overrides,
    }),
  );
  return {
    session,
    sent,
    deliver: (message: CollabMessage) => captured?.onMessage(encodeCollabMessage(message)),
  };
}

function peer(clientId: number, overrides: Partial<Presence> = {}): Presence {
  return {
    docId: 'note-1',
    clientId,
    displayName: `peer-${clientId}`,
    color: cursorColor(clientId),
    cursor: null,
    section: '正文',
    atMs: 1_000,
    ...overrides,
  };
}

describe('two-client integration through the hub', () => {
  it('welcomes both peers and mirrors each other online', () => {
    const hub = new MemHub();
    const alice = new CollabSession(config({ clientId: 1, transportFactory: hub.factory(1) }));
    const bob = new CollabSession(
      config({ clientId: 2, displayName: 'bob', transportFactory: hub.factory(2) }),
    );
    alice.connect();
    bob.connect();

    expect(alice.state).toBe('online');
    expect(bob.state).toBe('online');
    expect(alice.snapshot.presence.map((p) => p.clientId)).toEqual([2]);
    expect(bob.snapshot.presence.map((p) => p.clientId)).toEqual([1]);
  });

  it('broadcasts a local selection so the peer sees the caret and section', () => {
    const hub = new MemHub();
    const alice = new CollabSession(config({ clientId: 1, transportFactory: hub.factory(1) }));
    const bob = new CollabSession(
      config({ clientId: 2, displayName: 'bob', transportFactory: hub.factory(2) }),
    );
    alice.connect();
    bob.connect();

    alice.sendSelection(encodeCursor({ anchor: 1, head: 4 }), '第二段');
    const seen = bob.snapshot.presence.find((p) => p.clientId === 1);
    expect(seen?.cursor).not.toBeNull();
    expect(decodeCursor(seen!.cursor)).toEqual({ anchor: 1, head: 4 });
    expect(seen?.section).toBe('第二段');
  });

  it('delivers a comment across clients through the server channel', () => {
    // N87: comments travel as their own Comment frame, the hub is the authority
    // and the canonical record is broadcast back to both peers (author too).
    const hub = new MemHub();
    const alice = new CollabSession(config({ clientId: 1, transportFactory: hub.factory(1) }));
    const bob = new CollabSession(
      config({ clientId: 2, displayName: 'bob', transportFactory: hub.factory(2) }),
    );
    alice.connect();
    bob.connect();

    const root = alice.addComment(encodePosition(3), '这里需要补充', '第一段');
    expect(root).not.toBeNull();
    expect(hub.commentOpsByClient.get(1)).toBe(1);
    // Neither client sends a document Commit for a comment.
    expect(hub.commitsByClient.get(1) ?? 0).toBe(0);

    // A sees its canonical copy; B receives and can render the same thread.
    for (const session of [alice, bob]) {
      const threads = session.snapshot.threads;
      expect(threads).toHaveLength(1);
      expect(threads[0].root.id).toBe(root!.id);
      expect(threads[0].root.body).toBe('这里需要补充');
      expect(threads[0].root.section).toBe('第一段');
      expect(session.snapshot.comments[0].createdAtMs).toBeGreaterThan(0);
    }

    // B replies and resolves; both sides converge on the server's state.
    const reply = bob.reply(root!.id, '收到', '');
    expect(reply).not.toBeNull();
    expect(hub.commentOpsByClient.get(2)).toBe(1);
    for (const session of [alice, bob]) {
      const thread = session.snapshot.threads[0];
      expect(thread.replies.map((item) => item.body)).toEqual(['收到']);
      expect(thread.root.resolved).toBe(false);
    }

    expect(bob.resolve(root!.id, true)).toBe(true);
    expect(hub.commentOpsByClient.get(2)).toBe(2);
    for (const session of [alice, bob]) {
      expect(session.snapshot.threads[0].root.resolved).toBe(true);
    }

    // A late joiner gets the snapshot instead of a replay.
    const late = new CollabSession(
      config({ clientId: 3, displayName: 'carol', transportFactory: hub.factory(3) }),
    );
    late.connect();
    expect(late.snapshot.threads).toHaveLength(1);
    expect(late.snapshot.threads[0].root.resolved).toBe(true);
    expect(late.snapshot.threads[0].replies).toHaveLength(1);
  });

  it('never proposes a local displayName as the comment author', () => {
    // N87 rework: authorship is the server's to assign. The client leaves the
    // field empty on the wire; the canonical record carries the identity the
    // server resolved for that session.
    const hub = new MemHub();
    const alice = new CollabSession(config({ clientId: 1, transportFactory: hub.factory(1) }));
    const bob = new CollabSession(
      config({ clientId: 2, displayName: 'bob', transportFactory: hub.factory(2) }),
    );
    alice.connect();
    bob.connect();

    const root = alice.addComment(encodePosition(2), '正文评论', '第一段');
    expect(root).not.toBeNull();
    expect(hub.commentRecordsByClient.get(1)![0].author).toBe('');
    expect(alice.snapshot.comments[0].author).toBe('alice');

    bob.reply(root!.id, '回复', '');
    expect(hub.commentRecordsByClient.get(2)![0].author).toBe('');
    expect(alice.snapshot.comments.find((item) => item.parentId === root!.id)?.author).toBe(
      'bob',
    );
  });

  it('rebuilds the panel from the server snapshot after a reconnect', () => {
    const hub = new MemHub();
    const alice = new CollabSession(
      config({ clientId: 1, autoReconnect: false, transportFactory: hub.factory(1) }),
    );
    const bob = new CollabSession(
      config({ clientId: 2, displayName: 'bob', autoReconnect: false, transportFactory: hub.factory(2) }),
    );
    alice.connect();
    bob.connect();

    bob.addComment(encodePosition(2), '在线时新增', '');
    expect(alice.snapshot.comments).toHaveLength(1);

    // Alice drops; bob adds a second thread while she is away.
    alice.disconnect();
    bob.addComment(encodePosition(4), '离线期间新增', '');
    expect(alice.snapshot.comments).toHaveLength(1);

    // Rejoining replaces the mirror with the server snapshot: both threads.
    alice.connect();
    expect(alice.snapshot.comments.map((comment) => comment.body).sort()).toEqual([
      '在线时新增',
      '离线期间新增',
    ]);
    alice.dispose();
    bob.dispose();
  });

  it('sends a rejected comment exactly once and never retries it', () => {
    // The server rejects a comment with 1008; the client must not queue it or
    // resend it after reconnecting (the N87 failure mode was an endless loop).
    const sent: CollabMessage[] = [];
    let hooks: CollabTransportHooks | null = null;
    const session = new CollabSession(
      config({
        autoReconnect: false,
        transportFactory: (_url, _token, h) => {
          hooks = h;
          h.onOpen();
          return {
            send: (bytes) => {
              const message = decodeCollabMessage(bytes);
              sent.push(message);
              if (message.kind === 'comment') h.onClose('read-only session cannot write');
            },
            close: () => {},
          };
        },
      }),
    );
    session.connect();
    hooks!.onMessage(
      encodeCollabMessage(welcome()),
    );

    const created = session.addComment(encodePosition(1), '被拒绝');
    expect(created).not.toBeNull();
    expect(sent.filter((frame) => frame.kind === 'comment')).toHaveLength(1);
    expect(session.state).toBe('offline');
    // The mirror never received the record: the UI shows nothing that failed.
    expect(session.snapshot.comments).toHaveLength(0);

    // Reconnecting does not replay it.
    session.connect();
    hooks!.onMessage(
      encodeCollabMessage(welcome()),
    );
    expect(sent.filter((frame) => frame.kind === 'comment')).toHaveLength(1);
    expect(session.snapshot.comments).toHaveLength(0);
    session.dispose();
  });

  it('does not send a comment before the handshake completes', () => {
    const { session, sent } = solo();
    session.connect();
    expect(session.addComment(encodePosition(1), '还连不上')).toBeNull();
    expect(sent.filter((frame) => frame.kind === 'comment')).toHaveLength(0);
  });
});

describe('handshake gating, heartbeat and remap', () => {
  it('does not put a single frame on the wire before the socket is OPEN', () => {
    const sent: CollabMessage[] = [];
    let captured: CollabTransportHooks | null = null;
    const session = new CollabSession(
      config({
        transportFactory: (_url, _token, hooks) => {
          captured = hooks;
          return {
            send: (bytes) => sent.push(decodeCollabMessage(bytes)),
            close: () => {},
          };
        },
      }),
    );
    session.connect();
    expect(sent).toHaveLength(0);
    captured!.onOpen();
    expect(sent.map((frame) => frame.kind)).toEqual(['join']);
    session.dispose();
  });

  it('forwards a peer document update to the host instead of the comment replica', () => {
    const applied: Uint8Array[] = [];
    const { session, deliver } = solo({
      onRemoteUpdate: (bytes: Uint8Array) => applied.push(bytes),
    });
    session.connect();
    deliver(welcome());
    deliver({
      kind: 'sync',
      message: { type: 'update', docId: 'note-1', update: new Uint8Array([9, 9]) },
    });
    expect(applied).toHaveLength(1);
    expect(Array.from(applied[0])).toEqual([9, 9]);
    expect(session.snapshot.comments).toHaveLength(0);
  });

  it('withholds presence until Welcome, then re-announces the last selection', () => {
    const { session, sent, deliver } = solo();
    session.connect();
    expect(sent.map((f) => f.kind)).toEqual(['join']);

    // A selection before the handshake is remembered, never sent.
    session.sendSelection(encodeCursor({ anchor: 2, head: 2 }), '标题');
    expect(sent.some((f) => f.kind === 'presence')).toBe(false);

    deliver(welcome());
    const presence = sent.filter((f) => f.kind === 'presence');
    expect(presence).toHaveLength(1);
    if (presence[0].kind === 'presence') {
      expect(decodeCursor(presence[0].presence.cursor)).toEqual({ anchor: 2, head: 2 });
      expect(presence[0].presence.section).toBe('标题');
    }
  });

  it('re-announces presence on the default 15 s heartbeat', () => {
    expect(PRESENCE_HEARTBEAT_MS).toBe(15_000);
    vi.useFakeTimers();
    try {
      const { session, sent, deliver } = solo({ heartbeatMs: 15_000 });
      session.connect();
      deliver(welcome());
      sent.length = 0;
      vi.advanceTimersByTime(15_000);
      expect(sent.filter((f) => f.kind === 'presence')).toHaveLength(1);
      session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves a cached remote cursor through a local edit mapping', () => {
    const { session, deliver } = solo();
    session.connect();
    deliver(welcome());
    deliver({ kind: 'presence', presence: peer(2, { cursor: encodeCursor({ anchor: 5, head: 9 }) }) });

    session.applyLocalMapping((pos) => (pos >= 6 ? pos + 2 : pos));
    const seen = session.snapshot.presence.find((p) => p.clientId === 2);
    expect(decodeCursor(seen!.cursor)).toEqual({ anchor: 5, head: 11 });
  });
});

describe('read-only sessions', () => {
  it('refuses every comment write and never sends an update', () => {
    const hub = new MemHub();
    const viewer = new CollabSession(
      config({ clientId: 3, role: 'read', displayName: 'viewer', transportFactory: hub.factory(3) }),
    );
    viewer.connect();

    expect(viewer.addComment(encodePosition(1), '不应该存在')).toBeNull();
    expect(viewer.reply('root', '也不应该')).toBeNull();
    expect(() => viewer.resolve('root', true)).not.toThrow();
    expect(hub.commitsByClient.get(3) ?? 0).toBe(0);
    expect(viewer.snapshot.comments).toHaveLength(0);
  });

  it('still sees peers and may broadcast its own cursor', () => {
    const hub = new MemHub();
    const writer = new CollabSession(config({ clientId: 1, transportFactory: hub.factory(1) }));
    const viewer = new CollabSession(
      config({ clientId: 3, role: 'read', transportFactory: hub.factory(3) }),
    );
    writer.connect();
    viewer.connect();
    expect(viewer.snapshot.presence.map((p) => p.clientId)).toEqual([1]);

    viewer.sendSelection(encodeCursor({ anchor: 0, head: 0 }), '正文');
    const seen = writer.snapshot.presence.find((p) => p.clientId === 3);
    expect(seen).toBeDefined();
  });
});



