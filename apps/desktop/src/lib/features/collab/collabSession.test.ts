import { describe, expect, it, vi } from 'vitest';

import {
  decodeCollabMessage,
  encodeCollabMessage,
  type CollabMessage,
} from './collabProtocol';
import { CollabSession } from './collabSession';
import type { CollabRoomConfig } from './collabSession';
import { CommentStore } from './commentStore';
import { cursorColor, type Presence } from './collabModel';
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
 * with the online snapshot, Presence fan-out, Commit -> CommitAck to the
 * author plus a Sync(Update) broadcast to the others, and comment updates
 * applied to a shared replica (the stand-in for the server's `yrs` map).
 */
class MemHub {
  private readonly rooms = new Map<string, Map<number, Member>>();
  private readonly comments = new Map<string, CommentStore>();
  readonly commitsByClient = new Map<number, number>();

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
        this.commentStore(docId).apply(message.update);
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
      default:
        break;
    }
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

  it('keeps comments local: no comment operation ever reaches the server', () => {
    // N86: the real server treats a Commit payload as a yrs document update and
    // closes the socket (1008) for anything else, so comment operations must not
    // leave the session. N87 is the node that puts them on the wire.
    const hub = new MemHub();
    const alice = new CollabSession(config({ clientId: 1, transportFactory: hub.factory(1) }));
    const bob = new CollabSession(
      config({ clientId: 2, displayName: 'bob', transportFactory: hub.factory(2) }),
    );
    alice.connect();
    bob.connect();

    const root = alice.addComment(encodePosition(3), '这里需要补充');
    expect(root).not.toBeNull();
    // The local replica still has it (N87 uses these methods)…
    expect(alice.snapshot.comments.map((c) => c.id)).toEqual([root!.id]);
    // …but no frame carrying it left the client.
    expect(hub.commitsByClient.get(1) ?? 0).toBe(0);
    expect(hub.commitsByClient.get(2) ?? 0).toBe(0);
    // The peer never sees a phantom thread.
    expect(bob.snapshot.comments).toHaveLength(0);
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



