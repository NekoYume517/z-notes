import { beforeEach, describe, expect, it } from 'vitest';

import { clearSession, saveSession, type Session } from './auth';
import { configureBridge, invoke } from './bridge';
import { MemoryCache } from './cache';
import { listen, type UnlistenFn } from '../shims/event';
import type { SocketFactory, SocketLike } from './socket';
import {
  snapshotFingerprint,
  normalizeVaultSnapshot,
  vaultTree,
  diffVaultSnapshots,
  classifyVaultChanges,
} from '../../../desktop/src/lib/features/sync/vaultSnapshotModel';
import { applyTextPatch, textFingerprint } from '../../../desktop/src/lib/features/sync/textPatch';
import { cellHash } from '../../../desktop/src/lib/features/sync/blockSync';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'u@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

function seedSession(): void {
  saveSession({ ...SESSION });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface SnapshotLike {
  version: number;
  folders: Array<Record<string, unknown>>;
  notes: Array<Record<string, unknown>>;
}

const DEFAULT_FOLDER = { uid: 'f-default', parent_uid: null, title: '默认', sort: 0, created_at: '2026-01-01T00:00:00.000Z' };
const NOTE_A = {
  uid: 'n-1',
  parent_uid: 'f-default',
  title: '笔记一',
  note_type: 'text',
  icon: null,
  sort: 0,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
  markdown: '# 笔记一\n\n正文',
  tags: ['工作'],
  attributes: { 作者: '甲' },
};

function snapshot(version = 1, notes: Array<Record<string, unknown>> = [NOTE_A]): SnapshotLike {
  return { version, folders: [DEFAULT_FOLDER], notes };
}

class FakeSocket implements SocketLike {
  handlers = new Map<string, Array<(event: any) => void>>();
  sent: string[] = [];
  closed = false;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', handler: (event: any) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler);
    this.handlers.set(type, list);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.emit('close', {});
  }
  emit(type: string, event: any): void {
    for (const handler of [...(this.handlers.get(type) ?? [])]) handler(event);
  }
  emitText(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }
  frames(): Array<Record<string, any>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, any>);
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

interface Harness {
  sockets: FakeSocket[];
  requests: Array<{ url: string; method: string; body: any }>;
  cache: MemoryCache;
  cloud: SnapshotLike;
}

function setup(cloud: SnapshotLike = snapshot()): Harness {
  seedSession();
  const sockets: FakeSocket[] = [];
  const requests: Array<{ url: string; method: string; body: any }> = [];
  const state: Harness = { sockets, requests, cache: new MemoryCache(), cloud };
  const factory: SocketFactory = () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  };
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method, body });
    if (url.endsWith('/api/vault/snapshot') && method === 'GET') {
      return jsonResponse(state.cloud);
    }
    if (url.endsWith('/api/vault/snapshot') && method === 'PUT') {
      // Whole-snapshot replace: the server assigns old version + 1.
      const next = normalizeVaultSnapshot({
        ...(body ?? {}),
        version: state.cloud.version + 1,
      });
      state.cloud = JSON.parse(JSON.stringify(next)) as SnapshotLike;
      return jsonResponse({
        version: next.version,
        counts: { folders: next.folders.length, notes: next.notes.length },
      });
    }
    if (url.endsWith('/api/web/rpc/list_tree')) {
      return jsonResponse({
        status: 'ok',
        data: [
          { node: { id: 0, uid: 'web-root', node_type: 'folder', title: '全部笔记' }, depth: 0 },
          { node: { id: -1, uid: 'f-default', node_type: 'folder', title: '默认' }, depth: 1 },
          ...state.cloud.notes.map((note, index) => ({
            node: {
              id: 11 + index,
              uid: note.uid,
              node_type: 'note',
              title: note.title,
            },
            depth: 2,
          })),
        ],
      });
    }
    if (url.endsWith('/api/vault/merge')) {
      // Server merge: items match by uid, the newer updated_at wins.
      const merged: SnapshotLike = {
        version: state.cloud.version,
        folders: [...state.cloud.folders],
        notes: state.cloud.notes.map((note) => ({ ...note })),
      };
      for (const note of body.snapshot?.notes ?? []) {
        const existing = merged.notes.find((entry) => entry.uid === note.uid);
        if (!existing) merged.notes.push({ ...note });
        else if (String(note.updated_at ?? '') > String(existing.updated_at ?? '')) {
          Object.assign(existing, note);
        }
      }
      if (!body.preview) {
        merged.version += 1;
        state.cloud = merged;
      }
      return jsonResponse(merged);
    }
    if (url.endsWith('/api/vault') && method === 'GET') {
      return jsonResponse({
        exists: true,
        version: state.cloud.version,
        folders: state.cloud.folders.map(({ uid, parent_uid, title, sort }) => ({ uid, parent_uid, title, sort })),
        notes: state.cloud.notes.map(({ uid, parent_uid, title, note_type, sort, created_at, updated_at, tags }) => ({
          uid, parent_uid, title, note_type, sort, created_at, updated_at, tags,
        })),
        counts: { folders: state.cloud.folders.length, notes: state.cloud.notes.length },
      });
    }
    return jsonResponse({ status: 'ok', data: null });
  };
  configureBridge({ fetchImpl, cache: state.cache, socketFactory: factory });
  return state;
}

beforeEach(() => {
  clearSession();
});

