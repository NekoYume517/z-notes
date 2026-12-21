import { createElement, forwardRef, useEffect, useImperativeHandle } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollabRoomConfig } from '../collab/collabSession';
import { createPresenceSession } from '../collab/presenceClient';
import ShareEditorPage from './ShareEditorPage';
import { applyTextPatch, diffTextPatch, textFingerprint } from '../sync/textPatch';

/** Probe standing in for the lazy editor chunk (keeps the test light). */
const editorProbe = vi.hoisted(() => ({
  rooms: [] as Array<CollabRoomConfig | null>,
  applied: [] as string[],
  resolvers: [] as Array<((href: string | null | undefined) => string | null) | undefined>,
  renders: 0,
  localChange: null as ((markdown: string) => void) | null,
}));

vi.mock('./ShareEditorSurface', () => {
  const Probe = forwardRef(function Probe(
    props: {
      initialMarkdown: string;
      onLocalChange: (markdown: string) => void;
      presenceRoom?: CollabRoomConfig | null;
      onready?: () => void;
      resolveAssetUrl?: (href: string | null | undefined) => string | null;
    },
    ref,
  ) {
    editorProbe.renders += 1;
    editorProbe.rooms.push(props.presenceRoom ?? null);
    editorProbe.resolvers.push(props.resolveAssetUrl);
    editorProbe.localChange = props.onLocalChange;
    useImperativeHandle(ref, () => ({
      applyRemoteMarkdown: (markdown: string) => {
        editorProbe.applied.push(markdown);
      },
    }));
    useEffect(() => {
      props.onready?.();
    }, []);
    return createElement('div', { 'data-testid': 'editor-probe' }, props.initialMarkdown);
  });
  return { default: Probe };
});

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  url = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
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
    this.onclose?.();
  }
  serverOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  serverSend(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
  frames(): Array<Record<string, any>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, any>);
  }
}

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

