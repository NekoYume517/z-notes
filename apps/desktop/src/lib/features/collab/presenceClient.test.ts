import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PRESENCE_HEARTBEAT_MS_JSON,
  PRESENCE_RECONNECT_BASE_MS,
  PRESENCE_RECONNECT_MAX_MS,
  PRESENCE_SEND_GAP_MS,
  PresenceSession,
  createPresenceSession,
  encodeWireCursor,
  parseCursor,
  presenceSocketUrl,
} from './presenceClient';
import type {
  CollabRoomConfig,
  CollabRoomTransport,
  CollabRoomTransportHooks,
} from './collabSession';
import { decodeCursor, encodeCursor } from './cursorAnchor';
import { PRESENCE_TTL_MS, type CursorPosition } from './collabModel';

interface SentFrame {
  type: string;
  note_uid?: string;
  client_id?: number;
  cursor?: { anchor: number; head: number } | null;
  section?: string;
  name?: string;
}

class FakeSocket implements CollabRoomTransport {
  readonly sent: SentFrame[] = [];
  closed = false;
  open = false;
  readonly url: string;
  readonly token: string;
  readonly hooks: CollabRoomTransportHooks;

  constructor(url: string, token: string, hooks: CollabRoomTransportHooks) {
    this.url = url;
    this.token = token;
    this.hooks = hooks;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as SentFrame);
  }

  close(): void {
    this.closed = true;
    this.open = false;
  }

  /** Report the socket connected (like a real WebSocket `open` event). */
  connect(): void {
    this.open = true;
    this.hooks.onOpen();
  }

  receive(frame: unknown): void {
    this.hooks.onMessage(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  serverClose(reason = 'socket closed'): void {
    this.open = false;
    this.hooks.onClose(reason);
  }

  get presenceFrames(): SentFrame[] {
    return this.sent.filter((frame) => frame.type === 'presence');
  }
}

interface Harness {
  session: PresenceSession;
  sockets: FakeSocket[];
  last(): FakeSocket;
}

const sessions: PresenceSession[] = [];
afterEach(() => {
  while (sessions.length > 0) sessions.pop()?.dispose();
  vi.useRealTimers();
});

function config(overrides: Partial<CollabRoomConfig> = {}): CollabRoomConfig {
  return {
    docId: 'note-1',
    noteUid: 'uid-1',
    serverUrl: 'ws://hub:8787',
    token: 'za1.tok',
    role: 'write',
    displayName: 'alice',
    clientId: 7,
    heartbeatMs: 0,
    autoReconnect: false,
    now: () => 10_000,
    ...overrides,
  };
}

/**
 * A session whose transport factory records every socket and opens it
 * immediately (unless `open: false` asks for a still-connecting socket).
 */
function make(overrides: Partial<CollabRoomConfig> = {}, open = true): Harness {
  const sockets: FakeSocket[] = [];
  const session = createPresenceSession({
    ...config(overrides),
    transportFactory: (url, token, hooks) => {
      const socket = new FakeSocket(url, token, hooks);
      sockets.push(socket);
      if (open) socket.connect();
      return socket;
    },
  });
  sessions.push(session);
  session.connect();
  return {
    session,
    sockets,
    last: () => sockets[sockets.length - 1],
  };
}

function peerFrame(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'presence',
    note_uid: 'uid-1',
    client_id: 21,
    name: 'bob',
    color: '#0091ff',
    cursor: { anchor: 2, head: 6 },
    section: '第一段',
    at_ms: 5_000,
    ...overrides,
  };
}

describe('presenceSocketUrl', () => {
  it('points at /api/web/vault with the token as a query parameter', () => {
    expect(presenceSocketUrl('ws://hub:8787', 'za1.tok')).toBe(
      'ws://hub:8787/api/web/vault?token=za1.tok',
    );
    expect(presenceSocketUrl('wss://notes.example/', 'a b')).toBe(
      'wss://notes.example/api/web/vault?token=a%20b',
    );
    expect(presenceSocketUrl('http://hub:8787', 't')).toBe(
      'ws://hub:8787/api/web/vault?token=t',
    );
    expect(presenceSocketUrl('https://hub', 't')).toBe(
      'wss://hub/api/web/vault?token=t',
    );
  });
});

