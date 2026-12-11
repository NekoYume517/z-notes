import { afterEach, describe, expect, it } from 'vitest';
import {
  CollabClient,
  CollabProtocolError,
  CollabReadOnlyError,
  MAX_COLLAB_CLIENT_ID,
  collabConnectionUrl,
  collabSocketUrl,
  isAccountCollabToken,
  randomCollabClientId,
  type CollabTransport,
  type CollabTransportHooks,
} from './collabClient';
import {
  decodeCollabMessage,
  encodeCollabMessage,
  type CollabMessage,
  type CommitMessage,
} from './collabProtocol';
import { CURSOR_COLORS, type CollabRole, type Presence } from './collabModel';

class FakeTransport implements CollabTransport {
  readonly sent: Uint8Array[] = [];
  closed = false;
  private opened = false;

  constructor(
    readonly url: string,
    readonly token: string,
    private readonly hooks: CollabTransportHooks,
  ) {}

  /** Report the socket reached OPEN (what a real WebSocket does later). */
  open(): void {
    if (this.opened) return;
    this.opened = true;
    this.hooks.onOpen();
  }

  send(bytes: Uint8Array): void {
    this.sent.push(bytes);
  }

  close(): void {
    this.closed = true;
    this.hooks.onClose('closed by client');
  }

  receive(message: CollabMessage): void {
    this.hooks.onMessage(encodeCollabMessage(message));
  }

  serverClose(reason: string): void {
    this.hooks.onClose(reason);
  }

  get frames(): CollabMessage[] {
    return this.sent.map((bytes) => decodeCollabMessage(bytes));
  }
}

function remotePresence(clientId: number, overrides: Partial<Presence> = {}): Presence {
  return {
    docId: 'note-1',
    clientId,
    displayName: `user-${clientId}`,
    color: CURSOR_COLORS[clientId % CURSOR_COLORS.length],
    cursor: null,
    section: '正文',
    atMs: 1_000,
    ...overrides,
  };
}

function welcome(epoch: number, online: Presence[]): CollabMessage {
  return {
    kind: 'welcome',
    protocolVersion: 1,
    docId: 'note-1',
    epoch,
    online,
    stateVector: new Uint8Array([9]),
  };
}

function commits(transport: FakeTransport): CommitMessage[] {
  return transport.frames.filter((frame): frame is CommitMessage => frame.kind === 'commit');
}

function setup(role: CollabRole = 'write', options: { autoOpen?: boolean; token?: string } = {}) {
  const { autoOpen = true, token = 'tok' } = options;
  const transports: FakeTransport[] = [];
  const applied: Uint8Array[] = [];
  const client = new CollabClient({
    docId: 'note-1',
    clientId: 1,
    displayName: 'alice',
    role,
    serverUrl: 'ws://sync.example:8787/sync',
    token,
    stateVector: () => new Uint8Array([1, 2]),
    onUpdate: (update) => applied.push(update),
    transportFactory: (url, factoryToken, hooks) => {
      const transport = new FakeTransport(url, factoryToken, hooks);
      transports.push(transport);
      // A real socket reports OPEN asynchronously; opening synchronously here
      // exercises the "join only once the socket is open" path everywhere.
      if (autoOpen) transport.open();
      return transport;
    },
    now: () => 1_000,
    autoReconnect: false,
  });
  return { client, transports, applied };
}

describe('collabSocketUrl', () => {
  it('maps a sync base URL to the collaboration endpoint', () => {
    expect(collabSocketUrl('ws://h:8787')).toBe('ws://h:8787/collab');
    expect(collabSocketUrl('wss://h/sync/')).toBe('wss://h/collab');
    expect(collabSocketUrl('ws://h/collab')).toBe('ws://h/collab');
  });
});

describe('collabConnectionUrl', () => {
  it('names the document for an account token, which the server requires', () => {
    expect(isAccountCollabToken('za1.abc.def')).toBe(true);
    expect(collabConnectionUrl('ws://h:8787', 'note-42', 'za1.abc.def')).toBe(
      'ws://h:8787/collab?doc=note-42',
    );
  });

  it('leaves a share token URL as it was (the token carries its document)', () => {
    expect(isAccountCollabToken('zs1.abc.def')).toBe(false);
    expect(collabConnectionUrl('ws://h:8787', 'note-42', 'zs1.abc.def')).toBe(
      'ws://h:8787/collab',
    );
  });
});

