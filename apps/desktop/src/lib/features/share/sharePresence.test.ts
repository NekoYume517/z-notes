import { describe, expect, it } from 'vitest';
import type { CollabRoomTransportHooks } from '../collab/collabSession';
import { createPresenceSession } from '../collab/presenceClient';
import {
  SHARE_PRESENCE_TYPES,
  TEMP_SHARE_OWNER_DEVICE,
  TEMP_SHARE_OWNER_NAME,
  createShareSyncPresenceTransport,
  isSharePresenceFrame,
  shareSyncSocketUrl,
  tempSharePresenceRoom,
} from './sharePresence';
import type { TempShareMapping } from './tempShare';

const SHARE_TOKEN = `zs1.${'a'.repeat(32)}.${'b'.repeat(64)}`;
const OWNER_TOKEN = `zt1.${'c'.repeat(64)}`;

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  url = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ reason: 'closed' });
  }
  serverOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  serverSend(payload: unknown): void {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }
  frames(): Array<Record<string, any>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, any>);
  }
}

function mapping(overrides: Partial<TempShareMapping> = {}): TempShareMapping {
  return {
    note_id: 42,
    server_url: 'http://127.0.0.1:8787',
    doc_id: 'temp-0123456789abcdef',
    share_id: 's'.repeat(32),
    owner_token: OWNER_TOKEN,
    share_url: `http://127.0.0.1:8787/share?token=${encodeURIComponent(SHARE_TOKEN)}`,
    permission: 'read',
    title: '临时笔记',
    created_at: 1_700_000_000,
    expires_at: 1_700_003_600,
    ...overrides,
  };
}

describe('shareSyncSocketUrl', () => {
  it('builds the share sync socket URL for http, https with a path prefix, and existing sync paths', () => {
    expect(shareSyncSocketUrl('http://127.0.0.1:8787', 'temp-abc', SHARE_TOKEN, OWNER_TOKEN)).toBe(
      `ws://127.0.0.1:8787/api/web/sync?doc=temp-abc&token=${encodeURIComponent(SHARE_TOKEN)}&owner_token=${encodeURIComponent(OWNER_TOKEN)}`,
    );
    expect(shareSyncSocketUrl('https://notes.example.com/znotes/', 'temp-abc', SHARE_TOKEN)).toBe(
      `wss://notes.example.com/znotes/api/web/sync?doc=temp-abc&token=${encodeURIComponent(SHARE_TOKEN)}`,
    );
    expect(shareSyncSocketUrl('ws://127.0.0.1:8787/api/web/sync', 'temp-abc', SHARE_TOKEN)).toBe(
      `ws://127.0.0.1:8787/api/web/sync?doc=temp-abc&token=${encodeURIComponent(SHARE_TOKEN)}`,
    );
    expect(
      shareSyncSocketUrl('http://127.0.0.1:8787', 'temp-abc', SHARE_TOKEN, OWNER_TOKEN, true),
    ).toBe(
      `ws://127.0.0.1:8787/api/web/sync?doc=temp-abc&token=${encodeURIComponent(SHARE_TOKEN)}&owner_token=${encodeURIComponent(OWNER_TOKEN)}&presence_only=1`,
    );
  });
});

describe('tempSharePresenceRoom', () => {
  it('resolves a presence-only room for the active note and its temporary share', () => {
    const room = tempSharePresenceRoom([mapping()], 42, { websocketImpl: FakeSocket as never });
    expect(room).toMatchObject({
      docId: 'temp-0123456789abcdef',
      noteUid: 'temp-0123456789abcdef',
      serverUrl: 'http://127.0.0.1:8787',
      token: SHARE_TOKEN,
      role: 'write',
      displayName: TEMP_SHARE_OWNER_NAME,
      presenceOnly: true,
    });
    expect(room!.transportFactory).toBeTypeOf('function');
    expect(TEMP_SHARE_OWNER_DEVICE).toBe('Z-Notes 桌面端');
  });

  it('returns null when no active temporary share matches the open note', () => {
    expect(tempSharePresenceRoom([], 42)).toBeNull();
    expect(tempSharePresenceRoom([mapping()], null)).toBeNull();
    expect(tempSharePresenceRoom([mapping()], 7)).toBeNull();
    expect(tempSharePresenceRoom([mapping({ doc_id: 'note-7' })], 42)).toBeNull();
    expect(tempSharePresenceRoom([mapping({ share_url: 'http://host/share' })], 42)).toBeNull();
    expect(tempSharePresenceRoom([mapping({ share_url: 'http://host/share?token=bad' })], 42)).toBeNull();
  });
});

