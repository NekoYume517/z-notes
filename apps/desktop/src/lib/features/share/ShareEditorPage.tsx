import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ToastHost, showToast } from '../../components/ToastHost';
import type { CollabRoomConfig, CollabRoomTransport, CollabRoomTransportHooks } from '../collab/collabSession';
import {
  applyPresenceFrame,
  decideIncomingText,
  describePermissionChange,
  describeShareFailure,
  describeShareHttpFailure,
  shareClientId,
  shareConnectionLabel,
  shareGuestName,
  shareModeLabel,
  sameSharePeerRoster,
  sharePresenceLabel,
  titleFromSharedMarkdown,
  type PresenceFrameWire,
  type ShareFailureCopy,
  type SharePeer,
  type SharePermission,
} from './shareCollab';
import type { ShareEditorApi } from './ShareEditorSurface';
import { createShareAssetResolver } from '../sync/attachmentUrl';
import './ShareEditorPage.css';

const ShareEditorSurface = lazy(() => import('./ShareEditorSurface'));

/** JSON view returned by `GET /api/web/share?token=…`. */
interface SharedNote {
  doc_id: string;
  title: string;
  text: string;
  permission: SharePermission;
  can_write: boolean;
}

export interface ShareEditorPageProps {
  /** Share token from the link (`?token=…`). */
  token: string;
  /** HTTP origin serving the share endpoints; empty = same origin. */
  origin?: string;
  /** WebSocket origin; defaults to `origin` with http(s) swapped for ws(s). */
  socketOrigin?: string;
  /** Injectable fetch for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Injectable WebSocket constructor for tests. */
  websocketImpl?: typeof WebSocket;
}

const SEND_DEBOUNCE_MS = 60;
const PRESENCE_TYPES = new Set(['presence', 'presence-snapshot', 'presence-leave']);

function wsOriginFor(httpOrigin: string): string {
  const explicit = httpOrigin || (typeof location !== 'undefined' ? location.origin : '');
  return explicit.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
}

/** One registered presence bridge (a PresenceSession currently attached). */
interface PresenceBridge {
  hooks: CollabRoomTransportHooks;
  open: boolean;
  closed: boolean;
}

function isPresenceType(type: unknown): boolean {
  return typeof type === 'string' && PRESENCE_TYPES.has(type);
}

/**
 * Strip `note_uid` from a presence frame before it reaches the presence room.
 *
 * The server resolves the room for a share socket from the shared document
 * (`note-<id>` → account snapshot uid) and echoes that uid back; the share page
 * does not know the snapshot uid, so the room's own `note_uid` check is turned
 * into a no-op (a missing field is accepted for every room member).
 */
function normalizePresenceFrame(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || !isPresenceType(parsed.type)) return null;
    delete parsed.note_uid;
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