afterEach(() => {
  if (root) {
    flushSync(() => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  FakeSocket.instances = [];
  editorProbe.rooms = [];
  editorProbe.applied = [];
  editorProbe.resolvers = [];
  editorProbe.renders = 0;
  editorProbe.localChange = null;
  document.body.innerHTML = '';
});

function mountPage(shared: Record<string, unknown>, token = 'zs1.token') {
  const fetchImpl = vi.fn(async () =>
    new Response(JSON.stringify(shared), { status: 200, headers: { 'content-type': 'application/json' } }),
  ) as unknown as typeof fetch;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  flushSync(() =>
    root!.render(
      createElement(ShareEditorPage, {
        token,
        origin: 'http://127.0.0.1:8787',
        fetchImpl,
        websocketImpl: FakeSocket as unknown as typeof WebSocket,
      }),
    ),
  );
  return { fetchImpl };
}

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync(() => {});
};

const baseShare = {
  doc_id: 'note-7',
  title: '共享笔记',
  text: '# 共享笔记\n\n正文',
  permission: 'write',
  can_write: true,
};

describe('ShareEditorPage presence over the share socket', () => {
  it('resolves Markdown assets references through the share attachment route', async () => {
    mountPage(baseShare);
    await flush();
    // The editor surface is lazy-loaded; wait for its first render.
    await vi.waitFor(() => expect(editorProbe.resolvers.length).toBeGreaterThan(0));
    const resolve = editorProbe.resolvers.at(-1);
    expect(typeof resolve).toBe('function');
    expect(resolve?.('assets/pic-1.png#znotes-w=300')).toBe(
      'http://127.0.0.1:8787/api/web/share/attachment/pic-1.png?token=zs1.token',
    );
    expect(resolve?.('../outside.png')).toBeNull();
  });

  it('shows a remote peer name after a presence frame and lists it in the snapshot', async () => {
    mountPage(baseShare);
    await flush();
    expect(FakeSocket.instances).toHaveLength(1);
    const socket = FakeSocket.instances[0];
    expect(socket.url).toContain('/api/web/sync?doc=note-7&token=zs1.token');
    socket.serverOpen();
    await flush();

    socket.serverSend({
      type: 'presence-snapshot',
      note_uid: 'n-rot',
      client_id: 99,
      peers: [{ client_id: 7, name: '小周', color: '#12a594', cursor: { anchor: 1, head: 1 }, section: '正文', at_ms: 1 }],
    });
    await flush();
    const status = container!.querySelector('.share-editor-status')!;
    expect(status.textContent).toContain('小周 也在编辑');
    expect(status.getAttribute('data-online')).toBe('1');
    expect(status.querySelector('.share-editor-connection')?.textContent).toBeTruthy();
    expect(status.querySelector('.share-editor-online')?.textContent).toBe('小周 也在编辑');

    // A second peer joins through an incremental presence frame.
    socket.serverSend({
      type: 'presence',
      note_uid: 'n-rot',
      client_id: 8,
      name: '阿甲',
      color: '#e5484d',
      cursor: null,
      section: '',
      at_ms: 2,
    });
    await flush();
    expect(container!.querySelector('.share-editor-status')!.textContent).toContain('小周、阿甲 正在编辑');

    // A leave frame removes the first peer again.
    socket.serverSend({ type: 'presence-leave', note_uid: 'n-rot', client_id: 7 });
    await flush();
    expect(container!.querySelector('.share-editor-status')!.textContent).toContain('阿甲 也在编辑');
  });

  it('does not re-render the page or editor for cursor-only presence frames', async () => {
    mountPage(baseShare);
    await flush();
    const socket = FakeSocket.instances[0];
    socket.serverOpen();
    await flush();
    socket.serverSend({
      type: 'presence-snapshot',
      note_uid: 'n-rot',
      client_id: 99,
      peers: [{ client_id: 7, name: '小周', color: '#12a594', cursor: { anchor: 1, head: 1 }, section: '正文', at_ms: 1 }],
    });
    await flush();
    const beforeRenders = editorProbe.renders;
    const beforeDom = container!.innerHTML;
    for (let i = 0; i < 5; i += 1) {
      socket.serverSend({
        type: 'presence',
        note_uid: 'n-rot',
        client_id: 7,
        name: '小周',
        color: '#12a594',
        cursor: { anchor: 10 + i, head: 10 + i },
        section: '正文',
        at_ms: 10 + i,
      });
    }
    await flush();
    expect(editorProbe.renders).toBe(beforeRenders);
    expect(container!.innerHTML).toBe(beforeDom);
    expect(container!.querySelector('.share-editor-status')!.textContent).toContain('小周 也在编辑');
    // A roster change (peer leaves) still updates the page.
    socket.serverSend({ type: 'presence-leave', note_uid: 'n-rot', client_id: 7 });
    await flush();
    expect(editorProbe.renders).toBeGreaterThan(beforeRenders);
    expect(container!.querySelector('.share-editor-status')!.textContent).not.toContain('小周');
  });

  it('passes a presence-only room to the editor and bridges its frames over the share socket', async () => {
    mountPage(baseShare);
    await flush();
    const socket = FakeSocket.instances[0];
    socket.serverOpen();
    await flush();

    const room = editorProbe.rooms[editorProbe.rooms.length - 1];
    expect(room).not.toBeNull();
    expect(room).toMatchObject({
      docId: 'note-7',
      role: 'write',
      presenceOnly: true,
    });
    expect(room!.displayName).toMatch(/^访客-/);

    // Drive the real presence session over the room's injected transport: it
    // must send its own `presence` frame over the same share socket.
    expect(room!.transportFactory).toBeTypeOf('function');
    const session = createPresenceSession(room!);
    session.subscribe(() => {});
    session.connect();
    await flush();
    const presenceFrames = socket.frames().filter((frame) => frame.type === 'presence');
    expect(presenceFrames.length).toBeGreaterThanOrEqual(1);
    expect(presenceFrames[presenceFrames.length - 1]).toMatchObject({ type: 'presence', name: room!.displayName });
    expect(presenceFrames.every((frame) => typeof frame.cursor === 'object' || frame.cursor === null)).toBe(true);

    // A server presence frame (with the server's resolved note uid) reaches
    // the room despite the share page not knowing that uid, and a local
    // selection is broadcast through the same socket.
    socket.serverSend({
      type: 'presence',
      note_uid: 'n-server-uid',
      client_id: 7,
      name: '小周',
      color: '#12a594',
      cursor: { anchor: 2, head: 6 },
      section: '正文',
      at_ms: Date.now(),
    });
    await flush();
    const peers = session.snapshot.presence;
    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({ clientId: 7, displayName: '小周', section: '正文' });
    expect(peers[0].cursor).not.toBeNull();

    // Broadcast the local selection and see it on the wire.
    const before = socket.frames().filter((frame) => frame.type === 'presence').length;
    // Presence sends are coalesced (50 ms gap), so wait past the window.
    session.sendSelection({ anchor: new Uint8Array([0, 0, 0, 1]), head: new Uint8Array([0, 0, 0, 4]) }, '第二段');
    await new Promise((resolve) => setTimeout(resolve, 130));
    await flush();
    const after = socket.frames().filter((frame) => frame.type === 'presence');
    expect(after.length).toBeGreaterThan(before);
    expect(after[after.length - 1]).toMatchObject({ section: '第二段' });

    session.dispose();
  });

  it('keeps the read-only room on a read link and still shows remote cursors', async () => {
    mountPage({ ...baseShare, permission: 'read', can_write: false });
    await flush();
    const socket = FakeSocket.instances[0];
    socket.serverOpen();
    await flush();
    const room = editorProbe.rooms[editorProbe.rooms.length - 1];
    expect(room).toMatchObject({ role: 'read', presenceOnly: true });
    expect(container!.querySelector('.share-editor-status')!.textContent).toContain('只读查看');

    socket.serverSend({
      type: 'presence',
      note_uid: 'n-server-uid',
      client_id: 7,
      name: '小周',
      color: '#12a594',
      cursor: { anchor: 2, head: 2 },
      section: '',
      at_ms: Date.now(),
    });
    await flush();
    expect(container!.querySelector('.share-editor-status')!.textContent).toContain('小周 也在编辑');
  });

  it('relays read-only temporary-share presence on the temp document and shows the owner cursor', async () => {
    const docId = 'temp-0123456789abcdef';
    mountPage({ ...baseShare, doc_id: docId, permission: 'read', can_write: false });
    await flush();
    const socket = FakeSocket.instances[0];
    expect(socket.url).toContain(`/api/web/sync?doc=${docId}&token=zs1.token`);
    socket.serverOpen();
    await flush();

    const room = editorProbe.rooms[editorProbe.rooms.length - 1];
    expect(room).toMatchObject({
      docId,
      noteUid: docId,
      role: 'read',
      presenceOnly: true,
    });
    const session = createPresenceSession(room!);
    session.subscribe(() => {});
    session.connect();
    await flush();
    const own = socket.frames().filter((frame) => frame.type === 'presence');
    expect(own.length).toBeGreaterThanOrEqual(1);
    expect(own[own.length - 1]).toMatchObject({ type: 'presence', note_uid: docId });

    // The desktop owner's presence (same temp document room) reaches the
    // read-only room with its cursor and device label.
    socket.serverSend({
      type: 'presence',
      note_uid: docId,
      client_id: 41,
      name: '分享者',
      color: '#0091ff',
      device: 'Z-Notes 桌面端',
      cursor: { anchor: 3, head: 9 },
      section: '正文',
      at_ms: Date.now(),
    });
    await flush();
    const peers = session.snapshot.presence;
    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({
      clientId: 41,
      displayName: '分享者',
      device: 'Z-Notes 桌面端',
      section: '正文',
    });
    expect(peers[0].cursor).not.toBeNull();
    expect(container!.querySelector('.share-editor-status')!.textContent).toContain('分享者 也在编辑');

    // The reader's own position goes out on the same share socket.
    session.sendSelection(
      { anchor: new Uint8Array([0, 0, 0, 2]), head: new Uint8Array([0, 0, 0, 2]) },
      '开头',
    );
    await new Promise((resolve) => setTimeout(resolve, 130));
    await flush();
    const after = socket.frames().filter((frame) => frame.type === 'presence');
    expect(after[after.length - 1].cursor).toEqual({ anchor: 2, head: 2 });
    expect(after[after.length - 1].section).toBe('开头');
    session.dispose();
  });

  it('shows the link-invalid state when a purged or expired temporary link is opened', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'invalid_token', message: '分享链接无效' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() =>
      root!.render(
        createElement(ShareEditorPage, {
          token: 'zs1.dead.token',
          origin: 'http://127.0.0.1:8787',
          fetchImpl,
          websocketImpl: FakeSocket as unknown as typeof WebSocket,
        }),
      ),
    );
    await flush();
    expect(container.querySelector('.share-editor-failure h1')?.textContent).toBe('分享链接无效');
    expect(container.querySelector('.share-editor-failure')?.textContent).toContain('已经失效');
    expect(container.querySelector('.share-editor-failure-badge')?.textContent).toBe('!');
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it('shows the styled loading state with a spinner while the share link resolves', async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() =>
      root!.render(
        createElement(ShareEditorPage, {
          token: 'zs1.token',
          origin: 'http://127.0.0.1:8787',
          fetchImpl,
          websocketImpl: FakeSocket as unknown as typeof WebSocket,
        }),
      ),
    );
    await flush();
    const loading = container.querySelector('.share-editor-loading');
    expect(loading?.getAttribute('role')).toBe('status');
    expect(loading?.querySelector('.share-editor-spinner')).not.toBeNull();
    expect(loading?.textContent).toContain('正在打开分享');
    expect(container.querySelector('.share-editor-status')).toBeNull();
  });

  it('stops a live temporary share page when the server reports the link is gone', async () => {
    mountPage({ ...baseShare, doc_id: 'temp-0123456789abcdef' });
    await flush();
    const socket = FakeSocket.instances[0];
    socket.serverOpen();
    await flush();
    socket.serverSend({ type: 'error', code: 'invalid_token', message: '分享链接无效' });
    await flush();
    expect(container!.querySelector('.share-editor-failure h1')?.textContent).toBe('分享链接无效');
    expect(socket.readyState).toBe(3);
  });

  it('drops the presence room registry when a revoked link stops the page', async () => {
    mountPage(baseShare);
    await flush();
    const socket = FakeSocket.instances[0];
    socket.serverOpen();
    await flush();
    socket.serverSend({ type: 'error', code: 'share_revoked' });
    await flush();
    expect(container!.querySelector('.share-editor-failure h1')?.textContent).toBe('分享链接已被撤销');
    expect(socket.readyState).toBe(3);
    // No presence frame is sent after the failure tore the connection down.
    socket.sent = [];
    socket.serverSend({ type: 'presence', client_id: 5, name: 'x' });
    await flush();
    expect(container!.querySelector('.share-editor-status')).toBeNull();
  });
});

