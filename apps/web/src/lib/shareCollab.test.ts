import { describe, expect, it } from 'vitest';

import {
  applyPresenceFrame,
  sameSharePeerRoster,
  decideIncomingText,
  describePermissionChange,
  describeShareFailure,
  describeShareHttpFailure,
  pruneSharePeers,
  readonlyCollabRoom,
  shareConnectionLabel,
  shareGuestName,
  shareModeLabel,
  sharePeerNames,
  sharePresenceLabel,
  titleFromSharedMarkdown,
  type SharePeer,
} from '../../../desktop/src/lib/features/share/shareCollab';

describe('share page incoming text decisions', () => {
  const base = { incoming: 'B', current: 'A', lastLocalSent: null as string | null, typing: false };

  it('applies an unrelated remote update when idle', () => {
    expect(decideIncomingText({ ...base, kind: 'update' })).toBe('apply');
  });

  it('ignores the echo of our own update', () => {
    expect(decideIncomingText({ ...base, kind: 'update', lastLocalSent: 'B' })).toBe('ignore');
  });

  it('never lets the server echo interrupt typing', () => {
    expect(decideIncomingText({ ...base, kind: 'update', typing: true })).toBe('ignore');
  });

  it('ignores ack frames (they only confirm, never replace the text)', () => {
    expect(decideIncomingText({ ...base, kind: 'ack' })).toBe('ignore');
    expect(decideIncomingText({ ...base, kind: 'ack', lastLocalSent: 'B' })).toBe('ignore');
  });

  it('keeps unconfirmed local edits over a reconnect snapshot, then resends', () => {
    expect(decideIncomingText({ ...base, kind: 'snapshot', lastLocalSent: 'B' })).toBe('ignore');
    expect(decideIncomingText({ ...base, kind: 'snapshot', typing: true })).toBe('ignore');
    // Untouched editor takes the server copy.
    expect(decideIncomingText({ ...base, kind: 'snapshot' })).toBe('apply');
  });
});

describe('share page failure and status copy', () => {
  it('turns revoked / expired / read-only codes into clear next steps', () => {
    const revoked = describeShareFailure('share_revoked');
    expect(revoked.stop).toBe(true);
    expect(revoked.title).toBe('分享链接已被撤销');
    expect(revoked.hint).toContain('重新生成');

    const expired = describeShareFailure('share_expired');
    expect(expired.stop).toBe(true);
    expect(expired.title).toBe('分享链接已过期');

    const readOnly = describeShareFailure('read_only');
    expect(readOnly.stop).toBe(false);
    expect(readOnly.readOnly).toBe(true);

    const unknown = describeShareFailure('weird', '服务器忙');
    expect(unknown.stop).toBe(false);
    expect(unknown.message).toBe('服务器忙');
  });

  it('maps HTTP failures when the server sent no error code', () => {
    expect(describeShareHttpFailure(401, null).title).toBe('分享链接无效');
    expect(describeShareHttpFailure(401, null).message).toContain('失效');
    expect(describeShareHttpFailure(410, null).title).toBe('分享链接已过期');
    // A revoked or expired temporary link is deleted server-side, so opening
    // it again surfaces the invalid-link state with an "already invalid" hint.
    const purged = describeShareHttpFailure(401, { error: 'invalid_token', message: '分享链接无效' });
    expect(purged.title).toBe('分享链接无效');
    expect(purged.message).toContain('失效');
    expect(describeShareHttpFailure(403, { error: 'read_only' }).readOnly).toBe(true);
  });

  it('describes permission changes both ways', () => {
    expect(describePermissionChange('read')).toMatchObject({ canWrite: false });
    expect(describePermissionChange('read').notice).toContain('只读');
    expect(describePermissionChange('write')).toMatchObject({ canWrite: true });
  });

  it('labels connection and mode state', () => {
    expect(shareConnectionLabel('connected')).toBe('已连接');
    expect(shareConnectionLabel('connecting')).toBe('正在连接…');
    expect(shareConnectionLabel('reconnecting')).toContain('重连');
    expect(shareModeLabel(true)).toBe('协同编辑');
    expect(shareModeLabel(false)).toBe('只读查看');
  });

  it('derives a title the same way the server does', () => {
    expect(titleFromSharedMarkdown('# 计划\n\n正文')).toBe('计划');
    expect(titleFromSharedMarkdown('')).toBe('无标题笔记');
  });
});

describe('read-only share room', () => {
  it('locks the editor through an in-memory read-only collaboration session', async () => {
    const room = readonlyCollabRoom('note-7');
    expect(room.role).toBe('read');
    expect(room.docId).toBe('note-7');
    let opened = 0;
    const messages: Uint8Array[] = [];
    const transport = room.transportFactory!('', '', {
      onOpen: () => {
        opened += 1;
      },
      onMessage: (bytes) => messages.push(bytes),
      onClose: () => {},
    });
    await Promise.resolve();
    expect(opened).toBe(1);
    expect(messages.length).toBe(1);
    // The read-only room never writes frames anywhere: send and close are
    // inert so the locked editor cannot leak edits.
    expect(() => transport.send(new Uint8Array([1, 2, 3]))).not.toThrow();
    expect(() => transport.close()).not.toThrow();
  });
});