describe('share sync presence transport', () => {
  it('opens the share socket with doc, share token and owner token and relays only presence frames', () => {
    FakeSocket.instances = [];
    const factory = createShareSyncPresenceTransport(
      'temp-abc',
      SHARE_TOKEN,
      OWNER_TOKEN,
      'http://127.0.0.1:8787',
      FakeSocket as never,
    );
    const received: string[] = [];
    let opened = 0;
    let closed = 0;
    const hooks: CollabRoomTransportHooks = {
      onOpen: () => {
        opened += 1;
      },
      onMessage: (data: unknown) => received.push(String(data)),
      onClose: () => {
        closed += 1;
      },
    };
    const transport = factory('ignored', 'ignored', hooks);
    const socket = FakeSocket.instances[0];
    expect(socket.url).toBe(
      `ws://127.0.0.1:8787/api/web/sync?doc=temp-abc&token=${encodeURIComponent(SHARE_TOKEN)}&owner_token=${encodeURIComponent(OWNER_TOKEN)}&presence_only=1`,
    );
    socket.serverOpen();
    expect(opened).toBe(1);

    socket.serverSend({ type: 'snapshot', doc_id: 'temp-abc', text: '正文', permission: 'read' });
    socket.serverSend({ type: 'ping' });
    socket.serverSend({ type: 'ack', text: '正文' });
    socket.serverSend({ type: 'update', text: '正文' });
    socket.serverSend({ type: 'error', code: 'invalid_token' });
    socket.serverSend('not json');
    expect(received).toEqual([]);

    const presence = { type: 'presence', note_uid: 'temp-abc', client_id: 9, name: '访客甲', cursor: { anchor: 2, head: 2 } };
    socket.serverSend(presence);
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0])).toMatchObject({ type: 'presence', client_id: 9 });

    transport.send('{"type":"presence"}');
    expect(socket.sent).toEqual(['{"type":"presence"}']);
    socket.readyState = 2;
    transport.send('{"type":"presence","after":true}');
    expect(socket.sent).toHaveLength(1);
    transport.close();
    expect(closed).toBe(1);
  });

  it('drives a PresenceSession as the share owner: name 分享者, cursor frames and remote peers', async () => {
    FakeSocket.instances = [];
    const room = tempSharePresenceRoom([mapping()], 42, { websocketImpl: FakeSocket as never })!;
    const session = createPresenceSession({ ...room, heartbeatMs: 0, autoReconnect: false });
    session.subscribe(() => {});
    session.connect();
    const socket = FakeSocket.instances[0];
    expect(socket.url).toContain('doc=temp-0123456789abcdef');
    expect(socket.url).toContain(`owner_token=${encodeURIComponent(OWNER_TOKEN)}`);
    socket.serverOpen();
    const own = socket.frames().filter((frame) => frame.type === 'presence');
    expect(own.length).toBeGreaterThanOrEqual(1);
    expect(own[own.length - 1]).toMatchObject({
      type: 'presence',
      note_uid: 'temp-0123456789abcdef',
      name: TEMP_SHARE_OWNER_NAME,
    });

    socket.serverSend({
      type: 'presence-snapshot',
      note_uid: 'temp-0123456789abcdef',
      client_id: 77,
      peers: [
        {
          client_id: 12,
          name: '访客甲',
          color: '#0091ff',
          device: '浏览器',
          cursor: { anchor: 4, head: 4 },
          section: '正文',
          at_ms: Date.now(),
        },
      ],
    });
    expect(session.snapshot.presence).toHaveLength(1);
    expect(session.snapshot.presence[0]).toMatchObject({ clientId: 12, displayName: '访客甲' });
    expect(session.snapshot.presence[0].cursor).not.toBeNull();

    session.sendSelection(
      { anchor: new Uint8Array([0, 0, 0, 3]), head: new Uint8Array([0, 0, 0, 8]) },
      '第一段',
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    const frames = socket.frames().filter((frame) => frame.type === 'presence');
    expect(frames[frames.length - 1].cursor).toEqual({ anchor: 3, head: 8 });
    expect(frames[frames.length - 1].section).toBe('第一段');

    session.dispose();
    expect(socket.frames().at(-1)).toEqual({ type: 'presence-leave' });
  });

  it('recognises presence frame types', () => {
    expect([...SHARE_PRESENCE_TYPES].sort()).toEqual(['presence', 'presence-leave', 'presence-snapshot']);
    expect(isSharePresenceFrame('{"type":"presence"}')).toBe(true);
    expect(isSharePresenceFrame('{"type":"snapshot"}')).toBe(false);
    expect(isSharePresenceFrame('nope')).toBe(false);
  });
});