describe('vault socket: remote changes become events', () => {
  it('applies a snapshot baseline silently, then announces a remote update per changed note', async () => {
    const harness = setup();
    const vaultChanges: any[] = [];
    const docUpdates: any[] = [];
    const statuses: any[] = [];
    const stops: UnlistenFn[] = [
      await listen('vault:changed', (event) => vaultChanges.push(event.payload)),
      await listen('sync:doc-update', (event) => docUpdates.push(event.payload)),
      await listen('vault:sync-status', (event) => statuses.push(event.payload)),
    ];

    const started = await invoke<any>('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    expect(started.phase).toBe('connecting');
    expect(harness.sockets).toHaveLength(1);
    const socket = harness.sockets[0];
    socket.emit('open', {});
    socket.emitText({ type: 'snapshot', version: 1, snapshot: snapshot(1) });
    await tick();
    expect(vaultChanges).toHaveLength(0);
    expect(statuses[statuses.length - 1]).toMatchObject({ phase: 'connected', connected: true, last_version: 1 });

    // A remote edit lands: note n-1's body changed.
    const updatedNote = { ...NOTE_A, markdown: '# 笔记一\n\n远端改过的正文', updated_at: '2026-01-03T00:00:00.000Z' };
    socket.emitText({ type: 'update', version: 2, snapshot: snapshot(2, [updatedNote]) });
    await tick();
    await tick();
    expect(vaultChanges).toEqual([
      { reason: 'remote', note_uids: ['n-1'], changed_note_ids: [11], removed_uids: [], version: 2 },
    ]);
    expect(docUpdates).toEqual([{ doc_id: 'note-11', note_id: 11 }]);

    await invoke('vault_sync_stop');
    for (const stop of stops) stop();
  });

  it('ignores the server echo of our own local save', async () => {
    const harness = setup();
    const vaultChanges: any[] = [];
    const stop = await listen('vault:changed', (event) => vaultChanges.push(event.payload));
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    const socket = harness.sockets[0];
    socket.emit('open', {});
    socket.emitText({ type: 'snapshot', version: 1, snapshot: snapshot(1) });
    await tick();

    // An RPC write succeeds and updates the cloud to the new body.
    const localNote = { ...NOTE_A, markdown: '本地刚保存的正文', updated_at: '2026-01-04T00:00:00.000Z' };
    harness.cloud = snapshot(2, [localNote]);
    await invoke('write_note', {
      dbPath: 'vault',
      noteId: 11,
      content: '本地刚保存的正文',
      expectedMtime: '2026-01-02T00:00:00.000Z',
    }).catch(() => undefined);

    // The server broadcasts the same change back over the vault socket.
    socket.emitText({ type: 'update', version: 2, snapshot: snapshot(2, [localNote]) });
    await tick();
    await tick();
    expect(vaultChanges).toHaveLength(0);

    await invoke('vault_sync_stop');
    stop();
  });
});

describe('vault socket: save, conflict, session revocation', () => {
  it('sends a compare-and-set save with the latest version and adopts the ack', async () => {
    const harness = setup();
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    const socket = harness.sockets[0];
    socket.emit('open', {});
    socket.emitText({ type: 'snapshot', version: 1, snapshot: snapshot(1) });
    await tick();

    await invoke('vault_sync_push_local');
    for (let i = 0; i < 30 && socket.frames().length === 0; i += 1) await tick();
    const save = socket.frames().find((frame) => frame.type === 'save');
    expect(save).toMatchObject({ type: 'save', base_version: 1 });
    expect(save?.snapshot.notes[0].uid).toBe('n-1');

    socket.emitText({ type: 'ack', version: 2 });
    await tick();
    const live = await invoke<any>('vault_sync_live_status');
    expect(live).toMatchObject({ phase: 'connected', connected: true, last_version: 2 });
    await invoke('vault_sync_stop');
  });

  it('merges and converges when a save conflicts with a newer cloud version', async () => {
    const harness = setup(snapshot(5));
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    const socket = harness.sockets[0];
    socket.emit('open', {});
    socket.emitText({ type: 'snapshot', version: 5, snapshot: snapshot(5) });
    await tick();

    // Another device added a note; our save is based on version 5.
    const remoteNote = { ...NOTE_A, uid: 'n-2', title: '远端新增', markdown: 'remote note', updated_at: '2026-01-06T00:00:00.000Z' };
    harness.cloud = snapshot(6, [NOTE_A, remoteNote]);
    socket.emitText({
      type: 'conflict',
      version: 6,
      snapshot: snapshot(6, [NOTE_A, remoteNote]),
    });
    for (let i = 0; i < 10; i += 1) await tick();

    const mergeCall = harness.requests.find((request) => request.url.endsWith('/api/vault/merge'));
    expect(mergeCall).toBeDefined();
    expect(mergeCall?.body.preview).toBe(false);
    expect(mergeCall?.body.snapshot.notes.map((note: any) => note.uid)).toEqual(['n-1']);

    const live = await invoke<any>('vault_sync_live_status');
    expect(live.phase).toBe('connected');
    expect(live.last_version).toBe(7);

    // The server pushes the merged revision; it is not mistaken for a foreign change.
    socket.emitText({ type: 'update', version: 7, snapshot: harness.cloud });
    await tick();
    await tick();
    await invoke('vault_sync_stop');
  });

  it('treats session_revoked as session lost and stops the socket', async () => {
    const harness = setup();
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    const socket = harness.sockets[0];
    socket.emit('open', {});
    let lost = 0;
    const onLost = () => {
      lost += 1;
    };
    window.addEventListener('znotes:session-lost', onLost);
    socket.emitText({ type: 'error', code: 'session_revoked', message: 'the session has been revoked' });
    await tick();
    expect(lost).toBe(1);
    expect(socket.closed).toBe(true);
    const live = await invoke<any>('vault_sync_live_status');
    expect(live).toMatchObject({ phase: 'error', connected: false });
    window.removeEventListener('znotes:session-lost', onLost);
  });
});

describe('vault sync commands over REST', () => {
  it('reports status in the desktop DTO shape with trees', async () => {
    setup(snapshot(3));
    const status = await invoke<any>('vault_sync_status', { serverUrl: 'http://127.0.0.1:8787' });
    expect(status).toMatchObject({
      local_is_pristine: false,
      already_synced: true,
      initialized: true,
      cloud_exists: true,
      cloud_version: 3,
      recommendation: 'choose',
      cloud_counts: { folders: 1, notes: 1 },
      local_counts: { folders: 1, notes: 1 },
      email: 'u@example.com',
      server_url: 'http://127.0.0.1:8787',
      live_phase: 'offline',
      live_connected: false,
    });
    expect(status.cloud_tree.items.map((item: any) => [item.uid, item.kind, item.depth])).toEqual([
      ['f-default', 'folder', 0],
      ['n-1', 'note', 1],
    ]);
    expect(status.local_tree.counts).toEqual({ folders: 1, notes: 1 });
  });

  it('previews a merge without writing and applies one with a version bump', async () => {
    const harness = setup(snapshot(2));
    await invoke('vault_sync_pull');
    harness.cloud = snapshot(2, [NOTE_A, { ...NOTE_A, uid: 'n-cloud', title: '云端新增', markdown: 'cloud' }]);
    const preview = await invoke<any>('vault_sync_merge_preview', { serverUrl: 'http://127.0.0.1:8787' });
    expect(preview.cloud_version).toBe(2);
    expect(preview.merged_snapshot.notes.map((note: any) => note.uid)).toContain('n-cloud');
    const kinds = Object.fromEntries(
      preview.changes.map((change: any) => [change.uid, `${change.kind}:${change.source}`]),
    );
    expect(kinds['n-cloud']).toBe('remote-only:cloud');
    expect(kinds['n-1']).toBe('unchanged:both');
    expect(harness.cloud.version).toBe(2);

    const applied = await invoke<any>('vault_sync_merge_apply', { serverUrl: 'http://127.0.0.1:8787' });
    expect(applied.action).toBe('merge');
    expect(applied.version).toBe(3);
    expect(applied.counts).toEqual({ folders: 1, notes: 2 });
    expect(harness.cloud.notes).toHaveLength(2);
  });

  it('narrows a merge with vault_sync_merge_keep (keep server / keep client)', async () => {
    const clientNote = { ...NOTE_A, uid: 'n-client', title: '客户端独有', markdown: 'client', updated_at: '2026-01-05T00:00:00.000Z' };
    const cloudNote = { ...NOTE_A, uid: 'n-cloud', title: '服务器独有', markdown: 'cloud', updated_at: '2026-01-06T00:00:00.000Z' };
    const harness = setup(snapshot(2, [NOTE_A, cloudNote]));
    await invoke('vault_sync_pull');
    // Simulate the client having a client-only note (local snapshot) while the
    // cloud holds NOTE_A + n-cloud.
    await invoke('applied_vault_snapshot', { snapshot: snapshot(0, [NOTE_A, clientNote]) });
    harness.cloud = snapshot(3, [NOTE_A, cloudNote]);

    // Keep only the client: the server-only note is dropped; client-only stays.
    const keptClient = await invoke<any>('vault_sync_merge_keep', {
      serverUrl: 'http://127.0.0.1:8787',
      keep: 'client',
    });
    expect(keptClient.action).toBe('merge');
    expect(keptClient.version).toBe(4);
    expect(harness.cloud.notes.map((note: any) => note.uid)).toEqual(['n-1', 'n-client']);
    expect(keptClient.counts.notes).toBe(2);

    // Now the cloud gains a server-only note and loses n-client (the local
    // snapshot still has it): keep only the server drops n-client.
    const cloudOnly = { ...NOTE_A, uid: 'n-cloud2', title: '服务器再来', markdown: 'c2', updated_at: '2026-01-07T00:00:00.000Z' };
    harness.cloud = snapshot(5, [NOTE_A, cloudOnly]);
    const keptServer = await invoke<any>('vault_sync_merge_keep', {
      serverUrl: 'http://127.0.0.1:8787',
      keep: 'server',
    });
    expect(keptServer.version).toBe(6);
    expect(harness.cloud.notes.map((note: any) => note.uid)).toEqual(['n-1', 'n-cloud2']);

    // 'all' keeps both sides' exclusives.
    const cloudMore = { ...NOTE_A, uid: 'n-cloud3', title: '服务器第三篇', markdown: 'c3', updated_at: '2026-01-08T00:00:00.000Z' };
    harness.cloud = snapshot(7, [NOTE_A, cloudOnly, cloudMore]);
    const both = await invoke<any>('vault_sync_merge_keep', {
      serverUrl: 'http://127.0.0.1:8787',
      keep: 'all',
    });
    expect(both.action).toBe('merge');
    expect(harness.cloud.notes.map((note: any) => note.uid)).toEqual(['n-1', 'n-cloud2', 'n-cloud3']);
  });

  it('downloads a cloud snapshot and reports note uids as numeric ids', async () => {
    const harness = setup(snapshot(4));
    const pulled = await invoke<any>('vault_sync_pull', { serverUrl: 'http://127.0.0.1:8787' });
    expect(pulled).toMatchObject({ action: 'pull', version: 4, counts: { folders: 1, notes: 1 } });
    const ids = await invoke<any>('vault_note_ids', { uids: ['n-1', 'missing'] });
    expect(ids).toEqual({ ids: { 'n-1': 11 } });
    const fingerprint = await invoke<string>('vault_local_fingerprint');
    expect(fingerprint).toBe(snapshotFingerprint(normalizeVaultSnapshot(harness.cloud)));
    const exported = await invoke<any>('export_vault_snapshot');
    expect(exported.notes[0].markdown).toBe('# 笔记一\n\n正文');

    // A pre-built snapshot sent through applied_vault_snapshot is uploaded.
    const next = snapshot(0, [NOTE_A, { ...NOTE_A, uid: 'n-9', title: '导入', markdown: 'x' }]);
    const report = await invoke<any>('applied_vault_snapshot', { snapshot: next });
    expect(report).toEqual({ nodes: 3, folders: 1, notes: 2 });
    expect(harness.requests.some((request) => request.method === 'PUT' && request.url.endsWith('/api/vault/snapshot'))).toBe(true);
  });
});

describe('shared snapshot model', () => {
  it('builds a depth-first tree and diffs changes between local and cloud', () => {
    const nested = normalizeVaultSnapshot({
      version: 1,
      folders: [
        DEFAULT_FOLDER,
        { uid: 'f-child', parent_uid: 'f-default', title: '子目录', sort: 0, created_at: '' },
      ],
      notes: [
        { ...NOTE_A, uid: 'n-a', parent_uid: 'f-child', sort: 0, updated_at: '2026-01-02T00:00:00.000Z' },
        { ...NOTE_A, uid: 'n-b', parent_uid: 'f-default', sort: 0, updated_at: '2026-01-02T00:00:00.000Z' },
      ],
    });
    expect(vaultTree(nested).items.map((item) => [item.uid, item.kind, item.depth])).toEqual([
      ['f-default', 'folder', 0],
      ['f-child', 'folder', 1],
      ['n-a', 'note', 2],
      ['n-b', 'note', 1],
    ]);
    const local = normalizeVaultSnapshot({
      ...nested,
      notes: [
        { ...nested.notes[0], markdown: '本地新内容', updated_at: '2026-01-05T00:00:00.000Z' },
        nested.notes[1],
      ],
    });
    const merged = normalizeVaultSnapshot({
      ...nested,
      notes: [
        {
          ...nested.notes[0],
          uid: 'n-a',
          parent_uid: 'f-child',
          markdown: '本地新内容',
          updated_at: '2026-01-05T00:00:00.000Z',
        },
        nested.notes[1],
      ],
    });
    const changes = diffVaultSnapshots(local, nested, merged);
    const byUid = Object.fromEntries(changes.map((change) => [change.uid, `${change.kind}:${change.source}`]));
    expect(byUid['n-a']).toBe('updated:local');
    expect(byUid['n-b']).toBe('unchanged:both');
    expect(byUid['f-default']).toBe('unchanged:both');

    const classified = classifyVaultChanges(nested, local);
    expect(classified.changedNoteUids).toEqual(['n-a']);
    expect(classified.removedUids).toEqual([]);
  });
});

describe('vault socket: realtime note-text protocol', () => {
  const T0 = '2026-01-02T00:00:00.000Z';

  async function connectWithBaseline(harness: Harness, note: Record<string, unknown> = NOTE_A) {
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    const socket = harness.sockets[0];
    socket.emit('open', {});
    socket.emitText({ type: 'snapshot', version: 1, patches: true, snapshot: snapshot(1, [note]) });
    await tick();
    return socket;
  }

  it('sends note-text with base_updated_at taken from the server baseline', async () => {
    const harness = setup();
    const socket = await connectWithBaseline(harness);
    const status = await invoke<any>('vault_sync_send_note', {
      noteUid: 'n-1',
      markdown: '# 笔记一\n\n本地新正文',
    });
    expect(status.phase).toBe('connected');
    const frame = socket.frames().find((entry) => entry.type === 'note-text');
    // The base body is known, so only the compact splice travels.
    expect(frame).toMatchObject({
      type: 'note-text',
      note_uid: 'n-1',
      base_updated_at: T0,
    });
    expect(frame?.markdown).toBeUndefined();
    expect(typeof frame?.req).toBe('number');
    expect(applyTextPatch(NOTE_A.markdown, frame?.patch)).toBe('# 笔记一\n\n本地新正文');
    await invoke('vault_sync_stop');
  });

  it('keeps sending full markdown when the server does not advertise patch support', async () => {
    const harness = setup();
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    const socket = harness.sockets[0];
    socket.emit('open', {});
    // An older server: snapshot without `patches: true`.
    socket.emitText({ type: 'snapshot', version: 1, snapshot: snapshot(1, [NOTE_A]) });
    await tick();
    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: '# 笔记一\n\n本地新正文' });
    const frame = socket.frames().find((entry) => entry.type === 'note-text');
    expect(frame).toMatchObject({
      type: 'note-text',
      note_uid: 'n-1',
      markdown: '# 笔记一\n\n本地新正文',
      base_updated_at: T0,
    });
    expect(frame?.patch).toBeUndefined();
    await invoke('vault_sync_stop');
  });

  it('sends a full markdown frame when the base body is unknown', async () => {
    const harness = setup();
    const socket = await connectWithBaseline(harness);
    // A brand-new uid has no base body: no patch can be computed.
    await invoke('vault_sync_send_note', { noteUid: 'n-new', markdown: '全新正文' });
    const frame = socket.frames().find((entry) => entry.type === 'note-text');
    expect(frame).toMatchObject({ type: 'note-text', note_uid: 'n-new', markdown: '全新正文' });
    expect(frame?.patch).toBeUndefined();
    await invoke('vault_sync_stop');
  });

  it('coalesces edits while a frame is in flight and sends a patch after ack', async () => {
    const harness = setup();
    const base = { ...NOTE_A, markdown: '第一段\n\n第二段\n\n第三段' };
    const socket = await connectWithBaseline(harness, base);
    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: '第一段改\n\n第二段\n\n第三段' });
    // Typed again before the first frame is acknowledged: no second frame yet.
    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: '第一段改\n\n第二段改\n\n第三段' });
    const beforeAck = socket.frames().filter((entry) => entry.type === 'note-text');
    expect(beforeAck).toHaveLength(1);
    const ackAt = '2026-01-03T00:00:00.000Z';
    socket.emitText({
      type: 'note-ack',
      note_uid: 'n-1',
      updated_at: ackAt,
      version: 6,
      req: beforeAck[0].req,
    });
    await tick();
    const frames = socket.frames().filter((entry) => entry.type === 'note-text');
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({ note_uid: 'n-1', base_updated_at: ackAt });
    expect(frames[1].markdown).toBeUndefined();
    // The second patch is relative to the acknowledged body.
    expect(applyTextPatch('第一段改\n\n第二段\n\n第三段', frames[1].patch)).toBe(
      '第一段改\n\n第二段改\n\n第三段',
    );
    await invoke('vault_sync_stop');
  });

  it('applies a remote compact patch when the base matches', async () => {
    const harness = setup();
    const vaultChanges: any[] = [];
    const docUpdates: any[] = [];
    const stops: UnlistenFn[] = [
      await listen('vault:changed', (event) => vaultChanges.push(event.payload)),
      await listen('sync:doc-update', (event) => docUpdates.push(event.payload)),
    ];
    const socket = await connectWithBaseline(harness);
    const nextStamped = '2026-01-03T00:00:00.000Z';
    socket.emitText({
      type: 'note-text',
      note_uid: 'n-1',
      patch: { from: 9, delete: 0, insert: '远端' },
      base_updated_at: T0,
      updated_at: nextStamped,
      version: 5,
    });
    await tick();
    await tick();
    await tick();
    const expected = applyTextPatch(NOTE_A.markdown, { from: 9, delete: 0, insert: '远端' })!;
    expect(vaultChanges).toEqual([
      {
        reason: 'note-text',
        note_uids: ['n-1'],
        changed_note_ids: [11],
        removed_uids: [],
        version: 5,
        markdown: expected,
        updated_at: nextStamped,
      },
    ]);
    expect(docUpdates).toEqual([
      { doc_id: 'note-11', note_id: 11, markdown: expected, updated_at: nextStamped },
    ]);
    await invoke('vault_sync_stop');
    for (const stop of stops) stop();
  });

  it('requests the full body when a patch base does not match', async () => {
    const harness = setup();
    const vaultChanges: any[] = [];
    const stop = await listen('vault:changed', (event) => vaultChanges.push(event.payload));
    const socket = await connectWithBaseline(harness);
    socket.emitText({
      type: 'note-text',
      note_uid: 'n-1',
      patch: { from: 0, delete: 1, insert: 'X' },
      base_updated_at: '2026-01-01T00:00:00.000Z', // not our base
      updated_at: '2026-01-03T00:00:00.000Z',
      version: 5,
    });
    await tick();
    // Never guess: the patch is dropped and the note's authoritative body asked.
    expect(vaultChanges).toHaveLength(0);
    expect(socket.frames()).toContainEqual({ type: 'note-text-get', note_uid: 'n-1' });
    // The reply is a full-body frame handled like a regular remote edit.
    socket.emitText({
      type: 'note-text-state',
      note_uid: 'n-1',
      markdown: '权威正文',
      updated_at: '2026-01-03T00:00:00.000Z',
      version: 5,
    });
    await tick();
    await tick();
    expect(vaultChanges.at(-1)).toMatchObject({ markdown: '权威正文', version: 5 });
    await invoke('vault_sync_stop');
    stop();
  });

  it('falls back to a full frame after invalid_patch', async () => {
    const harness = setup();
    const socket = await connectWithBaseline(harness);
    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: '# 笔记一\n\n本地新正文' });
    const first = socket.frames().filter((entry) => entry.type === 'note-text')[0];
    expect(first.patch).toBeDefined();
    socket.emitText({
      type: 'note-error',
      note_uid: 'n-1',
      code: 'invalid_patch',
      message: '文本补丁无效',
      req: first.req,
    });
    await tick();
    const frames = socket.frames().filter((entry) => entry.type === 'note-text');
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({
      type: 'note-text',
      note_uid: 'n-1',
      markdown: '# 笔记一\n\n本地新正文',
      base_updated_at: T0,
    });
    expect(frames[1].patch).toBeUndefined();
    await invoke('vault_sync_stop');
  });

  it('does not send when the vault socket is offline', async () => {
    const harness = setup();
    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: '离线正文' });
    expect(harness.sockets).toHaveLength(0);
  });

  it('applies a remote note-text, emits vault:changed and sync:doc-update', async () => {
    const harness = setup();
    const vaultChanges: any[] = [];
    const docUpdates: any[] = [];
    const stops: UnlistenFn[] = [
      await listen('vault:changed', (event) => vaultChanges.push(event.payload)),
      await listen('sync:doc-update', (event) => docUpdates.push(event.payload)),
    ];
    const socket = await connectWithBaseline(harness);
    const nextStamped = '2026-01-03T00:00:00.000Z';
    socket.emitText({
      type: 'note-text',
      note_uid: 'n-1',
      markdown: '远端实时改过的正文',
      updated_at: nextStamped,
      version: 5,
    });
    await tick();
    await tick();
    await tick();
    expect(vaultChanges).toEqual([
      {
        reason: 'note-text',
        note_uids: ['n-1'],
        changed_note_ids: [11],
        removed_uids: [],
        version: 5,
        markdown: '远端实时改过的正文',
        updated_at: nextStamped,
      },
    ]);
    expect(docUpdates).toEqual([
      { doc_id: 'note-11', note_id: 11, markdown: '远端实时改过的正文', updated_at: nextStamped },
    ]);
    const live = await invoke<any>('vault_sync_live_status');
    expect(live.last_version).toBe(5);
    await invoke('vault_sync_stop');
    for (const stop of stops) stop();
  });

  it('reuses the cached uid mapping and carries the body on every note-text event', async () => {
    const harness = setup();
    const vaultChanges: any[] = [];
    const docUpdates: any[] = [];
    const stops: UnlistenFn[] = [
      await listen('vault:changed', (event) => vaultChanges.push(event.payload)),
      await listen('sync:doc-update', (event) => docUpdates.push(event.payload)),
    ];
    const socket = await connectWithBaseline(harness);
    const treeCallsBefore = harness.requests.filter((request) =>
      request.url.endsWith('/api/web/rpc/list_tree'),
    ).length;

    socket.emitText({
      type: 'note-text',
      note_uid: 'n-1',
      markdown: '第一版正文',
      updated_at: '2026-01-05T00:00:00.000Z',
      version: 6,
    });
    for (let i = 0; i < 3; i += 1) await tick();
    socket.emitText({
      type: 'note-text',
      note_uid: 'n-1',
      markdown: '第二版正文',
      updated_at: '2026-01-05T00:00:01.000Z',
      version: 7,
    });
    for (let i = 0; i < 3; i += 1) await tick();

    // The uid is mapped once and cached: at most one list_tree lookup total.
    const treeCallsAfter = harness.requests.filter((request) =>
      request.url.endsWith('/api/web/rpc/list_tree'),
    ).length;
    expect(treeCallsAfter - treeCallsBefore).toBeLessThanOrEqual(1);
    expect(vaultChanges).toEqual([
      {
        reason: 'note-text',
        note_uids: ['n-1'],
        changed_note_ids: [11],
        removed_uids: [],
        version: 6,
        markdown: '第一版正文',
        updated_at: '2026-01-05T00:00:00.000Z',
      },
      {
        reason: 'note-text',
        note_uids: ['n-1'],
        changed_note_ids: [11],
        removed_uids: [],
        version: 7,
        markdown: '第二版正文',
        updated_at: '2026-01-05T00:00:01.000Z',
      },
    ]);
    expect(docUpdates).toEqual([
      {
        doc_id: 'note-11',
        note_id: 11,
        markdown: '第一版正文',
        updated_at: '2026-01-05T00:00:00.000Z',
      },
      {
        doc_id: 'note-11',
        note_id: 11,
        markdown: '第二版正文',
        updated_at: '2026-01-05T00:00:01.000Z',
      },
    ]);
    await invoke('vault_sync_stop');
    for (const stop of stops) stop();
  });

  it('merges a remote note-text with a pending local edit and resends the merged body', async () => {
    const harness = setup();
    const base = { ...NOTE_A, markdown: 'a\nb\nc\n' };
    const vaultChanges: any[] = [];
    const stop = await listen('vault:changed', (event) => vaultChanges.push(event.payload));
    const socket = await connectWithBaseline(harness, base);

    // Local: line 3 changed (pending, based on T0).
    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: 'a\nb\nLOCAL\n' });
    // Remote: line 1 changed meanwhile.
    const remoteAt = '2026-01-03T00:00:00.000Z';
    socket.emitText({
      type: 'note-text',
      note_uid: 'n-1',
      markdown: 'A\nb\nc\n',
      updated_at: remoteAt,
      version: 6,
    });
    for (let i = 0; i < 6; i += 1) await tick();

    const resend = socket
      .frames()
      .filter((entry) => entry.type === 'note-text')
      .pop();
    expect(resend).toMatchObject({
      type: 'note-text',
      note_uid: 'n-1',
      base_updated_at: remoteAt,
    });
    expect(resend?.markdown).toBeUndefined();
    expect(applyTextPatch('A\nb\nc\n', resend?.patch)).toBe('A\nb\nLOCAL\n');
    const merged = vaultChanges[vaultChanges.length - 1];
    expect(merged).toMatchObject({
      reason: 'note-text',
      note_uids: ['n-1'],
      changed_note_ids: [11],
      version: 6,
    });
    // The announced body is the merge result (what the local snapshot holds),
    // with the remote revision stamp.
    expect(merged.markdown).toBe('A\nb\nLOCAL\n');
    expect(merged.updated_at).toBe(remoteAt);
    await invoke('vault_sync_stop');
    stop();
  });

  it('merges a conflicting note-conflict response and resends against the server stamp', async () => {
    const harness = setup();
    const vaultChanges: any[] = [];
    const stop = await listen('vault:changed', (event) => vaultChanges.push(event.payload));
    const socket = await connectWithBaseline(harness, { ...NOTE_A, markdown: 'one\ntwo\nthree\n' });

    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: 'one\ntwo\nLOCAL\n' });
    const conflictAt = '2026-01-04T00:00:00.000Z';
    socket.emitText({
      type: 'note-conflict',
      note_uid: 'n-1',
      markdown: 'one\ntwo\nREMOTE\n',
      updated_at: conflictAt,
      version: 9,
    });
    for (let i = 0; i < 6; i += 1) await tick();

    const lastFrame = socket.frames().filter((entry) => entry.type === 'note-text').pop();
    expect(lastFrame?.type).toBe('note-text');
    expect(lastFrame?.base_updated_at).toBe(conflictAt);
    // Both sides edited the same line: remote is newer (conflictAt > T0) and wins.
    expect(lastFrame?.markdown).toBe('one\ntwo\nREMOTE\n');
    expect(vaultChanges[vaultChanges.length - 1]).toMatchObject({
      reason: 'note-text',
      note_uids: ['n-1'],
      version: 9,
    });
    await invoke('vault_sync_stop');
    stop();
  });

  it('adopts the acknowledged version and stamp for the next sendNote', async () => {
    const harness = setup();
    const socket = await connectWithBaseline(harness);
    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: 'first' });
    const ackAt = '2026-01-06T00:00:00.000Z';
    socket.emitText({ type: 'note-ack', note_uid: 'n-1', updated_at: ackAt, version: 12 });
    await tick();
    const live = await invoke<any>('vault_sync_live_status');
    expect(live).toMatchObject({ phase: 'connected', connected: true, last_version: 12 });

    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: 'second' });
    const frames = socket.frames().filter((entry) => entry.type === 'note-text');
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({ base_updated_at: ackAt });
    expect(frames[1].markdown).toBeUndefined();
    expect(applyTextPatch('first', frames[1].patch)).toBe('second');
    await invoke('vault_sync_stop');
  });

  it('applies a compact conflict patch and resends the merged body as a patch', async () => {
    const harness = setup();
    const base = { ...NOTE_A, markdown: 'one\ntwo\nthree\n' };
    const vaultChanges: any[] = [];
    const stop = await listen('vault:changed', (event) => vaultChanges.push(event.payload));
    const socket = await connectWithBaseline(harness, base);

    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: 'ONE\ntwo\nthree\n' });
    const sent = socket.frames().filter((entry) => entry.type === 'note-text')[0];
    expect(sent.patch).toBeDefined();
    const conflictAt = '2026-01-04T00:00:00.000Z';
    const serverMarkdown = 'one\ntwo\nTHREE\n';
    socket.emitText({
      type: 'note-conflict',
      note_uid: 'n-1',
      patch: { from: 8, delete: 5, insert: 'THREE' },
      base_updated_at: T0,
      updated_at: conflictAt,
      version: 9,
      req: sent.req,
    });
    for (let i = 0; i < 6; i += 1) await tick();

    const resend = socket.frames().filter((entry) => entry.type === 'note-text').pop();
    expect(resend).toMatchObject({ type: 'note-text', note_uid: 'n-1', base_updated_at: conflictAt });
    expect(resend?.markdown).toBeUndefined();
    expect(applyTextPatch(serverMarkdown, resend?.patch)).toBe('ONE\ntwo\nTHREE\n');
    expect(vaultChanges.at(-1)).toMatchObject({
      reason: 'note-text',
      note_uids: ['n-1'],
      version: 9,
      markdown: 'ONE\ntwo\nTHREE\n',
    });
    await invoke('vault_sync_stop');
    stop();
  });

  it('drops the pending edit on note-error without throwing', async () => {
    const harness = setup();
    const socket = await connectWithBaseline(harness);
    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: 'bad' });
    socket.emitText({ type: 'note-error', note_uid: 'n-1', code: 'not_found', message: '笔记不存在' });
    await tick();
    const live = await invoke<any>('vault_sync_live_status');
    expect(live.last_error).toBe('笔记不存在');
    await invoke('vault_sync_stop');
  });
});