describe('share presence peers', () => {
  const SELF = 42;
  const peer = (clientId: number, name: string, atMs = 1_000): SharePeer => ({
    clientId,
    noteUid: 'note-1',
    displayName: name,
    color: '#e5484d',
    cursor: { anchor: 3, head: 5 },
    section: '正文',
    atMs,
  });

  it('merges incremental presence frames and ignores our own client id', () => {
    let peers: SharePeer[] = [];
    const frame = {
      type: 'presence' as const,
      note_uid: 'note-1',
      client_id: 7,
      name: '小周',
      color: '#12a594',
      cursor: { anchor: 1, head: 4 },
      section: '第一段',
      at_ms: 1_000,
    };
    peers = applyPresenceFrame(peers, frame, SELF, 1_000);
    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({ clientId: 7, displayName: '小周', section: '第一段' });
    expect(peers[0].cursor).toEqual({ anchor: 1, head: 4 });
    expect(peers[0].color).toBe('#12a594');
    // An update from the same peer replaces its row rather than duplicating it.
    peers = applyPresenceFrame(peers, { ...frame, cursor: { anchor: 9, head: 9 }, name: '小周改' }, SELF, 2_000);
    expect(peers).toHaveLength(1);
    expect(peers[0].displayName).toBe('小周改');
    // Our own frame never enters the remote list.
    peers = applyPresenceFrame(peers, { ...frame, client_id: SELF, name: '我' }, SELF, 2_100);
    expect(peers.map((item) => item.clientId)).toEqual([7]);
  });

  it('handles leave frames and snapshot replacement', () => {
    let peers = [peer(7, '小周'), peer(8, '阿甲')];
    peers = applyPresenceFrame(peers, { type: 'presence-leave', client_id: 7 }, SELF, 1_100);
    expect(peers.map((item) => item.clientId)).toEqual([8]);
    peers = applyPresenceFrame(
      peers,
      {
        type: 'presence-snapshot',
        peers: [
          { client_id: 8, name: '阿甲', cursor: null },
          { client_id: 9, name: '新来的', cursor: { anchor: 0, head: 2 } },
          { client_id: SELF, name: '我' },
          { client_id: 'oops' },
        ],
      },
      SELF,
      2_000,
    );
    expect(peers.map((item) => item.clientId)).toEqual([8, 9]);
    expect(peers[0].cursor).toBeNull();
    expect(peers[0].atMs).toBe(2_000);
  });

  it('expires peers whose heartbeat went silent past the TTL', () => {
    const peers = [peer(7, '旧', 1_000), peer(8, '新', 25_000)];
    // At 26s the old peer is 25s stale (still alive); at 31.5s it is 30.5s stale.
    expect(pruneSharePeers(peers, 26_000, 30_000).map((item) => item.clientId)).toEqual([7, 8]);
    expect(pruneSharePeers(peers, 31_500, 30_000).map((item) => item.clientId)).toEqual([8]);
    expect(pruneSharePeers(peers, 60_000, 30_000)).toEqual([]);
    // A fresh heartbeat from the old peer keeps it visible past the window.
    const revived = [peer(7, '旧', 31_000), peer(8, '新', 25_000)];
    expect(pruneSharePeers(revived, 60_000, 30_000).map((item) => item.clientId)).toEqual([7]);
  });

  it('summarises online peers for the top bar', () => {
    expect(sharePresenceLabel([])).toBe('');
    expect(sharePresenceLabel([peer(7, '小周')])).toBe('小周 也在编辑');
    expect(sharePresenceLabel([peer(7, '小周'), peer(8, '阿甲')])).toBe('小周、阿甲 正在编辑');
    expect(sharePresenceLabel([peer(7, '小周'), peer(8, '阿甲'), peer(9, '三')])).toBe('小周 等 3 人正在编辑');
    expect(sharePeerNames([peer(7, '小周'), peer(8, '阿甲'), peer(9, '三')])).toEqual(['小周', '阿甲']);
  });

  it('treats cursor-only presence updates as the same roster', () => {
    const before = [peer(7, '小周', 1_000), peer(8, '阿甲', 1_000)];
    const after = [peer(7, '小周', 5_000), peer(8, '阿甲', 5_000)];
    expect(sameSharePeerRoster(before, after)).toBe(true);
    expect(sameSharePeerRoster(before, [peer(7, '小周', 1_000)])).toBe(false);
    expect(sameSharePeerRoster(before, [peer(7, '小周改', 1_000), peer(8, '阿甲', 1_000)])).toBe(false);
  });

  it('creates and remembers an anonymous guest name per session', () => {
    const memory = new Map<string, string>();
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value);
      },
    };
    const first = shareGuestName(storage);
    expect(first).toMatch(/^访客-[A-Z2-9]{4}$/);
    expect(shareGuestName(storage)).toBe(first);
  });
});
