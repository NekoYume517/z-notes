import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  NOTE_PRESENCE_HEARTBEAT_MS,
  NotePresenceSession,
  createNotePresenceSession,
  type NotePresenceConfig,
} from './notePresence';
import { PRESENCE_RECONNECT_BASE_MS } from './presenceClient';
import type {
  CollabRoomTransport,
  CollabRoomTransportHooks,
} from './collabSession';
import { PRESENCE_TTL_MS, cursorColor } from './collabModel';

interface SentFrame {
  type: string;
  note_uid?: string | null;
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

  get locationFrames(): SentFrame[] {
    return this.sent.filter((frame) => frame.type === 'note-location');
  }
}

interface Harness {
  session: NotePresenceSession;
  sockets: FakeSocket[];
  last(): FakeSocket;
}

const sessions: NotePresenceSession[] = [];
afterEach(() => {
  while (sessions.length > 0) sessions.pop()?.dispose();
  vi.useRealTimers();
});

function config(overrides: Partial<NotePresenceConfig> = {}): NotePresenceConfig {
  return {
    serverUrl: 'ws://hub:8787',
    token: 'za1.tok',
    heartbeatMs: 0,
    autoReconnect: false,
    now: () => 10_000,
    ...overrides,
  };
}

function make(overrides: Partial<NotePresenceConfig> = {}, open = true): Harness {
  const sockets: FakeSocket[] = [];
  const session = createNotePresenceSession({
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

function snapshot(peers: unknown[], self = 90): Record<string, unknown> {
  return { type: 'note-locations', self_client_id: self, peers };
}

function peer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    client_id: 21,
    note_uid: 'uid-a',
    name: 'bob@example.com',
    device: 'DESKTOP-X · Z-Notes · Windows',
    color: '#0091ff',
    at_ms: 5_000,
    ...overrides,
  };
}

describe('NotePresenceSession connection and reporting', () => {
  it('connects to the vault socket and reports the active note on open', () => {
    const h = make();
    expect(h.last().url).toBe('ws://hub:8787/api/web/vault?token=za1.tok');
    expect(h.session.connected).toBe(true);
    expect(h.last().locationFrames).toHaveLength(1);
    expect(h.last().locationFrames[0]).toEqual({ type: 'note-location', note_uid: null });
  });

  it('sends a note set before open and only re-sends when it changes', () => {
    const h = make({}, false);
    h.session.setActiveNote('uid-1');
    expect(h.last().sent).toHaveLength(0);
    h.last().connect();
    expect(h.last().locationFrames).toHaveLength(1);
    expect(h.last().locationFrames[0]).toEqual({ type: 'note-location', note_uid: 'uid-1' });

    // Same note (or blank variants) is a no-op.
    h.session.setActiveNote(' uid-1 ');
    h.session.setActiveNote('uid-1');
    expect(h.last().locationFrames).toHaveLength(1);

    h.session.setActiveNote('uid-2');
    expect(h.last().locationFrames).toHaveLength(2);
    expect(h.last().locationFrames[1]).toEqual({ type: 'note-location', note_uid: 'uid-2' });

    h.session.setActiveNote(null);
    expect(h.last().locationFrames).toHaveLength(3);
    expect(h.last().locationFrames[2]).toEqual({ type: 'note-location', note_uid: null });

    h.session.setActiveNote('   ');
    expect(h.last().locationFrames).toHaveLength(3);
    expect(h.session.activeNote).toBeNull();
  });

  it('repeats the current note on the 8 s heartbeat', () => {
    vi.useFakeTimers();
    const h = make({ heartbeatMs: NOTE_PRESENCE_HEARTBEAT_MS, now: () => Date.now() });
    h.session.setActiveNote('uid-1');
    const before = h.last().locationFrames.length;
    vi.advanceTimersByTime(NOTE_PRESENCE_HEARTBEAT_MS);
    const frames = h.last().locationFrames.slice(before);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({ type: 'note-location', note_uid: 'uid-1' });
    expect(NOTE_PRESENCE_HEARTBEAT_MS).toBe(8_000);
  });
});

describe('NotePresenceSession incoming note locations', () => {
  it('replaces the peer roster from note-locations, filtering self and null notes', () => {
    const h = make();
    h.last().receive(snapshot([
      peer({ client_id: 32, note_uid: 'uid-b', name: 'carol@example.com', device: undefined, color: '#e5484d' }),
      peer({ client_id: 90, note_uid: 'uid-self' }),
      peer({ client_id: 33, note_uid: null }),
      peer({ client_id: 31, note_uid: 'uid-a', name: 'bob@example.com' }),
    ]));
    expect(h.session.selfClientId).toBe(90);
    const peers = h.session.getPeers();
    expect(peers.map((item) => item.clientId)).toEqual([31, 32]);
    expect(peers[0]).toMatchObject({
      noteUid: 'uid-a',
      name: 'bob@example.com',
      device: 'DESKTOP-X · Z-Notes · Windows',
      color: '#0091ff',
    });
    expect(peers[1].device).toBeUndefined();
    expect('device' in peers[1]).toBe(false);
  });

  it('falls back to the palette colour and a generic name for bare peers', () => {
    const h = make();
    h.last().receive(snapshot([peer({ client_id: 21, name: '', color: 'not-a-colour' })]));
    const [item] = h.session.getPeers();
    expect(item.name).toBe('用户 21');
    expect(item.color).toBe(cursorColor(21));
  });

  it('upserts, moves and clears peers from note-location frames and ignores self / other frames', () => {
    const h = make();
    h.last().receive(snapshot([], 90));
    const listener = vi.fn();
    h.session.subscribe(listener);

    h.last().receive({ type: 'note-location', client_id: 21, note_uid: 'uid-a', name: 'bob', color: '#0091ff', device: '浏览器', at_ms: 1 });
    expect(h.session.getPeers()).toHaveLength(1);
    expect(h.session.getPeers()[0]).toMatchObject({ clientId: 21, noteUid: 'uid-a', device: '浏览器' });
    expect(listener).toHaveBeenCalledTimes(1);

    // Moving to another note updates the same peer.
    h.last().receive({ type: 'note-location', client_id: 21, note_uid: 'uid-b', name: 'bob', color: '#0091ff', at_ms: 2 });
    expect(h.session.getPeers()).toHaveLength(1);
    expect(h.session.getPeers()[0].noteUid).toBe('uid-b');

    // Echo of ourselves and malformed frames are ignored.
    h.last().receive({ type: 'note-location', client_id: 90, note_uid: 'uid-x', name: 'me' });
    h.last().receive({ type: 'note-location', client_id: 'bad', note_uid: 'uid-x' });
    h.last().receive({ type: 'note-location', client_id: 22, note_uid: 42 });
    expect(h.session.getPeers().map((item) => item.clientId)).toEqual([21]);

    // null means the peer closed its note: its marker goes away.
    h.last().receive({ type: 'note-location', client_id: 21, note_uid: null });
    expect(h.session.getPeers()).toEqual([]);

    // Vault / cursor / ping frames on the same socket are ignored.
    h.last().receive({ type: 'snapshot', version: 3, snapshot: {} });
    h.last().receive({ type: 'presence', note_uid: 'uid-a', client_id: 50 });
    h.last().receive({ type: 'ping' });
    h.last().receive('not json');
    expect(h.session.getPeers()).toEqual([]);
  });

  it('removes a peer on note-location-leave and stays quiet for unknown leaves', () => {
    const h = make();
    h.last().receive(snapshot([peer({ client_id: 21 }), peer({ client_id: 22, note_uid: 'uid-b' })], 90));
    expect(h.session.getPeers().map((item) => item.clientId)).toEqual([21, 22]);

    h.last().receive({ type: 'note-location-leave', client_id: 21 });
    expect(h.session.getPeers().map((item) => item.clientId)).toEqual([22]);

    const listener = vi.fn();
    h.session.subscribe(listener);
    h.last().receive({ type: 'note-location-leave', client_id: 99 });
    h.last().receive({ type: 'note-location-leave', client_id: 90 });
    expect(listener).not.toHaveBeenCalled();
  });

  it('refreshes heartbeats without notifying subscribers when the roster is unchanged', () => {
    let now = 10_000;
    const h = make({ now: () => now });
    h.last().receive(snapshot([peer({ client_id: 21, at_ms: 10_000 })], 90));
    const listener = vi.fn();
    h.session.subscribe(listener);
    now = 20_000;
    h.last().receive({ type: 'note-location', client_id: 21, note_uid: 'uid-a', name: 'bob@example.com', device: 'DESKTOP-X · Z-Notes · Windows', color: '#0091ff', at_ms: 20_000 });
    h.last().receive(snapshot([peer({ client_id: 21, at_ms: 20_000 })], 90));
    expect(listener).not.toHaveBeenCalled();
    expect(h.session.getPeers()[0].atMs).toBe(20_000);
    // A real roster change still notifies.
    h.last().receive({ type: 'note-location', client_id: 21, note_uid: 'uid-b', name: 'bob@example.com', device: 'DESKTOP-X · Z-Notes · Windows', color: '#0091ff', at_ms: 21_000 });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(h.session.getPeers()[0].noteUid).toBe('uid-b');
  });

  it('drops peers that stop heartbeating after the TTL', () => {
    vi.useFakeTimers();
    const h = make({ now: () => Date.now() });
    h.last().receive(snapshot([peer({ client_id: 21 })], 90));
    expect(h.session.getPeers()).toHaveLength(1);
    vi.advanceTimersByTime(PRESENCE_TTL_MS - 2_000);
    expect(h.session.getPeers()).toHaveLength(1);
    // The 5 s prune tick after the TTL removes the silent peer.
    vi.advanceTimersByTime(7_000);
    expect(h.session.getPeers()).toEqual([]);
  });
});

describe('NotePresenceSession lifecycle', () => {
  it('clears peers and reconnects with backoff after the socket closes', () => {
    vi.useFakeTimers();
    const h = make({ autoReconnect: true, now: () => Date.now() });
    h.session.setActiveNote('uid-1');
    h.last().receive(snapshot([peer({ client_id: 21 })], 90));
    expect(h.session.getPeers()).toHaveLength(1);

    h.last().serverClose();
    expect(h.session.connected).toBe(false);
    expect(h.session.getPeers()).toEqual([]);
    expect(h.sockets).toHaveLength(1);

    vi.advanceTimersByTime(PRESENCE_RECONNECT_BASE_MS);
    expect(h.sockets).toHaveLength(2);
    h.last().connect();
    expect(h.last().locationFrames).toEqual([{ type: 'note-location', note_uid: 'uid-1' }]);
    expect(h.session.connected).toBe(true);
  });

  it('leaves on dispose, closes the socket, clears peers and stops reconnecting', () => {
    vi.useFakeTimers();
    const h = make({ autoReconnect: true, heartbeatMs: 8_000, now: () => Date.now() });
    h.session.setActiveNote('uid-1');
    h.last().receive(snapshot([peer({ client_id: 21 })], 90));
    const listener = vi.fn();
    h.session.subscribe(listener);

    h.session.dispose();
    expect(h.last().closed).toBe(true);
    expect(h.last().sent.at(-1)).toEqual({ type: 'note-location-leave' });
    expect(h.session.getPeers()).toEqual([]);
    expect(listener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(1);
    // Further calls after dispose are safe no-ops.
    h.session.setActiveNote('uid-2');
    h.session.connect();
    expect(h.sockets).toHaveLength(1);
  });
});
