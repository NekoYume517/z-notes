import { createElement, forwardRef, useEffect, useImperativeHandle } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollabRoomConfig } from '../collab/collabSession';
import { createPresenceSession } from '../collab/presenceClient';
import ShareEditorPage from './ShareEditorPage';

/** Probe standing in for the lazy editor chunk (keeps the test light). */
const editorProbe = vi.hoisted(() => ({
  rooms: [] as Array<CollabRoomConfig | null>,
  applied: [] as string[],
  resolvers: [] as Array<((href: string | null | undefined) => string | null) | undefined>,
  renders: 0,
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
    await new Promise((resolve) => setTimeout(resolve, 70));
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
    await new Promise((resolve) => setTimeout(resolve, 70));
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