describe('PresenceSession connection and presence frames', () => {
  it('connects to the vault socket and announces the local presence on open', () => {
    const h = make();
    expect(h.last().url).toBe('ws://hub:8787/api/web/vault?token=za1.tok');
    expect(h.session.state).toBe('online');
    expect(h.session.snapshot.state).toBe('online');
    expect(h.session.snapshot.pendingCount).toBe(0);
    expect(h.session.snapshot.comments).toEqual([]);
    expect(h.session.snapshot.threads).toEqual([]);
    expect(h.session.presenceOnly).toBe(true);
    expect(h.session.supportsComments).toBe(false);
    const frames = h.last().presenceFrames;
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      type: 'presence',
      note_uid: 'uid-1',
      client_id: 7,
      cursor: null,
      section: '',
      name: 'alice',
    });
  });

  it('sends the selection as wire integers (anchor/head) and falls back to docId for note_uid', () => {
    let clock = 10_000;
    const h = make({ noteUid: undefined, now: () => clock });
    clock += 100;
    const cursor = encodeCursor({ anchor: 3, head: 9 });
    h.session.sendSelection(cursor, '第二段');
    const last = h.last().presenceFrames.at(-1)!;
    expect(last.note_uid).toBe('note-1');
    expect(last.cursor).toEqual({ anchor: 3, head: 9 });
    expect(last.section).toBe('第二段');
    expect(last.name).toBe('alice');

    clock += 100;
    h.session.sendSelection(null, '正文');
    const cleared = h.last().presenceFrames.at(-1)!;
    expect(cleared.cursor).toBeNull();
    expect(cleared.type).toBe('presence');
  });

  it('sends nothing until the socket is open, then re-announces the last selection', () => {
    const h = make({}, false);
    expect(h.session.state).toBe('connecting');
    expect(h.last().sent).toHaveLength(0);
    h.session.sendSelection(encodeCursor({ anchor: 1, head: 1 }), '开头');
    expect(h.last().sent).toHaveLength(0);
    h.last().connect();
    const frames = h.last().presenceFrames;
    expect(frames).toHaveLength(1);
    expect(frames[0].cursor).toEqual({ anchor: 1, head: 1 });
    expect(frames[0].section).toBe('开头');
  });

  it('repeats the current presence on the 8 s heartbeat', () => {
    vi.useFakeTimers();
    const h = make({ heartbeatMs: PRESENCE_HEARTBEAT_MS_JSON, now: () => Date.now() });
    h.session.sendSelection(encodeCursor({ anchor: 2, head: 2 }), '正文');
    vi.advanceTimersByTime(PRESENCE_SEND_GAP_MS);
    const before = h.last().sent.length;
    vi.advanceTimersByTime(PRESENCE_HEARTBEAT_MS_JSON);
    const frames = h.last().sent.slice(before);
    expect(frames).toHaveLength(1);
    expect(frames[0].type).toBe('presence');
    expect(frames[0].cursor).toEqual({ anchor: 2, head: 2 });
    expect(PRESENCE_HEARTBEAT_MS_JSON).toBe(8_000);
  });

  it('coalesces rapid selection changes to at most one frame per 50 ms', () => {
    vi.useFakeTimers();
    const h = make({ now: () => Date.now() });
    vi.advanceTimersByTime(100);
    const before = h.last().presenceFrames.length;
    // First send is immediate.
    h.session.sendSelection(encodeCursor({ anchor: 1, head: 1 }), 'a');
    expect(h.last().presenceFrames.length).toBe(before + 1);
    // Rapid burst inside the gap: coalesced into one trailing frame.
    h.session.sendSelection(encodeCursor({ anchor: 2, head: 2 }), 'b');
    h.session.sendSelection(encodeCursor({ anchor: 3, head: 3 }), 'c');
    h.session.sendSelection(encodeCursor({ anchor: 4, head: 4 }), 'd');
    expect(h.last().presenceFrames.length).toBe(before + 1);
    vi.advanceTimersByTime(PRESENCE_SEND_GAP_MS);
    const frames = h.last().presenceFrames;
    expect(frames.length).toBe(before + 2);
    expect(frames.at(-1)!.cursor).toEqual({ anchor: 4, head: 4 });
    expect(frames.at(-1)!.section).toBe('d');
  });
});

