import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ToastHost, showToast } from '../../components/ToastHost';
import type { CollabRoomConfig, CollabRoomTransport, CollabRoomTransportHooks } from '../collab/collabSession';
import {
  applyPresenceFrame,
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
import {
  applyTextPatch,
  diffTextPatch,
  parseTextPatch,
  textFingerprint,
} from '../sync/textPatch';
import {
  applyRemoteOps,
  blockTexts,
  cellHash,
  diffBlocks,
  findBlockIndex,
  mergeBlockText,
  parseBlockDoc,
  parseTableBlock,
  renderBlockDoc,
  tableCell,
  updateTableCell,
  type BlockOp,
  type BlockOpResult,
} from '../sync/blockSync';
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

const SEND_DEBOUNCE_MS = 300;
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
  /** Last text confirmed as the server document (patch base). */
  const baseText = useRef('');
  /** Fingerprint naming `baseText` on the wire (`null` until known). */
  const baseRev = useRef<string | null>(null);
  /** The text of our latest update frame not yet acknowledged by the server. */
  const unackedSent = useRef<string | null>(null);
  /** Request id of the in-flight update frame (echoed on ack/conflict). */
  const unackedReq = useRef(0);
  /** Base text/revision the in-flight frame was computed against. */
  const unackedBaseText = useRef('');
  const unackedBaseRev = useRef<string | null>(null);
  /** Monotonic request id generator for update frames. */
  const nextReq = useRef(1);
  /** True when the local document has edits not yet on the wire. */
  const localDirty = useRef(false);
  /** True while a local edit is waiting for the send debounce. */
  const typing = useRef(false);
  const sendTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Sender owned by the current socket effect (used by the debounce timer). */
  const sendLatestRef = useRef<(() => void) | null>(null);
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
    /** True once the current socket delivered its `snapshot` (fresh base rev). */
    let gotSnapshot = false;
    /** True when the server's snapshot carried a `rev` (patch-capable). */
    let serverSupportsPatch = false;
    /** True while a lightweight snapshot resync is outstanding. */
    let resyncPending = false;
    /** True when the server snapshot advertised `blockSync: true`. */
    let serverSupportsBlockSync = false;
    /** Server-confirmed block texts (the baseline our diffs are computed from). */
    let baseBlocks: string[] = [];
    /** Ops of the in-flight frame when it was a block-ops frame. */
    let unackedOps: BlockOp[] | null = null;
    /** True while a `blocks-resync` request is outstanding. */
    let blocksResyncPending = false;

    /** Canonical reconstruction of the server text from baseline blocks. */
    function baselineTextFrom(blocks: string[]): string {
      if (blocks.length === 0) return '';
      const trailing = latestText.current.endsWith('\n') ? '\n' : '';
      return blocks.join('\n\n') + trailing;
    }

    function requestBlocksResync(): void {
      if (blocksResyncPending) return;
      blocksResyncPending = true;
      const ws = currentSocket;
      if (!ws || ws.readyState !== 1) return;
      try {
        ws.send(JSON.stringify({ type: 'blocks-resync' }));
      } catch {
        blocksResyncPending = false;
      }
    }

    function localTableIndex(
      blocks: string[],
      baseHash: string,
      hint: number | undefined,
      row: number,
      col: number,
      baseCellHash: string,
    ): number | null {
      const exact = findBlockIndex(blocks, baseHash, hint);
      if (exact !== null && parseTableBlock(blocks[exact])) return exact;
      if (hint !== undefined && hint >= 0 && hint < blocks.length) {
        const table = parseTableBlock(blocks[hint]);
        const cell = table ? tableCell(table, row, col) : null;
        if (cell !== null && cellHash(cell) === baseCellHash) return hint;
      }
      for (let i = 0; i < blocks.length; i += 1) {
        const table = parseTableBlock(blocks[i]);
        const cell = table ? tableCell(table, row, col) : null;
        if (cell !== null && cellHash(cell) === baseCellHash) return i;
      }
      if (hint !== undefined && hint >= 0 && hint < blocks.length) {
        const table = parseTableBlock(blocks[hint]);
        if (table && tableCell(table, row, col) !== null) return hint;
      }
      return null;
    }

    function parseOps(value: unknown): BlockOp[] | null {
      if (!Array.isArray(value)) return null;
      for (const raw of value) {
        if (!raw || typeof raw !== 'object' || typeof (raw as { op?: unknown }).op !== 'string') {
          return null;
        }
      }
      return value as BlockOp[];
    }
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

    /** Ask the server to resend the full document (after a base mismatch). */
    function requestSnapshot(): void {
      if (resyncPending) return;
      resyncPending = true;
      const ws = currentSocket;
      if (!ws || ws.readyState !== 1) return;
      try {
        ws.send(JSON.stringify({ type: 'resync' }));
      } catch {
        resyncPending = false;
      }
    }

    /**
     * Send the newest local text now (no-op when nothing unconfirmed).
     *
     * Only one update frame is on the wire at a time; text typed meanwhile
     * waits in `latestText`/`localDirty` and goes out as a compact patch
     * against the acknowledged base after the ack/conflict.
     */
    function sendLatest(): void {
      clearSendTimer();
      typing.current = false;
      if (!canWriteRef.current) {
        localDirty.current = false;
        return;
      }
      if (unackedSent.current !== null) return; // wait for ack/conflict
      if (!gotSnapshot) return; // wait for this socket's snapshot (fresh base)
      const text = latestText.current;
      if (baseRev.current !== null && text === baseText.current) {
        localDirty.current = false;
        flushDeferredPresence();
        return;
      }
      if (!localDirty.current && unackedSent.current === text) return;
      if (!currentSocket || currentSocket.readyState !== 1) return;
      const req = nextReq.current++;
      let frame: Record<string, unknown>;
      let opsToSend: BlockOp[] | null = null;
      if (serverSupportsBlockSync) {
        const ops = diffBlocks(baseBlocks, blockTexts(parseBlockDoc(text)));
        if (ops.length > 0) {
          opsToSend = ops;
          frame = { type: 'update', ops, req };
        } else if (text === baseText.current) {
          localDirty.current = false;
          flushDeferredPresence();
          return;
        } else {
          // Gaps-only difference: full-text fallback pinned to the known
          // server revision (the server rejects a stale base instead of
          // overwriting newer content).
          frame =
            baseRev.current !== null
              ? { type: 'update', text, base_rev: baseRev.current, req }
              : { type: 'update', text, req };
        }
      } else {
        frame =
          serverSupportsPatch && baseRev.current !== null
            ? (() => {
                const patch = diffTextPatch(baseText.current, text);
                return patch
                  ? { type: 'update', patch, base_rev: baseRev.current, req }
                  : { type: 'update', text, req };
              })()
            : { type: 'update', text, req };
      }
      try {
        currentSocket.send(JSON.stringify(frame));
        unackedSent.current = text;
        unackedReq.current = req;
        unackedOps = opsToSend;
        unackedBaseText.current = baseText.current;
        unackedBaseRev.current = baseRev.current;
        localDirty.current = false;
      } catch {
        // The close handler reconnects; the dirty flag keeps the text pending.
      }
      flushDeferredPresence();
    }
    sendLatestRef.current = sendLatest;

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
      sendLatestRef.current = null;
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

    function applyAckOpToBaseline(baseline: string[], op: BlockOp, result: BlockOpResult): boolean {
      if (result.status !== 'ok') return false;
      if (op.op === 'update') {
        const idx = findBlockIndex(baseline, op.base_hash, op.hint);
        if (idx !== null) {
          baseline[idx] = op.content;
          return true;
        }
        if (result.index >= 0 && result.index < baseline.length) {
          baseline[result.index] = op.content;
          return true;
        }
        return false;
      }
      if (op.op === 'update_cell') {
        const idx = localTableIndex(baseline, op.base_hash, op.hint, op.row, op.col, op.base_cell_hash);
        const target = idx ?? (result.index >= 0 && result.index < baseline.length ? result.index : null);
        if (target === null) return false;
        const updated = updateTableCell(baseline[target], op.row, op.col, op.content);
        if (updated === null) return false;
        baseline[target] = updated;
        return true;
      }
      if (op.op === 'insert') {
        if (result.index >= 0 && result.index <= baseline.length) {
          baseline.splice(result.index, 0, op.content);
          return true;
        }
        baseline.push(op.content);
        return true;
      }
      if (op.op === 'delete') {
        const idx = findBlockIndex(baseline, op.base_hash, op.hint);
        if (idx !== null) {
          baseline.splice(idx, 1);
          return true;
        }
        if (result.index >= 0 && result.index < baseline.length) {
          baseline.splice(result.index, 1);
          return true;
        }
        return false;
      }
      const idx = findBlockIndex(baseline, op.base_hash, op.hint);
      if (idx === null) return false;
      const [block] = baseline.splice(idx, 1);
      const pos = result.index >= 0 && result.index <= baseline.length ? result.index : baseline.length;
      baseline.splice(pos, 0, block);
      return true;
    }

    function applyTextFrame(type: string, update: Record<string, unknown>): void {
      if (type === 'error') {
        const code = typeof update.code === 'string' ? update.code : undefined;
        const message = typeof update.message === 'string' ? update.message : undefined;
        const copy = describeShareFailure(code, message);
        if (copy.readOnly) {
          canWriteRef.current = false;
          localDirty.current = false;
          unackedSent.current = null;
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
      const req = typeof update.req === 'number' ? update.req : undefined;
      if (type === 'ack') {
        if (unackedSent.current === null) return;
        if (req !== undefined && req !== unackedReq.current) return;
        if (unackedOps !== null) {
          // Block-ops acknowledgement: apply per-op results, merge same-block
          // conflicts into the live document (never overwrite the whole doc).
          const ops = unackedOps;
          unackedOps = null;
          const results = Array.isArray(update.results) ? (update.results as BlockOpResult[]) : [];
          const baseline = [...baseBlocks];
          const localDoc = parseBlockDoc(latestText.current);
          let localChanged = false;
          let conflicts = 0;
          let needResync = false;
          for (let i = 0; i < ops.length; i += 1) {
            const op = ops[i];
            const result = results[i];
            if (!result) continue;
            if (result.status === 'missing') {
              needResync = true;
              continue;
            }
            if (result.status === 'ok') {
              if (!applyAckOpToBaseline(baseline, op, result)) needResync = true;
              continue;
            }
            conflicts += 1;
            if (op.op === 'update') {
              const baseContent = baseline.find((b) => textFingerprint(b) === op.base_hash) ?? null;
              let bi = findBlockIndex(baseline, op.base_hash, op.hint);
              if (bi === null && result.index >= 0 && result.index < baseline.length) bi = result.index;
              if (bi !== null) baseline[bi] = result.content;
              else needResync = true;
              const localTexts = blockTexts(localDoc);
              let li = findBlockIndex(localTexts, op.base_hash, op.hint);
              if (li === null) {
                if (op.hint !== undefined && op.hint >= 0 && op.hint < localDoc.nodes.length) li = op.hint;
                else if (result.index >= 0 && result.index < localDoc.nodes.length) li = result.index;
              }
              if (li !== null && baseContent !== null) {
                const localBlock = localDoc.nodes[li].text;
                if (localBlock !== result.content) {
                  if (localBlock === baseContent) {
                    localDoc.nodes[li].text = result.content;
                    localChanged = true;
                  } else {
                    const merged = mergeBlockText(baseContent, localBlock, result.content);
                    if (merged.text !== localBlock) {
                      localDoc.nodes[li].text = merged.text;
                      localChanged = true;
                    }
                  }
                }
              } else if (li === null) needResync = true;
            } else if (op.op === 'update_cell') {
              const baseBlock = baseline.find((b) => textFingerprint(b) === op.base_hash) ?? null;
              const baseTable = baseBlock ? parseTableBlock(baseBlock) : null;
              const baseCell = baseTable ? tableCell(baseTable, op.row, op.col) : null;
              let bi = localTableIndex(baseline, op.base_hash, op.hint, op.row, op.col, op.base_cell_hash);
              if (bi === null && result.index >= 0 && result.index < baseline.length) bi = result.index;
              if (bi !== null && typeof result.content === 'string') baseline[bi] = result.content;
              else needResync = true;
              const localTexts = blockTexts(localDoc);
              let li = localTableIndex(localTexts, op.base_hash, op.hint, op.row, op.col, op.base_cell_hash);
              if (li === null && result.index >= 0 && result.index < localDoc.nodes.length) li = result.index;
              if (li !== null) {
                const block = localDoc.nodes[li].text;
                const table = parseTableBlock(block);
                const localCell = table ? tableCell(table, op.row, op.col) : null;
                const remoteCell = typeof result.cell_content === 'string' ? result.cell_content : '';
                if (table && localCell !== null && localCell.trim() !== remoteCell.trim()) {
                  if (baseCell === null || cellHash(localCell) === cellHash(baseCell)) {
                    const updated = updateTableCell(block, op.row, op.col, remoteCell);
                    if (updated !== null) {
                      localDoc.nodes[li].text = updated;
                      localChanged = true;
                    }
                  } else {
                    const merged = mergeBlockText(baseCell, localCell, remoteCell);
                    const updated = updateTableCell(block, op.row, op.col, merged.text);
                    if (updated !== null) {
                      localDoc.nodes[li].text = updated;
                      localChanged = true;
                    }
                  }
                }
              } else needResync = true;
            } else if (op.op === 'delete') {
              const bi = findBlockIndex(baseline, op.base_hash, op.hint);
              if (bi !== null) baseline[bi] = result.content;
              else if (result.index >= 0 && result.index <= baseline.length) baseline.splice(result.index, 0, result.content);
              else needResync = true;
            } else if (op.op === 'move') {
              const bi = findBlockIndex(baseline, op.base_hash, op.hint);
              if (bi !== null) {
                const [block] = baseline.splice(bi, 1);
                const pos = result.index >= 0 && result.index <= baseline.length ? result.index : baseline.length;
                baseline.splice(pos, 0, block);
              } else needResync = true;
            }
          }
          baseBlocks = baseline;
          if (typeof update.rev === 'string') baseRev.current = update.rev;
          baseText.current = baselineTextFrom(baseline);
          unackedSent.current = null;
          if (conflicts > 0) {
            showToast('同一段落发生并发修改，已合并并保留本地内容', 'warning');
          }
          if (localChanged) {
            const mergedText = renderBlockDoc(localDoc);
            latestText.current = mergedText;
            setTitle(titleFromSharedMarkdown(mergedText));
          }
          const ackBlocks = Array.isArray(update.blocks)
            ? (update.blocks as unknown[]).filter((h): h is string => typeof h === 'string')
            : null;
          const baselineHashes = baseline.map((b) => textFingerprint(b));
          if (
            needResync ||
            (ackBlocks !== null &&
              (ackBlocks.length !== baselineHashes.length ||
                ackBlocks.some((h, i) => h !== baselineHashes[i])))
          ) {
            requestBlocksResync();
          }
          const nowLocal = latestText.current;
          if (canWriteRef.current && diffBlocks(baseline, blockTexts(parseBlockDoc(nowLocal))).length > 0) {
            localDirty.current = true;
            sendLatest();
          } else {
            localDirty.current = false;
            flushDeferredPresence();
          }
          if (localChanged) scheduleRemoteApply(latestText.current);
          return;
        }
        baseText.current = unackedSent.current;
        if (typeof update.rev === 'string') baseRev.current = update.rev;
        unackedSent.current = null;
        // Anything typed while this frame was in flight goes out next as a
        // compact patch against the acknowledged body.
        if (localDirty.current && canWriteRef.current) sendLatest();
        else flushDeferredPresence();
        return;
      }
      if (type === 'conflict') {
        // The server rejected our frame because its base was stale; it sends
        // the authoritative body (or a compact patch from our base) back so
        // we rebase and resend.
        if (unackedSent.current === null) return;
        if (req !== undefined && req !== unackedReq.current) return;
        let serverText: string | null =
          typeof update.text === 'string' ? update.text : null;
        if (serverText === null && update.patch !== undefined) {
          const patch = parseTextPatch(update.patch);
          const frameBase = typeof update.base_rev === 'string' ? update.base_rev : '';
          if (
            patch &&
            unackedBaseRev.current !== null &&
            frameBase === unackedBaseRev.current
          ) {
            serverText = applyTextPatch(unackedBaseText.current, patch);
          }
        }
        if (serverText === null) {
          // Cannot decode the conflict body: resync, keeping the local text
          // to resend against the fresh snapshot.
          unackedSent.current = null;
          localDirty.current = true;
          requestSnapshot();
          return;
        }
        const serverRev =
          typeof update.rev === 'string' ? update.rev : textFingerprint(serverText);
        unackedSent.current = null;
        baseText.current = serverText;
        baseRev.current = serverRev;
        if (typing.current) return; // local typing rebases on debounce
        if (latestText.current === serverText) return;
        localDirty.current = false;
        latestText.current = serverText;
        setTitle(titleFromSharedMarkdown(serverText));
        scheduleRemoteApply(serverText);
        return;
      }
      if (type === 'update' && update.ops !== undefined) {
        const ops = parseOps(update.ops);
        if (!ops) {
          requestBlocksResync();
          return;
        }
        const localDoc = parseBlockDoc(latestText.current);
        const baseline = [...baseBlocks];
        const outcome = applyRemoteOps(localDoc, baseline, ops);
        baseBlocks = baseline;
        if (typeof update.rev === 'string') baseRev.current = update.rev;
        baseText.current = baselineTextFrom(baseline);
        if (outcome.needResync) requestBlocksResync();
        if (outcome.conflicts > 0) {
          showToast('同一段落发生并发修改，已合并并保留本地内容', 'warning');
        }
        if (outcome.localChanged) {
          const mergedText = renderBlockDoc(localDoc);
          latestText.current = mergedText;
          setTitle(titleFromSharedMarkdown(mergedText));
        }
        // Never drop remote block updates while typing: local typing stays in
        // `latestText` and is sent as follow-up ops after the next ack/debounce.
        if (
          !unackedSent.current &&
          canWriteRef.current &&
          diffBlocks(baseBlocks, blockTexts(parseBlockDoc(latestText.current))).length > 0
        ) {
          localDirty.current = true;
          sendLatest();
        }
        if (outcome.localChanged) scheduleRemoteApply(latestText.current);
        return;
      }
      if (type === 'blocks-state') {
        blocksResyncPending = false;
        const blocks = Array.isArray(update.blocks)
          ? (update.blocks as Array<{ content?: unknown }>)
              .map((entry) => (entry && typeof entry.content === 'string' ? entry.content : null))
              .filter((entry): entry is string => entry !== null)
          : [];
        const localDoc = parseBlockDoc(latestText.current);
        let localChanged = false;
        let conflicts = 0;
        if (baseBlocks.length > 0 || blocks.length === 0) {
          const working = [...baseBlocks];
          const outcome = applyRemoteOps(localDoc, working, diffBlocks(working, blocks));
          if (outcome.conflicts > 0) conflicts = outcome.conflicts;
          if (outcome.localChanged) localChanged = true;
        }
        baseBlocks = blocks;
        if (typeof update.rev === 'string') baseRev.current = update.rev;
        baseText.current = baselineTextFrom(blocks);
        if (conflicts > 0) {
          showToast('同一段落发生并发修改，已合并并保留本地内容', 'warning');
        }
        if (localChanged) {
          const mergedText = renderBlockDoc(localDoc);
          latestText.current = mergedText;
          setTitle(titleFromSharedMarkdown(mergedText));
        }
        if (
          !unackedSent.current &&
          canWriteRef.current &&
          diffBlocks(baseBlocks, blockTexts(parseBlockDoc(latestText.current))).length > 0
        ) {
          localDirty.current = true;
          sendLatest();
        }
        if (localChanged) scheduleRemoteApply(latestText.current);
        return;
      }
      if (type === 'snapshot' || type === 'update') {
        let incoming: string | null = null;
        if (typeof update.text === 'string') {
          incoming = update.text;
        } else if (type === 'update' && update.patch !== undefined) {
          const patch = parseTextPatch(update.patch);
          const frameBase = typeof update.base_rev === 'string' ? update.base_rev : '';
          if (
            patch &&
            baseRev.current !== null &&
            frameBase === baseRev.current
          ) {
            incoming = applyTextPatch(baseText.current, patch);
          }
        }
        if (incoming === null) {
          // Missing/stale base: never guess at a patch; ask for the full doc.
          if (type === 'update') requestSnapshot();
          return;
        }
        const rev = typeof update.rev === 'string' ? update.rev : textFingerprint(incoming);
        if (type === 'snapshot') {
          gotSnapshot = true;
          resyncPending = false;
          blocksResyncPending = false;
          serverSupportsPatch = typeof update.rev === 'string';
          serverSupportsBlockSync = update.blockSync === true;
          baseText.current = incoming;
          baseRev.current = rev;
          baseBlocks = blockTexts(parseBlockDoc(incoming));
          unackedOps = null;
          const hasLocal =
            localDirty.current || unackedSent.current !== null || typing.current;
          if (canWriteRef.current && hasLocal) {
            // Reconnected (or resynced) with local edits: keep them and
            // resend against the fresh snapshot instead of taking its copy.
            unackedSent.current = null;
            localDirty.current = true;
            sendLatest();
          } else if (latestText.current !== incoming) {
            unackedSent.current = null;
            localDirty.current = false;
            latestText.current = incoming;
            setTitle(titleFromSharedMarkdown(incoming));
            scheduleRemoteApply(incoming);
          }
          return;
        }
        // `update` (compact patch or legacy full text).
        baseText.current = incoming;
        baseRev.current = rev;
        if (serverSupportsBlockSync) baseBlocks = blockTexts(parseBlockDoc(incoming));
        if (unackedSent.current !== null && incoming === unackedSent.current) {
          // Our own update landed (echo before/after ack).
          unackedSent.current = null;
          if (localDirty.current && canWriteRef.current) sendLatest();
          return;
        }
        if (typing.current) return; // local typing wins and rebases on debounce
        if (incoming === latestText.current) return;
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
        gotSnapshot = false;
        resyncPending = false;
        blocksResyncPending = false;
        serverSupportsPatch = false;
        serverSupportsBlockSync = false;
        // Announce compact-patch and block-sync support; an older server
        // ignores the unknown fields and keeps sending patch/full frames.
        try {
          ws.send(JSON.stringify({ type: 'hello', patch: true, blockSync: true }));
        } catch {
          // The close handler reconnects.
        }
        // Local edits typed while disconnected go out once the server's
        // snapshot arrives and names the fresh base revision.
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
        baseText.current = current.text;
        baseRev.current = null;
        unackedSent.current = null;
        unackedReq.current = 0;
        nextReq.current = 1;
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
    return () => {
      // Leaving the page: push text still waiting on the debounce while the
      // socket is still open, then tear the session down.
      flushPendingShareSend();
      stopAll();
    };
  }, [token, origin, socketOrigin, fetchImpl, websocketImpl, selfClientId]);

  /** Send text still waiting on the debounce (page hidden / unload / unmount). */
  function flushPendingShareSend(): void {
    if (!canWriteRef.current) return;
    const pending = sendTimer.current !== null || typing.current;
    if (sendTimer.current !== null) {
      clearTimeout(sendTimer.current);
      sendTimer.current = null;
    }
    if (!pending) return;
    typing.current = false;
    // Send through the effect's sender (one in-flight frame per socket); if
    // the socket is down, `localDirty` keeps the text for the reconnect.
    sendLatestRef.current?.();
  }

  useEffect(() => {
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        flushPendingShareSend();
      }
    };
    const onPageHide = () => flushPendingShareSend();
    const onBeforeUnload = () => flushPendingShareSend();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
    // Refs only: the flush reads the live timer/sender refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
      // Send through the effect's sender (one in-flight frame per socket).
      sendLatestRef.current?.();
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