describe('ShareEditorPage text sync patches', () => {
  async function openShare(shared: Record<string, unknown> = baseShare) {
    mountPage(shared);
    await flush();
    const socket = FakeSocket.instances[0];
    socket.serverOpen();
    await flush();
    const text = String(shared.text ?? '');
    socket.serverSend({
      type: 'snapshot',
      doc_id: shared.doc_id,
      text,
      rev: textFingerprint(text),
      permission: shared.permission ?? 'write',
    });
    await flush();
    return socket;
  }

  const waitSend = async () => {
    await new Promise((resolve) => setTimeout(resolve, 380));
    await flush();
  };

  /** Let the coalesced remote-apply animation frame run, then flush React. */
  const waitFrame = async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    await flush();
  };

  it('announces patch support and sends a compact patch after the debounce', async () => {
    const socket = await openShare();
    expect(socket.frames()[0]).toEqual({ type: 'hello', patch: true, blockSync: true });
    editorProbe.localChange!('# 共享笔记\n\n正文改了');
    await waitSend();
    const updates = socket.frames().filter((frame) => frame.type === 'update');
    expect(updates).toHaveLength(1);
    const update = updates[0];
    expect(update.base_rev).toBe(textFingerprint(baseShare.text));
    expect(typeof update.req).toBe('number');
    expect(update.text).toBeUndefined();
    expect(applyTextPatch(baseShare.text, update.patch)).toBe('# 共享笔记\n\n正文改了');
  });

  it('debounces rapid edits into one trailing frame 300ms after the last keystroke', async () => {
    const socket = await openShare();
    editorProbe.localChange!('# 共享笔记\n\n正文1');
    await new Promise((resolve) => setTimeout(resolve, 120));
    editorProbe.localChange!('# 共享笔记\n\n正文12');
    await new Promise((resolve) => setTimeout(resolve, 120));
    // Still inside the trailing window of the second edit: nothing sent yet.
    expect(socket.frames().filter((frame) => frame.type === 'update')).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 240));
    await flush();
    const updates = socket.frames().filter((frame) => frame.type === 'update');
    expect(updates).toHaveLength(1);
    expect(applyTextPatch(baseShare.text, updates[0].patch)).toBe('# 共享笔记\n\n正文12');
  });

  it('flushes a pending edit immediately when the page becomes hidden', async () => {
    const socket = await openShare();
    editorProbe.localChange!('# 共享笔记\n\n隐藏前');
    expect(socket.frames().filter((frame) => frame.type === 'update')).toHaveLength(0);
    const descriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    try {
      document.dispatchEvent(new Event('visibilitychange'));
    } finally {
      if (descriptor) Object.defineProperty(document, 'visibilityState', descriptor);
      else delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    await flush();
    const updates = socket.frames().filter((frame) => frame.type === 'update');
    expect(updates).toHaveLength(1);
    expect(applyTextPatch(baseShare.text, updates[0].patch)).toBe('# 共享笔记\n\n隐藏前');
  });

  it('flushes a pending edit on unmount before closing the socket', async () => {
    const socket = await openShare();
    editorProbe.localChange!('# 共享笔记\n\n卸载前');
    flushSync(() => root?.unmount());
    root = null;
    const updates = socket.frames().filter((frame) => frame.type === 'update');
    expect(updates).toHaveLength(1);
    expect(applyTextPatch(baseShare.text, updates[0].patch)).toBe('# 共享笔记\n\n卸载前');
  });

  it('keeps one frame in flight and sends the next edit as a patch after ack', async () => {
    const socket = await openShare();
    editorProbe.localChange!('# 共享笔记\n\n正文A');
    await waitSend();
    const first = socket.frames().filter((frame) => frame.type === 'update');
    expect(first).toHaveLength(1);
    // Typed again before the ack: coalesced, no second frame on the wire.
    editorProbe.localChange!('# 共享笔记\n\n正文AB');
    await waitSend();
    expect(socket.frames().filter((frame) => frame.type === 'update')).toHaveLength(1);
    socket.serverSend({
      type: 'ack',
      doc_id: 'note-7',
      rev: textFingerprint('# 共享笔记\n\n正文A'),
      req: first[0].req,
    });
    await flush();
    const updates = socket.frames().filter((frame) => frame.type === 'update');
    expect(updates).toHaveLength(2);
    expect(updates[1].base_rev).toBe(textFingerprint('# 共享笔记\n\n正文A'));
    expect(updates[1].text).toBeUndefined();
    expect(applyTextPatch('# 共享笔记\n\n正文A', updates[1].patch)).toBe('# 共享笔记\n\n正文AB');
  });

  it('applies a remote compact patch, ignores stale bases and resyncs with a snapshot', async () => {
    const socket = await openShare();
    const remote = '# 共享笔记\n\n远端修改';
    socket.serverSend({
      type: 'update',
      doc_id: 'note-7',
      patch: diffTextPatch(baseShare.text, remote),
      base_rev: textFingerprint(baseShare.text),
      rev: textFingerprint(remote),
    });
    await waitFrame();
    expect(editorProbe.applied.at(-1)).toBe(remote);

    // A patch against an unknown base is never applied; ask for a snapshot.
    socket.serverSend({
      type: 'update',
      doc_id: 'note-7',
      patch: { from: 0, delete: 1, insert: 'X' },
      base_rev: 'deadbeefdeadbeef',
      rev: 'cafebabecafebabe',
    });
    await waitFrame();
    expect(editorProbe.applied.at(-1)).toBe(remote);
    expect(socket.frames()).toContainEqual({ type: 'resync' });
    const resynced = '# 共享笔记\n\n重同步正文';
    socket.serverSend({
      type: 'snapshot',
      doc_id: 'note-7',
      text: resynced,
      rev: textFingerprint(resynced),
      permission: 'write',
    });
    await waitFrame();
    expect(editorProbe.applied.at(-1)).toBe(resynced);
  });

  it('rebases on a compact conflict patch computed from the in-flight base', async () => {
    const socket = await openShare();
    editorProbe.localChange!('# 共享笔记\n\n本地改');
    await waitSend();
    const first = socket.frames().filter((frame) => frame.type === 'update')[0];
    const serverText = '# 共享笔记\n\n服务器正文';
    socket.serverSend({
      type: 'conflict',
      doc_id: 'note-7',
      patch: diffTextPatch(baseShare.text, serverText),
      base_rev: textFingerprint(baseShare.text),
      rev: textFingerprint(serverText),
      req: first.req,
    });
    await waitFrame();
    expect(editorProbe.applied.at(-1)).toBe(serverText);
  });

  it('falls back to full-text updates against an older server without rev', async () => {
    mountPage(baseShare);
    await flush();
    const socket = FakeSocket.instances[0];
    socket.serverOpen();
    await flush();
    // Old server snapshot: full text but no revision fingerprint.
    socket.serverSend({
      type: 'snapshot',
      doc_id: 'note-7',
      text: baseShare.text,
      permission: 'write',
    });
    await flush();
    editorProbe.localChange!('# 共享笔记\n\n旧服务端改');
    await waitSend();
    const updates = socket.frames().filter((frame) => frame.type === 'update');
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ type: 'update', text: '# 共享笔记\n\n旧服务端改' });
    expect(updates[0].patch).toBeUndefined();
  });

  it('keeps a read-only guest observing patches without sending updates', async () => {
    const socket = await openShare({
      ...baseShare,
      permission: 'read',
      can_write: false,
    });
    expect(socket.frames()[0]).toEqual({ type: 'hello', patch: true, blockSync: true });
    const remote = '# 共享笔记\n\n只读端看到的新正文';
    socket.serverSend({
      type: 'update',
      doc_id: 'note-7',
      patch: diffTextPatch(baseShare.text, remote),
      base_rev: textFingerprint(baseShare.text),
      rev: textFingerprint(remote),
    });
    await waitFrame();
    expect(editorProbe.applied.at(-1)).toBe(remote);
    expect(socket.frames().filter((frame) => frame.type === 'update')).toHaveLength(0);
  });

  it('rebases on a conflict frame that matches the in-flight request', async () => {
    const socket = await openShare();
    editorProbe.localChange!('# 共享笔记\n\n本地改');
    await waitSend();
    const first = socket.frames().filter((frame) => frame.type === 'update')[0];
    const serverText = '# 共享笔记\n\n服务器正文';
    socket.serverSend({
      type: 'conflict',
      doc_id: 'note-7',
      text: serverText,
      rev: textFingerprint(serverText),
      req: first.req,
    });
    await waitFrame();
    expect(editorProbe.applied.at(-1)).toBe(serverText);
  });
});