describe('vault socket: block-level sync protocol', () => {
  const T0 = '2026-01-02T00:00:00.000Z';

  async function connectBlockSync(harness: Harness, markdown: string) {
    await invoke('vault_sync_start', { serverUrl: 'http://127.0.0.1:8787' });
    const socket = harness.sockets[0];
    socket.emit('open', {});
    socket.emitText({
      type: 'snapshot',
      version: 1,
      patches: true,
      blockSync: true,
      snapshot: snapshot(1, [{ ...NOTE_A, markdown, updated_at: T0 }]),
    });
    await tick();
    return socket;
  }

  it('sends block ops and merges a remote block op while a local edit is pending', async () => {
    const harness = setup();
    const vaultChanges: any[] = [];
    const stop = await listen('vault:changed', (event) => vaultChanges.push(event.payload));
    const markdown = '第一段\n\n第二段\n\n第三段';
    const socket = await connectBlockSync(harness, markdown);
    const h = (text: string) => textFingerprint(text);

    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: '第一段改\n\n第二段\n\n第三段' });
    const first = socket.frames().find((entry) => entry.type === 'note-text');
    expect(first).toMatchObject({
      type: 'note-text',
      note_uid: 'n-1',
      ops: [{ op: 'update', base_hash: h('第一段'), content: '第一段改', hint: 0 }],
    });
    expect(first?.markdown).toBeUndefined();
    expect(first?.patch).toBeUndefined();
    expect(typeof first?.req).toBe('number');

    // A peer changed another block while our frame is still in flight.
    const remoteAt = '2026-01-03T00:00:00.000Z';
    socket.emitText({
      type: 'note-block-ops',
      note_uid: 'n-1',
      ops: [{ op: 'update', base_hash: h('第三段'), content: '第三段改', hint: 2 }],
      updated_at: remoteAt,
      version: 5,
    });
    for (let i = 0; i < 6; i += 1) await tick();
    expect(vaultChanges.at(-1)).toMatchObject({
      reason: 'note-text',
      markdown: '第一段改\n\n第二段\n\n第三段改',
    });

    socket.emitText({
      type: 'note-block-ack',
      note_uid: 'n-1',
      results: [{ status: 'ok', index: 0, hash: h('第一段改') }],
      blocks: [h('第一段改'), h('第二段'), h('第三段改')],
      updated_at: remoteAt,
      version: 5,
      req: first?.req,
    });
    for (let i = 0; i < 6; i += 1) await tick();
    // Our baseline now includes the peer's block: no redundant resend.
    expect(socket.frames().filter((entry) => entry.type === 'note-text')).toHaveLength(1);

    // The next local edit is diffed against the merged baseline.
    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: '第一段改\n\n第二段\n\n第三段改2' });
    const second = socket.frames().filter((entry) => entry.type === 'note-text').at(-1);
    expect(second).toMatchObject({
      ops: [{ op: 'update', base_hash: h('第三段改'), content: '第三段改2', hint: 2 }],
    });
    await invoke('vault_sync_stop');
    stop();
  });

  it('resolves a same-block conflict by merging and resending the merged block', async () => {
    const harness = setup();
    const vaultChanges: any[] = [];
    const stop = await listen('vault:changed', (event) => vaultChanges.push(event.payload));
    const markdown = '行一\n行二\n行三';
    const socket = await connectBlockSync(harness, markdown);
    const h = (text: string) => textFingerprint(text);

    await invoke('vault_sync_send_note', { noteUid: 'n-1', markdown: '行一本地\n行二\n行三' });
    const first = socket.frames().find((entry) => entry.type === 'note-text');
    const remoteMarkdown = '行一\n行二\n行三远端';
    const conflictAt = '2026-01-04T00:00:00.000Z';
    socket.emitText({
      type: 'note-block-ack',
      note_uid: 'n-1',
      results: [{
        status: 'conflict',
        index: 0,
        hash: h(remoteMarkdown),
        content: remoteMarkdown,
      }],
      blocks: [h(remoteMarkdown)],
      updated_at: conflictAt,
      version: 6,
      req: first?.req,
    });
    for (let i = 0; i < 8; i += 1) await tick();
    const merged = '行一本地\n行二\n行三远端';
    expect(vaultChanges.at(-1)).toMatchObject({ markdown: merged });
    const followup = socket.frames().filter((entry) => entry.type === 'note-text').at(-1);
    expect(followup).toMatchObject({
      ops: [{ op: 'update', base_hash: h(remoteMarkdown), content: merged, hint: 0 }],
    });
    await invoke('vault_sync_stop');
    stop();
  });

  it('merges table cell ops from different cells in the same table block', async () => {
    const harness = setup();
    const vaultChanges: any[] = [];
    const stop = await listen('vault:changed', (event) => vaultChanges.push(event.payload));
    const table = '| A | B |\n| --- | --- |\n| 1 | 2 |';
    const socket = await connectBlockSync(harness, table);
    const h = (text: string) => textFingerprint(text);

    await invoke('vault_sync_send_note', {
      noteUid: 'n-1',
      markdown: '| A | B2 |\n| --- | --- |\n| 1 | 2 |',
    });
    const first = socket.frames().find((entry) => entry.type === 'note-text');
    expect(first?.ops).toEqual([{
      op: 'update_cell',
      base_hash: h(table),
      row: 0,
      col: 1,
      base_cell_hash: cellHash('B'),
      content: 'B2',
      hint: 0,
    }]);

    // A peer edits another cell of the same table from the same old table.
    const remoteAt = '2026-01-05T00:00:00.000Z';
    socket.emitText({
      type: 'note-block-ops',
      note_uid: 'n-1',
      ops: [{ op: 'update_cell', base_hash: h(table), row: 1, col: 0, base_cell_hash: cellHash('1'), content: '1x', hint: 0 }],
      updated_at: remoteAt,
      version: 7,
    });
    for (let i = 0; i < 6; i += 1) await tick();
    const merged = vaultChanges.at(-1)?.markdown as string;
    expect(merged).toContain('| A | B2 |');
    expect(merged).toContain('| 1x | 2 |');

    socket.emitText({
      type: 'note-block-ack',
      note_uid: 'n-1',
      results: [{ status: 'ok', index: 0, hash: h('| A | B2 |\n| --- | --- |\n| 1 | 2 |') }],
      blocks: [h(merged)],
      updated_at: remoteAt,
      version: 7,
      req: first?.req,
    });
    for (let i = 0; i < 6; i += 1) await tick();
    await invoke('vault_sync_stop');
    stop();
  });
});