/**
 * A stand-in for the browser `WebSocket` that behaves like the real one about
 * the one rule that matters here: writing while still CONNECTING throws
 * `Sent before connected`.
 */
class StrictSocket {
  static instances: StrictSocket[] = [];
  readonly sent: Uint8Array[] = [];
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    StrictSocket.instances.push(this);
  }

  send(bytes: Uint8Array): void {
    if (this.readyState !== 1) throw new Error('Sent before connected');
    this.sent.push(bytes);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ reason: 'closed by test' });
  }

  /** Complete the handshake like the browser does. */
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
}

const realWebSocket = globalThis.WebSocket;
afterEach(() => {
  globalThis.WebSocket = realWebSocket;
  StrictSocket.instances = [];
});

describe('real transport handshake', () => {
  it('opens the account-token URL and sends Join only once the socket is OPEN', () => {
    globalThis.WebSocket = StrictSocket as unknown as typeof WebSocket;
    const client = new CollabClient({
      docId: 'note-42',
      clientId: 7,
      displayName: 'alice',
      role: 'write',
      serverUrl: 'ws://sync.example:8787',
      token: 'za1.abc.def',
      stateVector: () => new Uint8Array(),
      onUpdate: () => {},
      now: () => 0,
      autoReconnect: false,
    });
    // Connecting must not throw (`Sent before connected`) and must not write.
    expect(() => client.connect()).not.toThrow();
    const socket = StrictSocket.instances[0];
    expect(socket.url).toBe('ws://sync.example:8787/collab?doc=note-42&token=za1.abc.def');
    expect(socket.sent).toHaveLength(0);

    socket.open();
    expect(socket.sent).toHaveLength(1);
    const join = decodeCollabMessage(socket.sent[0]);
    expect(join.kind).toBe('join');
    if (join.kind === 'join') expect(join.docId).toBe('note-42');
  });

  it('holds queued updates until Welcome, so no write races the handshake', () => {
    globalThis.WebSocket = StrictSocket as unknown as typeof WebSocket;
    const client = new CollabClient({
      docId: 'note-1',
      clientId: 7,
      displayName: 'alice',
      role: 'write',
      serverUrl: 'ws://sync.example:8787',
      token: 'za1.abc.def',
      stateVector: () => new Uint8Array(),
      onUpdate: () => {},
      now: () => 0,
      autoReconnect: false,
    });
    client.connect();
    const socket = StrictSocket.instances[0];
    client.submitUpdate('pending-1', new Uint8Array([1, 2]));
    expect(socket.sent).toHaveLength(0);
    socket.open();
    // Only the Join: the update still waits for Welcome.
    expect(socket.sent.map((bytes) => decodeCollabMessage(bytes).kind)).toEqual(['join']);

    const welcome = encodeCollabMessage({
      kind: 'welcome',
      protocolVersion: 1,
      docId: 'note-1',
      epoch: 1,
      online: [],
      stateVector: new Uint8Array(),
    });
    socket.onmessage?.({ data: welcome.buffer.slice(0) });
    const kinds = socket.sent.map((bytes) => decodeCollabMessage(bytes).kind);
    expect(kinds).toContain('commit');
  });
});