function parsePresencePayload(raw: string): PresenceFrameWire | null {
  try {
    const parsed = JSON.parse(raw) as PresenceFrameWire;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The share-link editor page, shared by the browser and (future) desktop
 * `/share` entry.
 *
 * A writable link opens straight into the rich editor and collaborates in real
 * time: every local change is sent over the share JSON WebSocket and remote
 * updates are folded into the live editor. A read-only link shows the same
 * editor locked (no toolbar, no typing) so the reader sees the true formatting.
 * Online cursors and selections ride the same socket as JSON presence frames
 * (`presence` / `presence-snapshot` / `presence-leave`): the editor's presence
 * room is bridged onto it, so one connection carries both document text and
 * who is editing where. There is no edit/save button: the document is simply
 * the page.
 */
export default function ShareEditorPage({
  token,
  origin = '',
  socketOrigin,
  fetchImpl,
  websocketImpl,
}: ShareEditorPageProps) {
  const [docId, setDocId] = useState('');
  const [title, setTitle] = useState('');
  // Resolve Markdown `assets/<name>` references (pasted images/files) through
  // the share attachment route, carrying the share token in the query string.
  const shareAssetBase = origin || (typeof location !== 'undefined' ? location.origin : '');
  const shareResolveAssetUrl = useMemo(
    () => createShareAssetResolver(shareAssetBase, token),
    [shareAssetBase, token],
  );
  const [canWrite, setCanWrite] = useState(false);
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState<ShareFailureCopy | null>(null);
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'reconnecting'>('connecting');
  const [peers, setPeers] = useState<SharePeer[]>([]);

  const editorRef = useRef<ShareEditorApi>(null);
  /** Newest text on this page (local edits or applied remote frames). */
  const latestText = useRef('');
  /** The text of our latest update frame not yet acknowledged by the server. */
  const unackedSent = useRef<string | null>(null);
  /** True when the local document has edits not yet on the wire. */
  const localDirty = useRef(false);
  /** True while a local edit is waiting for the send debounce. */
  const typing = useRef(false);
  const sendTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** A presence frame held back so a pending text update goes out first. */
  const deferredPresence = useRef<(() => void) | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const stopped = useRef(false);
  const canWriteRef = useRef(false);
  /** The presence room currently attached to the shared socket. */
  const bridgeRef = useRef<PresenceBridge | null>(null);
  const guestNameRef = useRef('');
  const clientIdRef = useRef(0);
  /** The client id the server assigned to this connection (from the snapshot). */
  const serverSelfIdRef = useRef<number | null>(null);
  if (!guestNameRef.current) guestNameRef.current = shareGuestName();
  if (!clientIdRef.current) clientIdRef.current = shareClientId();

  canWriteRef.current = canWrite;
  const selfClientId = clientIdRef.current;

  /** Deliver "socket open" to the attached presence room exactly once. */
  function openBridge(bridge: PresenceBridge | null): void {
    if (!bridge || bridge.open || bridge.closed) return;
    bridge.open = true;
    bridge.hooks.onOpen();
  }

  /**
   * Presence transport for the editor's presence room: forwards frames over
   * the page's single share `/api/web/sync` socket instead of opening a second
   * connection. `onOpen` fires when that socket (is already) open; `onClose`
   * follows the share socket's close so the room's own reconnect re-attaches.
   */
  const presenceTransportFactory = useMemo(
    () =>
      (
        _url: string,
        _token: string,
        hooks: CollabRoomTransportHooks,
      ): CollabRoomTransport => {
        const previous = bridgeRef.current;
        if (previous && !previous.closed) {
          previous.closed = true;
        }
        const bridge: PresenceBridge = { hooks, open: false, closed: false };
        bridgeRef.current = bridge;
        const current = socketRef.current;
        if (current && current.readyState === 1) {
          if (typeof queueMicrotask === 'function') queueMicrotask(() => openBridge(bridge));
          else setTimeout(() => openBridge(bridge), 0);
        }
        return {
          send(data: unknown): void {
            if (bridge.closed) return;
            const frame = typeof data === 'string' ? data : JSON.stringify(data);
            let isPresence = false;
            try {
              isPresence = JSON.parse(frame)?.type === 'presence';
            } catch {
              isPresence = false;
            }
            const transmit = (): void => {
              if (bridge.closed) return;
              const ws = socketRef.current;
              if (!ws || ws.readyState !== 1) return;
              try {
                ws.send(frame);
              } catch {
                // A dying socket surfaces through the close callback.
              }
            };
            // A text update is about to go out on this same socket: hold the
            // cursor frame until after it so peers apply the text first and
            // then map the cursor onto the new document.
            const textPending =
              canWriteRef.current && localDirty.current && sendTimer.current !== null;
            if (isPresence && textPending) {
              deferredPresence.current = transmit;
              return;
            }
            if (!isPresence) deferredPresence.current = null;
            transmit();
          },
          close(): void {
            if (bridge.closed) return;
            bridge.closed = true;
            if (bridgeRef.current === bridge) bridgeRef.current = null;
            // Tell the room we left; the server also expires silent peers.
            const ws = socketRef.current;
            if (ws && ws.readyState === 1) {
              try {
                ws.send(JSON.stringify({ type: 'presence-leave' }));
              } catch {
                // Already closing.
              }
            }
          },
        };
      },
    [],
  );

  useEffect(() => {
    stopped.current = false;
    if (!token) {
      setFailure({
        title: '分享链接不完整',
        message: '地址里缺少分享凭证。',
        hint: '请从分享者发来的完整链接重新打开。',
        stop: true,
      });
      return;
    }
    const controller = new AbortController();
    const base = origin;
    const doFetch = fetchImpl ?? fetch;
    const SocketImpl = websocketImpl ?? (typeof WebSocket !== 'undefined' ? WebSocket : undefined);
    let currentSocket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let loadedDoc = '';

    let pendingRemoteApply: string | null = null;
    let remoteApplyFrame: number | null = null;
    /** Coalesce rapid remote text frames into one Markdown parse + fold. */
    const scheduleRemoteApply = (markdown: string): void => {
      pendingRemoteApply = markdown;
      if (remoteApplyFrame !== null) return;
      const apply = () => {
        remoteApplyFrame = null;
        const next = pendingRemoteApply;
        pendingRemoteApply = null;
        if (next !== null) editorRef.current?.applyRemoteMarkdown(next);
      };
      if (typeof requestAnimationFrame === 'function') {
        remoteApplyFrame = requestAnimationFrame(apply);
      } else {
        apply();
      }
    };
    const clearSendTimer = () => {
      if (sendTimer.current !== null) {
        clearTimeout(sendTimer.current);
        sendTimer.current = null;
      }
      if (remoteApplyFrame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(remoteApplyFrame);
      }
      remoteApplyFrame = null;
      pendingRemoteApply = null;
      deferredPresence.current = null;
    };

    /** Flush a presence frame that was held back during a text update. */
    function flushDeferredPresence(): void {
      const pending = deferredPresence.current;
      deferredPresence.current = null;
      pending?.();
    }

    /** Send the newest local text now (no-op when nothing unconfirmed). */
    function sendLatest(): void {
      clearSendTimer();
      typing.current = false;
      if (!canWriteRef.current) {
        localDirty.current = false;
        return;
      }
      const text = latestText.current;
      if (!localDirty.current && unackedSent.current === text) return;
      if (!currentSocket || currentSocket.readyState !== 1) return;
      try {
        currentSocket.send(JSON.stringify({ type: 'update', text }));
        unackedSent.current = text;
        localDirty.current = false;
      } catch {
        // The close handler reconnects; the dirty flag keeps the text pending.
      }
      flushDeferredPresence();
    }

    function detachPresence(): void {
      const bridge = bridgeRef.current;
      bridgeRef.current = null;
      if (!bridge) return;
      bridge.closed = true;
      bridge.hooks.onClose('socket closed');
    }

    function stopAll(): void {
      stopped.current = true;
      controller.abort();
      clearSendTimer();
      if (retry !== null) clearTimeout(retry);
      retry = null;
      const current = currentSocket;
      currentSocket = null;
      socketRef.current = null;
      detachPresence();
      serverSelfIdRef.current = null;
      setPeers([]);
      if (current) {
        try {
          current.close();
        } catch {
          // Already closed.
        }
      }
    }

    function scheduleReconnect(doc: string): void {
      if (stopped.current) return;
      if (retry !== null) clearTimeout(retry);
      const delay = [1000, 3000][Math.min(attempt, 1)];
      attempt += 1;
      retry = setTimeout(() => {
        retry = null;
        if (stopped.current || currentSocket) return;
        connectSocket(doc);
      }, delay);
    }

    function applyTextFrame(type: string, update: Record<string, unknown>): void {
      if (type === 'error') {
        const code = typeof update.code === 'string' ? update.code : undefined;
        const message = typeof update.message === 'string' ? update.message : undefined;
        const copy = describeShareFailure(code, message);
        if (copy.readOnly) {
          canWriteRef.current = false;
          localDirty.current = false;
          clearSendTimer();
          setCanWrite(false);
          showToast(copy.message, 'warning');
          return;
        }
        if (copy.stop) {
          setFailure(copy);
          setReady(false);
          stopAll();
        } else {
          showToast(copy.message, 'error');
        }
        return;
      }
      if (type === 'permission') {
        const permission = typeof update.permission === 'string' ? update.permission : 'read';
        const change = describePermissionChange(permission);
        canWriteRef.current = change.canWrite;
        setCanWrite(change.canWrite);
        if (!change.canWrite) {
          localDirty.current = false;
          clearSendTimer();
        } else if (localDirty.current) {
          sendLatest();
        }
        showToast(change.notice, change.canWrite ? 'success' : 'info');
        return;
      }
      if ((type === 'snapshot' || type === 'update' || type === 'ack') && typeof update.text === 'string') {
        const incoming = update.text;
        const decision = decideIncomingText({
          kind: type,
          incoming,
          current: latestText.current,
          lastLocalSent: unackedSent.current,
          typing: typing.current,
        });
        if (type === 'ack') {
          if (unackedSent.current === incoming) {
            // Our send is durable; anything typed meanwhile is still pending.
            unackedSent.current = null;
            if (localDirty.current && canWriteRef.current) sendLatest();
          }
          return;
        }
        if (decision === 'ignore') {
          if (type === 'snapshot' && canWriteRef.current && (localDirty.current || unackedSent.current !== null)) {
            // Reconnected with unconfirmed local edits: resend them over the
            // fresh connection instead of taking the server copy.
            localDirty.current = true;
            sendLatest();
          }
          return;
        }
        unackedSent.current = null;
        localDirty.current = false;
        latestText.current = incoming;
        setTitle(titleFromSharedMarkdown(incoming));
        scheduleRemoteApply(incoming);
      }
    }

    function connectSocket(doc: string): void {
      if (stopped.current || !SocketImpl) return;
      const wsBase = socketOrigin ?? wsOriginFor(base);
      const url = `${wsBase}/api/web/sync?doc=${encodeURIComponent(doc)}&token=${encodeURIComponent(token)}`;
      let ws: WebSocket;
      try {
        ws = new SocketImpl(url);
      } catch {
        scheduleReconnect(doc);
        return;
      }
      currentSocket = ws;
      socketRef.current = ws;
      setConnection((prev) => (prev === 'connected' ? 'reconnecting' : 'connecting'));
      ws.onopen = () => {
        if (currentSocket !== ws) return;
        attempt = 0;
        setConnection('connected');
        // A change typed while disconnected (or left unacknowledged) goes out
        // as soon as we are back.
        if (canWriteRef.current && localDirty.current) sendLatest();
        // Let the presence room announce itself (a new connection is a new
        // room membership).
        const bridge = bridgeRef.current;
        if (bridge) {
          bridge.open = false;
          openBridge(bridge);
        }
      };
      ws.onmessage = (event: MessageEvent) => {
        if (currentSocket !== ws) return;
        const raw = String(event.data);
        let update: Record<string, unknown>;
        try {
          update = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = typeof update.type === 'string' ? update.type : '';
        if (isPresenceType(type)) {
          // Presence frames feed the editor's presence room (remote cursors)
          // and the share top bar's peer list.
          const normalized = normalizePresenceFrame(raw);
          const bridge = bridgeRef.current;
          if (normalized && bridge && !bridge.closed) {
            bridge.open = true;
            bridge.hooks.onMessage(normalized);
          }
          const frame = parsePresencePayload(raw);
          if (frame) {
            if (frame.type === 'presence-snapshot' && typeof frame.client_id === 'number') {
              // The server assigns the id per connection and names it in the
              // snapshot, so "self" is the server id from then on.
              serverSelfIdRef.current = frame.client_id;
            }
            const selfId = serverSelfIdRef.current ?? selfClientId;
            setPeers((prev) => {
              const next = applyPresenceFrame(prev, frame, selfId, Date.now());
              // Cursor-only presence frames keep the same roster: reuse the
              // previous array so the page and editor do not re-render.
              return sameSharePeerRoster(prev, next) ? prev : next;
            });
          }
          return;
        }
        applyTextFrame(type, update);
      };
      ws.onclose = () => {
        if (currentSocket !== ws) return;
        currentSocket = null;
        socketRef.current = null;
        if (stopped.current) return;
        setConnection('reconnecting');
        detachPresence();
        serverSelfIdRef.current = null;
        // Peers of the dead connection are no longer verifiable; the room's
        // snapshot on reconnect repopulates the list.
        setPeers([]);
        scheduleReconnect(doc);
      };
      ws.onerror = () => {
        // onclose schedules the reconnect.
      };
    }

    async function load(): Promise<void> {
      try {
        const response = await doFetch(`${base}/api/web/share?token=${encodeURIComponent(token)}`, {
          signal: controller.signal,
        });
        const body = await response.json().catch(() => null);
        if (stopped.current) return;
        if (!response.ok) {
          setFailure(describeShareHttpFailure(response.status, body));
          stopAll();
          return;
        }
        const current = body as SharedNote;
        loadedDoc = current.doc_id;
        latestText.current = current.text;
        unackedSent.current = null;
        localDirty.current = false;
        typing.current = false;
        canWriteRef.current = Boolean(current.can_write);
        setTitle(current.title || titleFromSharedMarkdown(current.text));
        setCanWrite(Boolean(current.can_write));
        setDocId(current.doc_id);
        setReady(true);
        connectSocket(current.doc_id);
      } catch {
        if (stopped.current) return;
        if (loadedDoc === '') {
          setFailure(describeShareFailure(undefined, '无法连接服务器，请检查网络后再试。'));
        } else {
          if (retry !== null) clearTimeout(retry);
          retry = setTimeout(() => {
            retry = null;
            if (!stopped.current) void load();
          }, 3000);
        }
      }
    }

    void load();
    return stopAll;
  }, [token, origin, socketOrigin, fetchImpl, websocketImpl, selfClientId]);

  function onLocalChange(markdown: string): void {
    if (!canWriteRef.current) return;
    latestText.current = markdown;
    localDirty.current = true;
    typing.current = true;
    setTitle(titleFromSharedMarkdown(markdown));
    if (sendTimer.current !== null) clearTimeout(sendTimer.current);
    sendTimer.current = setTimeout(() => {
      sendTimer.current = null;
      typing.current = false;
      const ws = socketRef.current;
      if (!ws || ws.readyState !== 1) return;
      const text = latestText.current;
      if (!localDirty.current && unackedSent.current === text) return;
      try {
        ws.send(JSON.stringify({ type: 'update', text }));
        unackedSent.current = text;
        localDirty.current = false;
      } catch {
        // The reconnect path resends the latest text on open.
      }
      // The cursor frame held during this debounce window follows the text.
      const pending = deferredPresence.current;
      deferredPresence.current = null;
      pending?.();
    }, SEND_DEBOUNCE_MS);
  }

  /** The editor's presence room: one share socket carries text and cursors. */
  const presenceRoom = useMemo<CollabRoomConfig | null>(() => {
    if (!ready || !docId) return null;
    return {
      docId,
      // The server resolves the room from the shared document; the frame's
      // note_uid is stripped in the transport so any resolved uid matches.
      noteUid: docId,
      serverUrl: socketOrigin ?? wsOriginFor(origin),
      token,
      role: canWrite ? 'write' : 'read',
      displayName: guestNameRef.current,
      clientId: selfClientId,
      presenceOnly: true,
      transportFactory: presenceTransportFactory,
    };
  }, [ready, docId, canWrite, token, socketOrigin, origin, selfClientId, presenceTransportFactory]);

  async function copyLink(): Promise<void> {
    try {
      await navigator.clipboard.writeText(location.href);
      showToast('分享链接已复制', 'success');
    } catch {
      showToast('未能复制链接，请从地址栏手动复制', 'error');
    }
  }

  /**
   * The editor's room is the authority for the online list once it reports:
   * the room itself prunes peers whose heartbeat expired and knows its own
   * (server-assigned) client id. The page-level frame parsing above still
   * shows names before the editor chunk has loaded.
   */
  function onPresencePeople(people: Array<{ id: number; name: string; color: string }>): void {
    setPeers((prev) => {
      const next = people.map((person) => {
        const known = prev.find((peer) => peer.clientId === person.id);
        return (
          known ?? {
            clientId: person.id,
            noteUid: docId,
            displayName: person.name,
            color: person.color,
            cursor: null,
            section: '',
            atMs: Date.now(),
          }
        );
      });
      return sameSharePeerRoster(prev, next) ? prev : next;
    });
  }

  const heading = title || '分享的笔记';
  const onlineLabel = peers.length > 0 ? sharePresenceLabel(peers) : shareModeLabel(canWrite);

  return (
    <main className="share-editor-page" data-mode={canWrite ? 'write' : 'read'}>
      <header className="share-editor-topbar">
        <div className="share-editor-brand">
          <span className="share-editor-mark" aria-hidden="true">Z</span>
          <span className="share-editor-name">Z-Notes</span>
        </div>
        <div className="share-editor-topbar-title" title={heading}>{heading}</div>
        <div className="share-editor-topbar-actions">
          {ready && (
            <>
              <span
                className="share-editor-status"
                data-connection={connection}
                data-online={peers.length}
                role="status"
                aria-live="polite"
                title={peers.map((peer) => peer.displayName).join('、') || undefined}
              >
                <span className="share-editor-dot" aria-hidden="true" />
                <span className="share-editor-connection">{shareConnectionLabel(connection)}</span>
                <span className="share-editor-sep" aria-hidden="true">·</span>
                <span className="share-editor-online">{onlineLabel}</span>
              </span>
              <button type="button" className="share-editor-copy" onClick={() => void copyLink()}>
                复制链接
              </button>
            </>
          )}
        </div>
      </header>

      {failure ? (
        <section className="share-editor-failure" role="alert">
          <span className="share-editor-failure-badge" aria-hidden="true">!</span>
          <h1>{failure.title}</h1>
          <p>{failure.message}</p>
          <p className="share-editor-hint">{failure.hint}</p>
        </section>
      ) : !ready ? (
        <div className="share-editor-loading" role="status">
          <span className="share-editor-spinner" aria-hidden="true" />
          <span>正在打开分享…</span>
        </div>
      ) : (
        <div className="share-editor-scroll editor-scroll">
          <div className="share-editor-column">
            <h1 className="share-editor-title">{heading}</h1>
            <div className="share-editor-body editor-body">
              <Suspense fallback={
                <div className="share-editor-loading" role="status">
                  <span className="share-editor-spinner" aria-hidden="true" />
                  <span>正在打开编辑器…</span>
                </div>
              }>
                <ShareEditorSurface
                  ref={editorRef}
                  initialMarkdown={latestText.current}
                  onLocalChange={onLocalChange}
                  presenceRoom={presenceRoom}
                  onpresence={onPresencePeople}
                  resolveAssetUrl={shareResolveAssetUrl}
                  onready={() => {
                    // Fold in any remote frame that arrived while the lazy
                    // editor chunk was still loading (same text is a no-op).
                    editorRef.current?.applyRemoteMarkdown(latestText.current);
                  }}
                />
              </Suspense>
            </div>
          </div>
        </div>
      )}
      <ToastHost />
    </main>
  );
}