describe('PresenceSession incoming presence mirror', () => {
  it('adds and updates peers from presence frames (name, colour, cursor, section)', () => {
    const h = make();
    const listener = vi.fn();
    h.session.subscribe(listener);

    h.last().receive(peerFrame());
    expect(listener).toHaveBeenCalledTimes(1);
    let presence = h.session.snapshot.presence;
    expect(presence).toHaveLength(1);
    expect(presence[0]).toMatchObject({
      docId: 'uid-1',
      clientId: 21,
      displayName: 'bob',
      color: '#0091ff',
      section: '第一段',
    });
    const decoded = decodeCursor(presence[0].cursor);
    expect(decoded).toEqual({ anchor: 2, head: 6 });

    // Same client updates its cursor: replaced, not duplicated.
    h.last().receive(peerFrame({ cursor: { anchor: 8, head: 8 }, section: '第二段' }));
    presence = h.session.snapshot.presence;
    expect(presence).toHaveLength(1);
    expect(decodeCursor(presence[0].cursor)).toEqual({ anchor: 8, head: 8 });
    expect(presence[0].section).toBe('第二段');
  });

  it('falls back to the palette colour and a generic name for bare frames', () => {
    const h = make();
    h.last().receive(peerFrame({ name: '', color: 'not-a-colour', cursor: null }));
    const [peer] = h.session.snapshot.presence;
    expect(peer.displayName).toBe('用户 21');
    expect(peer.color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(peer.cursor).toBeNull();
  });

  it('parses the optional device label (trimmed, clamped) and leaves it absent when missing', () => {
    const h = make();
    h.last().receive(peerFrame({ client_id: 21, device: '  DESKTOP-ALICE · Z-Notes · Windows  ' }));
    h.last().receive(peerFrame({ client_id: 22, name: 'carol' }));
    h.last().receive(
      peerFrame({ client_id: 23, name: 'dave', device: 'x'.repeat(200) }),
    );
    const [bob, carol, dave] = h.session.snapshot.presence;
    expect(bob.device).toBe('DESKTOP-ALICE · Z-Notes · Windows');
    expect(carol.device).toBeUndefined();
    expect('device' in carol).toBe(false);
    expect(dave.device).toHaveLength(80);
  });

  it('carries device through a presence-snapshot peers list', () => {
    const h = make();
    h.last().receive({
      type: 'presence-snapshot',
      note_uid: 'uid-1',
      client_id: 90,
      peers: [
        { client_id: 31, name: 'bob', color: '#0091ff', cursor: null, section: '', device: '浏览器', at_ms: 1 },
        { client_id: 32, name: 'carol', color: '#e5484d', cursor: null, section: '', at_ms: 1 },
      ],
    });
    const [bob, carol] = h.session.snapshot.presence;
    expect(bob.device).toBe('浏览器');
    expect(carol.device).toBeUndefined();
  });

  it('announces its own device with presence when configured', () => {
    const h = make({ device: ' DESKTOP-ALICE · Z-Notes · Windows ' });
    expect(h.last().presenceFrames.at(-1)).toMatchObject({
      type: 'presence',
      device: 'DESKTOP-ALICE · Z-Notes · Windows',
    });
    const plain = make();
    expect('device' in plain.last().presenceFrames.at(-1)!).toBe(false);
  });

  it('removes a peer on presence-leave and ignores a leave for someone unknown', () => {
    const h = make();
    h.last().receive(peerFrame({ client_id: 21 }));
    h.last().receive(peerFrame({ client_id: 22, name: 'carol' }));
    expect(h.session.snapshot.presence.map((p) => p.clientId)).toEqual([21, 22]);

    h.last().receive({ type: 'presence-leave', note_uid: 'uid-1', client_id: 21 });
    expect(h.session.snapshot.presence.map((p) => p.clientId)).toEqual([22]);

    const listener = vi.fn();
    h.session.subscribe(listener);
    h.last().receive({ type: 'presence-leave', note_uid: 'uid-1', client_id: 99 });
    expect(listener).not.toHaveBeenCalled();
  });

  it('replaces the roster from presence-snapshot and filters out the connection named by client_id', () => {
    const h = make();
    h.last().receive(peerFrame({ client_id: 31 }));
    // The snapshot carries its own connection id (server assigns this one).
    h.last().receive({
      type: 'presence-snapshot',
      note_uid: 'uid-1',
      client_id: 90,
      peers: [
        { client_id: 31, name: 'bob', color: '#e5484d', cursor: { anchor: 1, head: 3 }, section: 'A', at_ms: 1 },
        // Echo of this connection must never show up as a peer.
        { client_id: 90, name: 'alice', color: '#46a758', cursor: null, section: '', at_ms: 1 },
        { client_id: 32, name: 'carol', color: '#6e56cf', cursor: null, section: 'B', at_ms: 1 },
      ],
      extra_future_field: true,
    });
    expect(h.session.clientId).toBe(90);
    const presence = h.session.snapshot.presence;
    expect(presence.map((p) => p.clientId)).toEqual([31, 32]);
    expect(presence[0].color).toBe('#e5484d');
    expect(decodeCursor(presence[0].cursor)).toEqual({ anchor: 1, head: 3 });

    // After the snapshot, an echo with our connection id is still ignored.
    h.last().receive(peerFrame({ client_id: 90, name: 'alice' }));
    expect(h.session.snapshot.presence.map((p) => p.clientId)).toEqual([31, 32]);

    // A snapshot without our own id uses the configured client id instead.
    h.last().receive({
      type: 'presence-snapshot',
      note_uid: 'uid-1',
      peers: [
        { client_id: 90, name: 'alice', color: '#46a758', cursor: null, section: '', at_ms: 1 },
        { client_id: 33, name: 'dave', color: '#0091ff', cursor: null, section: '', at_ms: 1 },
      ],
    });
    expect(h.session.snapshot.presence.map((p) => p.clientId)).toEqual([33]);
  });

  it('ignores frames for another note and tolerates vault frames / malformed data', () => {
    const h = make();
    const listener = vi.fn();
    h.session.subscribe(listener);
    h.last().receive(peerFrame({ note_uid: 'uid-other' }));
    h.last().receive({ type: 'snapshot', version: 3, snapshot: {} });
    h.last().receive({ type: 'update', version: 4, snapshot: {} });
    h.last().receive({ type: 'ping' });
    h.last().receive('not json');
    h.last().receive({ type: 'presence', client_id: 'nope' });
    expect(h.session.snapshot.presence).toEqual([]);
    expect(listener).not.toHaveBeenCalled();

    // A presence frame without note_uid is accepted (older/minimal server).
    h.last().receive(peerFrame({ note_uid: undefined }));
    expect(h.session.snapshot.presence.map((p) => p.clientId)).toEqual([21]);
  });

  it('prunes peers whose last update is older than the 30 s TTL', () => {
    vi.useFakeTimers();
    let now = 50_000;
    const h = make({ now: () => now });
    h.last().receive(peerFrame({ client_id: 21 }));
    h.last().receive(peerFrame({ client_id: 22, name: 'carol' }));
    now += 20_000;
    // carol refreshes while bob stays silent.
    h.last().receive(peerFrame({ client_id: 22, name: 'carol' }));
    now += PRESENCE_TTL_MS - 15_000; // bob is now > 30 s stale; carol is 15 s old
    vi.advanceTimersByTime(5_000);
    expect(h.session.snapshot.presence.map((p) => p.clientId)).toEqual([22]);
    now += 20_000;
    vi.advanceTimersByTime(5_000);
    expect(h.session.snapshot.presence).toEqual([]);
  });

  it('reconnects with 1 s / 3 s / 5 s backoff capped at 10 s and re-announces presence', () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const session = createPresenceSession({
      ...config({ autoReconnect: true, now: () => Date.now() }),
      transportFactory: (url, token, hooks) => {
        const socket = new FakeSocket(url, token, hooks);
        sockets.push(socket);
        // Only the initial connection succeeds; later attempts fail to open.
        if (sockets.length === 1) socket.connect();
        return socket;
      },
    });
    sessions.push(session);
    session.connect();
    session.sendSelection(encodeCursor({ anchor: 5, head: 5 }), '位置');
    vi.advanceTimersByTime(PRESENCE_SEND_GAP_MS);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].presenceFrames.at(-1)!.cursor).toEqual({ anchor: 5, head: 5 });

    const delays: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const current = sockets[sockets.length - 1];
      if (current.open) current.serverClose('drop');
      else current.hooks.onClose('refused');
      expect(session.state).toBe('offline');
      let waited = 0;
      while (sockets.length === attempt + 1 && waited < 20_000) {
        vi.advanceTimersByTime(100);
        waited += 100;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([1_000, 3_000, 5_000, 7_000, 9_000, 10_000]);
    expect(PRESENCE_RECONNECT_BASE_MS).toBe(1_000);
    expect(PRESENCE_RECONNECT_MAX_MS).toBe(10_000);

    // Once a reconnected socket opens, the last cursor/section is re-sent and
    // the backoff resets.
    const revived = sockets[sockets.length - 1];
    revived.connect();
    expect(session.state).toBe('online');
    expect(revived.presenceFrames.at(-1)!.cursor).toEqual({ anchor: 5, head: 5 });
    expect(revived.presenceFrames.at(-1)!.section).toBe('位置');
    revived.serverClose('drop again');
    const count = sockets.length;
    vi.advanceTimersByTime(1_000);
    expect(sockets.length).toBe(count + 1);
  });

  it('sends presence-leave on dispose, closes the socket and stops timers', () => {
    vi.useFakeTimers();
    const h = make({ autoReconnect: true, heartbeatMs: 8_000 });
    h.last().receive(peerFrame());
    h.session.dispose();
    expect(h.last().sent.at(-1)).toEqual({ type: 'presence-leave' });
    expect(h.last().closed).toBe(true);
    expect(h.session.state).toBe('offline');
    expect(h.session.snapshot.presence).toEqual([]);
    // No reconnect and no heartbeat after dispose.
    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.last().sent.filter((f) => f.type === 'presence')).toHaveLength(1);
    // Safe to call again.
    h.session.dispose();
    expect(h.sockets).toHaveLength(1);
  });

  it('re-maps every cached remote cursor through a local edit mapping', () => {
    const h = make();
    h.last().receive(peerFrame({ client_id: 21, cursor: { anchor: 2, head: 6 } }));
    h.last().receive(peerFrame({ client_id: 22, cursor: null }));
    h.session.applyLocalMapping((pos) => pos + 10);
    let presence = h.session.snapshot.presence;
    expect(decodeCursor(presence[0].cursor)).toEqual({ anchor: 12, head: 16 });
    expect(presence[1].cursor).toBeNull();

    // An identity mapping keeps the cursor bytes untouched.
    const before = presence[0].cursor;
    h.session.applyLocalMapping((pos) => pos);
    presence = h.session.snapshot.presence;
    expect(presence[0].cursor).toBe(before);
  });

  it('exposes no comment operations and null/no-op results', () => {
    const h = make();
    expect(h.session.addComment()).toBeNull();
    expect(h.session.reply()).toBeNull();
    expect(h.session.resolve()).toBe(false);
    expect(h.session.deleteComment()).toBe(false);
    expect(h.session.role).toBe('write');
    const read = make({ role: 'read' });
    expect(read.session.role).toBe('read');
    expect(read.session.snapshot.role).toBe('read');
  });

  it('reports a failing transport as offline and keeps going without throwing', () => {
    const errors: string[] = [];
    const session = createPresenceSession({
      ...config({ autoReconnect: false }),
      transportFactory: () => {
        throw new Error('no socket');
      },
    });
    sessions.push(session);
    session.subscribe(() => errors.push(session.state));
    session.connect();
    expect(session.state).toBe('offline');
    expect(session.snapshot.lastError).toBe('no socket');
    expect(errors).toContain('offline');
  });
});

describe('wire cursor helpers', () => {
  it('round-trips CursorPosition bytes through {anchor, head} integers', () => {
    const cursor: CursorPosition = encodeCursor({ anchor: 5, head: 12 });
    expect(encodeWireCursor(cursor)).toEqual({ anchor: 5, head: 12 });
    expect(encodeWireCursor(null)).toBeNull();
    const parsed = parseCursor({ anchor: 5, head: 12 });
    expect(parsed).not.toBeNull();
    expect(decodeCursor(parsed)).toEqual({ anchor: 5, head: 12 });
    expect(parseCursor({ anchor: '7', head: 8.9 })).not.toBeNull();
    expect(decodeCursor(parseCursor({ anchor: '7', head: 8.9 }))).toEqual({ anchor: 7, head: 8 });
    expect(parseCursor(null)).toBeNull();
    expect(parseCursor({ anchor: 'x', head: 1 })).toBeNull();
    expect(parseCursor({ anchor: 1 })).toBeNull();
  });

  it('createPresenceSession returns a PresenceSession', () => {
    const session = createPresenceSession(config({ autoReconnect: false }));
    sessions.push(session);
    expect(session).toBeInstanceOf(PresenceSession);
  });
});