describe('CollabClient', () => {
  it('joins with the local state vector and no previous epoch', () => {
    const { client, transports } = setup();
    client.connect();
    expect(client.state).toBe('connecting');
    expect(transports).toHaveLength(1);
    const join = transports[0].frames[0];
    expect(join.kind).toBe('join');
    if (join.kind !== 'join') throw new Error('expected join');
    expect(join.docId).toBe('note-1');
    expect(join.clientId).toBe(1);
    expect(Array.from(join.stateVector)).toEqual([1, 2]);
    expect(join.resumeEpoch).toBeNull();
  });

  it('applies Welcome as the authoritative presence snapshot excluding itself', () => {
    const { client, transports } = setup();
    client.connect();
    transports[0].receive(welcome(7, [remotePresence(1), remotePresence(2)]));
    expect(client.state).toBe('online');
    expect(client.epoch).toBe(7);
    expect(client.online.map((item) => item.clientId)).toEqual([2]);
    expect(client.lastSyncedAt).toBe(1_000);
    // A cursor re-announcement follows the join.
    expect(transports[0].frames.some((frame) => frame.kind === 'presence')).toBe(true);
  });

  it('mirrors peer presence and departures', () => {
    const { client, transports } = setup();
    client.connect();
    transports[0].receive(welcome(1, []));
    transports[0].receive({ kind: 'presence', presence: remotePresence(2) });
    transports[0].receive({ kind: 'presence', presence: remotePresence(3, { section: '第二段' }) });
    expect(client.online.map((item) => item.clientId)).toEqual([2, 3]);
    transports[0].receive({ kind: 'leave', docId: 'note-1', clientId: 2 });
    expect(client.online.map((item) => item.clientId)).toEqual([3]);
  });

  it('queues and sends a writer update once, then clears it on its own ack', () => {
    const { client, transports } = setup('write');
    client.connect();
    transports[0].receive(welcome(1, []));
    client.submitUpdate('c1', new Uint8Array([4, 5]));
    expect(client.pendingCount).toBe(1);
    expect(client.awaitingAck).toBe(1);
    const update = commits(transports[0]).find((frame) => Array.from(frame.update).join() === '4,5');
    expect(update).toBeDefined();

    transports[0].receive({
      kind: 'commitAck',
      docId: 'note-1',
      updateId: update!.updateId,
      stateVector: new Uint8Array([7]),
    });
    expect(client.pendingCount).toBe(0);
    expect(client.awaitingAck).toBe(0);
  });

  it('acknowledges queued updates one by one so a dropped socket loses none', () => {
    const { client, transports } = setup('write');
    client.connect();
    transports[0].receive(welcome(1, []));

    client.submitUpdate('c1', new Uint8Array([1]));
    client.submitUpdate('c2', new Uint8Array([2]));
    expect(client.pendingCount).toBe(2);
    const sent = commits(transports[0]);
    expect(sent).toHaveLength(2);

    // Only the first update is confirmed; the second must stay pending.
    transports[0].receive({
      kind: 'commitAck',
      docId: 'note-1',
      updateId: sent[0].updateId,
      stateVector: new Uint8Array([3]),
    });
    expect(client.pendingCount).toBe(1);
    expect(client.awaitingAck).toBe(1);

    // The socket dies before the second ack; the reconnect replays only the
    // unconfirmed entry, exactly once.
    transports[0].serverClose('network down');
    client.reconnect();
    expect(transports).toHaveLength(2);
    transports[1].receive(welcome(2, []));
    const replayed = commits(transports[1]);
    expect(replayed).toHaveLength(1);
    expect(Array.from(replayed[0].update)).toEqual([2]);
    expect(client.pendingCount).toBe(1);

    transports[1].receive({
      kind: 'commitAck',
      docId: 'note-1',
      updateId: replayed[0].updateId,
      stateVector: new Uint8Array([4]),
    });
    expect(client.pendingCount).toBe(0);
    expect(commits(transports[1])).toHaveLength(1);
  });

  it('re-announces the last real cursor after Welcome instead of a blank one', () => {
    const { client, transports } = setup();
    const cursor = { anchor: new Uint8Array([1]), head: new Uint8Array([2]) };
    // Known before the socket opened (for example from the editor mount).
    client.sendCursor(cursor, '第二段');
    client.connect();
    transports[0].receive(welcome(1, []));
    const presence = transports[0].frames.find((frame) => frame.kind === 'presence');
    expect(presence?.kind).toBe('presence');
    if (presence?.kind === 'presence') {
      expect(presence.presence.cursor).toEqual(cursor);
      expect(presence.presence.section).toBe('第二段');
    }
  });

  it('never sends or queues an update from a read-only session', () => {
    const { client, transports } = setup('read');
    client.connect();
    transports[0].receive(welcome(1, []));
    const before = transports[0].sent.length;
    expect(() => client.submitUpdate('c1', new Uint8Array([1]))).toThrow(CollabReadOnlyError);
    expect(client.pendingCount).toBe(0);
    expect(transports[0].sent.length).toBe(before);
  });

  it('keeps offline edits and replays them after reconnect without duplicates', () => {
    const { client, transports } = setup('write');
    client.connect();
    transports[0].receive(welcome(1, []));
    transports[0].serverClose('network down');
    expect(client.state).toBe('offline');

    client.submitUpdate('offline-1', new Uint8Array([8, 9]));
    expect(client.pendingCount).toBe(1);

    client.reconnect();
    expect(transports).toHaveLength(2);
    const join = transports[1].frames[0];
    expect(join.kind).toBe('join');
    if (join.kind === 'join') expect(Array.from(join.stateVector)).toEqual([1, 2]);

    transports[1].receive(welcome(2, []));
    const replayed = commits(transports[1]);
    expect(replayed).toHaveLength(1);
    expect(client.pendingCount).toBe(1);

    // A `CommitAck` for this entry removes it exactly once.
    transports[1].receive({
      kind: 'commitAck',
      docId: 'note-1',
      updateId: replayed[0].updateId,
      stateVector: new Uint8Array([3]),
    });
    expect(client.pendingCount).toBe(0);
    client.submitUpdate('later', new Uint8Array([1]));
    expect(client.pendingCount).toBe(1);
  });

  it('drops stale presence when the room epoch changed', () => {
    const { client, transports } = setup();
    client.connect();
    transports[0].receive(welcome(1, [remotePresence(2)]));
    expect(client.online).toHaveLength(1);
    transports[0].serverClose('restart');
    client.reconnect();
    transports[1].receive(welcome(2, []));
    expect(client.epoch).toBe(2);
    expect(client.online).toHaveLength(0);
  });

  it('answers a ping and forwards incoming document updates', () => {
    const { client, transports, applied } = setup();
    client.connect();
    transports[0].receive(welcome(1, []));
    transports[0].receive({ kind: 'sync', message: { type: 'ping', nonce: 55 } });
    expect(
      transports[0].frames.some(
        (frame) => frame.kind === 'sync' && frame.message.type === 'pong' && frame.message.nonce === 55,
      ),
    ).toBe(true);

    transports[0].receive({ kind: 'sync', message: { type: 'update', docId: 'note-1', update: new Uint8Array([9]) } });
    expect(applied).toHaveLength(1);
    expect(Array.from(applied[0])).toEqual([9]);
  });

  it('rejects frames for another document and protocol mismatches', () => {
    const { client, transports } = setup();
    client.connect();
    transports[0].receive({
      kind: 'presence',
      presence: remotePresence(2, { docId: 'note-2' }),
    });
    expect(client.state).toBe('error');
    expect(client.lastError).toContain('其他笔记');

    const second = setup();
    second.client.connect();
    second.transports[0].receive({
      kind: 'welcome',
      protocolVersion: 99,
      docId: 'note-1',
      epoch: 1,
      online: [],
      stateVector: new Uint8Array(),
    });
    expect(second.client.state).toBe('error');
    expect(second.client.lastError).toContain('版本');
  });

  it('prunes presence that stopped heartbeating', () => {
    const { client, transports } = setup();
    client.connect();
    transports[0].receive(welcome(1, [remotePresence(2, { atMs: 1_000 })]));
    expect(client.online).toHaveLength(1);
    client.tick(1_000 + 30_001);
    expect(client.online).toHaveLength(0);
  });

  it('reports a transport failure instead of throwing', () => {
    const client = new CollabClient({
      docId: 'note-1',
      clientId: 1,
      displayName: 'alice',
      role: 'write',
      serverUrl: 'ws://h',
      token: 't',
      stateVector: () => new Uint8Array(),
      onUpdate: () => {},
      transportFactory: () => {
        throw new CollabProtocolError('当前环境没有 WebSocket');
      },
      now: () => 0,
      autoReconnect: false,
    });
    expect(() => client.connect()).not.toThrow();
    expect(client.state).toBe('error');
    expect(client.lastError).toContain('WebSocket');
  });
});

describe('randomCollabClientId', () => {
  it('stays inside the safe integer range both codecs can represent', () => {
    for (let i = 0; i < 200; i += 1) {
      const id = randomCollabClientId();
      expect(Number.isSafeInteger(id)).toBe(true);
      expect(id).toBeGreaterThanOrEqual(1);
      expect(id).toBeLessThan(MAX_COLLAB_CLIENT_ID);
    }
  });
});

describe('CollabProtocolError', () => {
  it('is a distinct error type', () => {
    expect(new CollabProtocolError('x').name).toBe('CollabProtocolError');
  });
});