describe('ShareEditorPage block-level sync', () => {
  const waitSend = async () => {
    await new Promise((resolve) => setTimeout(resolve, 380));
    await flush();
  };
  const waitFrame = async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    await flush();
  };

  async function openBlockShare(text: string, extra: Record<string, unknown> = {}) {
    mountPage({ ...baseShare, text, ...extra });
    await flush();
    const socket = FakeSocket.instances[0];
    socket.serverOpen();
    await flush();
    socket.serverSend({
      type: 'snapshot',
      doc_id: 'note-7',
      text,
      rev: textFingerprint(text),
      blockSync: true,
      permission: 'write',
    });
    await flush();
    return socket;
  }

  it('sends block ops and keeps local typing when a remote block op arrives', async () => {
    const text = '第一段\n\n第二段\n\n第三段';
    const socket = await openBlockShare(text);
    const h = (value: string) => textFingerprint(value);

    editorProbe.localChange!('第一段本地\n\n第二段\n\n第三段');
    await waitSend();
    const first = socket.frames().filter((frame) => frame.type === 'update')[0];
    expect(first).toMatchObject({
      type: 'update',
      ops: [{ op: 'update', base_hash: h('第一段'), content: '第一段本地', hint: 0 }],
    });
    expect(first.text).toBeUndefined();
    expect(first.patch).toBeUndefined();
    expect(typeof first.req).toBe('number');

    // Typed again (debounce pending) while a remote block op arrives.
    editorProbe.localChange!('第一段本地\n\n第二段本地\n\n第三段');
    const remoteMerged = '第一段本地\n\n第二段\n\n第三段远端';
    socket.serverSend({
      type: 'update',
      doc_id: 'note-7',
      ops: [{ op: 'update', base_hash: h('第三段'), content: '第三段远端', hint: 2 }],
      rev: h(remoteMerged),
    });
    await waitFrame();
    expect(editorProbe.applied.at(-1)).toBe('第一段本地\n\n第二段本地\n\n第三段远端');

    socket.serverSend({
      type: 'ack',
      doc_id: 'note-7',
      req: first.req,
      rev: h(remoteMerged),
      results: [{ status: 'ok', index: 0, hash: h('第一段本地') }],
      blocks: [h('第一段本地'), h('第二段'), h('第三段远端')],
    });
    await waitFrame();
    await waitFrame();
    const updates = socket.frames().filter((frame) => frame.type === 'update');
    const last = updates.at(-1);
    expect(last).toMatchObject({
      ops: [{ op: 'update', base_hash: h('第二段'), content: '第二段本地', hint: 1 }],
    });
  });

  it('merges a same-block conflict line-by-line and resends the merged block', async () => {
    const text = '行一\n行二\n行三';
    const socket = await openBlockShare(text);
    const h = (value: string) => textFingerprint(value);
    editorProbe.localChange!('行一本地\n行二\n行三');
    await waitSend();
    const first = socket.frames().filter((frame) => frame.type === 'update')[0];
    const remote = '行一\n行二\n行三远端';
    socket.serverSend({
      type: 'ack',
      doc_id: 'note-7',
      req: first.req,
      rev: h(remote),
      results: [{ status: 'conflict', index: 0, hash: h(remote), content: remote }],
      blocks: [h(remote)],
    });
    await waitFrame();
    await waitFrame();
    const merged = '行一本地\n行二\n行三远端';
    expect(editorProbe.applied.at(-1)).toBe(merged);
    const followup = socket.frames().filter((frame) => frame.type === 'update').at(-1);
    expect(followup).toMatchObject({
      ops: [{ op: 'update', base_hash: h(remote), content: merged, hint: 0 }],
    });
  });

  it('keeps local content and warns on an unresolvable same-line conflict', async () => {
    const text = '同一行';
    const socket = await openBlockShare(text);
    const h = (value: string) => textFingerprint(value);
    editorProbe.localChange!('本地改');
    await waitSend();
    const first = socket.frames().filter((frame) => frame.type === 'update')[0];
    socket.serverSend({
      type: 'ack',
      doc_id: 'note-7',
      req: first.req,
      rev: h('远端改'),
      results: [{ status: 'conflict', index: 0, hash: h('远端改'), content: '远端改' }],
      blocks: [h('远端改')],
    });
    await waitFrame();
    await waitFrame();
    // Never rolls the editor back to the remote text.
    expect(editorProbe.applied).not.toContain('远端改');
    expect(document.body.textContent).toContain('同一段落发生并发修改');
    // The local content is re-sent on top of the server's current hash.
    const followup = socket.frames().filter((frame) => frame.type === 'update').at(-1);
    expect(followup).toMatchObject({
      ops: [{ op: 'update', base_hash: h('远端改'), content: '本地改', hint: 0 }],
    });
  });

  it('merges table cell edits on different cells of the same table', async () => {
    const table = '| A | B |\n| --- | --- |\n| 1 | 2 |';
    const socket = await openBlockShare(table);
    const h = (value: string) => textFingerprint(value);
    editorProbe.localChange!('| A | B2 |\n| --- | --- |\n| 1 | 2 |');
    await waitSend();
    socket.serverSend({
      type: 'update',
      doc_id: 'note-7',
      ops: [{
        op: 'update_cell',
        base_hash: h(table),
        row: 1,
        col: 0,
        base_cell_hash: h('1'),
        content: '1x',
        hint: 0,
      }],
      rev: h('| A2 | B |\n| --- | --- |\n| 1 | 2 |'),
    });
    await waitFrame();
    expect(editorProbe.applied.at(-1)).toContain('| A | B2 |');
    expect(editorProbe.applied.at(-1)).toContain('| 1x | 2 |');
  });
});
