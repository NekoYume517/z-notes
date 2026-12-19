import { describe, expect, it } from 'vitest';
import {
  CURSOR_COLORS,
  PRESENCE_TTL_MS,
  buildThreads,
  canWrite,
  collabStateLabel,
  cursorColor,
  mergePresence,
  normalizePresence,
  planReconnect,
  presenceSummary,
  prunePresence,
  removePresence,
  sectionLabel,
  threadCounts,
  upsertPresence,
  validateComment,
} from './collabModel';
import type { Comment, Presence } from './collabModel';

function presence(clientId: number, overrides: Partial<Presence> = {}): Presence {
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

function comment(id: string, overrides: Partial<Comment> = {}): Comment {
  return {
    id,
    parentId: null,
    anchor: new Uint8Array([1]),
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

describe('cursorColor', () => {
  it('matches the Rust splitmix64 assignment exactly', () => {
    // Values pinned against crates/znotes-sync/src/collab.rs.
    expect(cursorColor(0)).toBe('#d6409f');
    expect(cursorColor(1)).toBe('#f76b15');
    expect(cursorColor(2)).toBe('#6e56cf');
    expect(cursorColor(3)).toBe('#0091ff');
    expect(cursorColor(42)).toBe('#0091ff');
    expect(cursorColor(12345)).toBe('#e5484d');
    expect(cursorColor(999)).toBe('#12a594');
  });

  it('is deterministic, palette-bounded and accepts bigint ids', () => {
    for (let id = 0; id < 500; id += 1) {
      expect(cursorColor(id)).toBe(cursorColor(id));
      expect(CURSOR_COLORS).toContain(cursorColor(id));
    }
    expect(cursorColor(7n)).toBe(cursorColor(7));
    expect(CURSOR_COLORS).toContain(cursorColor(2n ** 60n));
  });
});

describe('presence helpers', () => {
  it('normalises strings and keeps a server-assigned palette colour', () => {
    const serverColor = '#46a758';
    const normalized = normalizePresence(
      presence(4, { displayName: '名'.repeat(200), section: '段'.repeat(500), color: serverColor }),
      5_000,
    );
    expect(normalized.displayName).toHaveLength(64);
    expect(normalized.section).toHaveLength(120);
    expect(normalized.color).toBe(serverColor);
    expect(normalized.atMs).toBe(5_000);
  });

  it('keeps an optional device label trimmed and clamped to 80 characters', () => {
    const withDevice = normalizePresence(
      presence(4, { device: '  DESKTOP-ALICE · Z-Notes · Windows  ' }),
      5_000,
    );
    expect(withDevice.device).toBe('DESKTOP-ALICE · Z-Notes · Windows');
    const long = normalizePresence(presence(4, { device: '设'.repeat(200) }), 5_000);
    expect(long.device).toHaveLength(80);
    const blank = normalizePresence(presence(4, { device: '   ' }), 5_000);
    expect(blank.device).toBeUndefined();
    expect(normalizePresence(presence(4), 5_000).device).toBeUndefined();
  });

  it('upserts without duplicating and never shows ourselves', () => {
    let list = [presence(2)];
    list = upsertPresence(list, presence(2, { section: '第二段' }), 1, 2_000);
    expect(list).toHaveLength(1);
    expect(list[0].section).toBe('第二段');
    list = upsertPresence(list, presence(1), 1, 2_000);
    expect(list.map((item) => item.clientId)).toEqual([2]);
  });

  it('prunes stale heartbeats and removes departures', () => {
    const list = [presence(1), presence(2)];
    expect(prunePresence(list, 1_000 + PRESENCE_TTL_MS)).toHaveLength(2);
    expect(prunePresence(list, 1_001 + PRESENCE_TTL_MS)).toHaveLength(0);
    expect(removePresence(list, 1).map((item) => item.clientId)).toEqual([2]);
  });

  it('treats the welcome snapshot as authoritative', () => {
    const merged = mergePresence([presence(1), presence(2)], [presence(2), presence(3)], 1);
    expect(merged.map((item) => item.clientId)).toEqual([2, 3]);
  });

  it('summarises who else is editing', () => {
    expect(presenceSummary([])).toBe('仅你在线');
    expect(presenceSummary([presence(2)])).toBe('user-2 也在编辑');
    expect(presenceSummary([presence(2), presence(3), presence(4)])).toContain('等 3 人');
  });
});

describe('sectionLabel', () => {
  const text = '# 标题\n\n第二段的内容\n末行';
  it('mirrors the Rust paragraph label', () => {
    expect(sectionLabel(text, 0)).toBe('# 标题');
    expect(sectionLabel(text, 4)).toBe('# 标题');
    expect(sectionLabel(text, 5)).toBe('正文');
    expect(sectionLabel(text, 8)).toBe('第二段的内容');
    expect(sectionLabel(text, 13)).toBe('末行');
    expect(sectionLabel(text, 99)).toBe('正文');
  });
});

describe('comments', () => {
  it('groups replies under their root, oldest first, skipping deleted', () => {
    const comments: Comment[] = [
      comment('root-b', { createdAtMs: 20 }),
      comment('root-a', { createdAtMs: 10 }),
      comment('reply-b', { parentId: 'root-a', createdAtMs: 40 }),
      comment('reply-a', { parentId: 'root-a', createdAtMs: 30 }),
      comment('gone', { deleted: true }),
    ];
    const threads = buildThreads(comments);
    expect(threads.map((thread) => thread.root.id)).toEqual(['root-a', 'root-b']);
    expect(threads[0].replies.map((reply) => reply.id)).toEqual(['reply-a', 'reply-b']);
    expect(threadCounts(threads)).toEqual({ open: 2, resolved: 0 });
    expect(threadCounts([{ root: comment('r', { resolved: true }), replies: [] }])).toEqual({
      open: 0,
      resolved: 1,
    });
  });

  it('validates the body with the same limits as the server', () => {
    expect(validateComment('   ')).toBe('写点什么再发送');
    expect(validateComment('x'.repeat(10_001))).toContain('10000');
    expect(validateComment('hello')).toBeNull();
  });
});

describe('roles and reconnect', () => {
  it('only a write role may mutate the document', () => {
    expect(canWrite('write')).toBe(true);
    expect(canWrite('read')).toBe(false);
  });

  it('reconnects with a state vector and drops stale presence on a new epoch', () => {
    const vector = new Uint8Array([1, 2, 3]);
    expect(planReconnect(vector, 4, 4)).toEqual({ stateVector: vector, dropPresence: false });
    expect(planReconnect(vector, 4, 5).dropPresence).toBe(true);
    expect(planReconnect(vector, null, 9).dropPresence).toBe(true);
  });

  it('labels the session state for the status bar', () => {
    expect(collabStateLabel('online')).toBe('协作中');
    expect(collabStateLabel('offline')).toContain('断开');
    expect(collabStateLabel('error')).toContain('失败');
  });
});