/**
 * Live note updates for the browser (N70).
 *
 * One JSON WebSocket per opened note. The server pushes the current Markdown
 * whenever the underlying CRDT document changes — including edits produced by
 * the desktop client through the native `/sync` socket — so two surfaces never
 * drift apart. The desktop shell already listens for the Tauri event
 * `sync:doc-update`; this module emits exactly that event when the text
 * changes.
 */

import { websocketOrigin, type Session } from './auth';

export interface SocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', handler: (event: any) => void): void;
}

export type SocketFactory = (url: string) => SocketLike;

export interface NoteSocketOptions {
  session: Session;
  noteId: number;
  factory?: SocketFactory;
  /** Called for every snapshot/update/ack with the note's current text. */
  onText(text: string, kind: 'snapshot' | 'update' | 'ack'): void;
  /** Called when a remote change arrived (used to emit `sync:doc-update`). */
  onRemoteChange?(): void;
  /** Called when the socket gives up (token revoked, server gone). */
  onClosed?(): void;
  /** Refreshes the session when the access token expired; default reconnects. */
  sessionProvider?: () => Session | null;
}

export interface NoteSocket {
  send(text: string): void;
  close(): void;
}

const RETRY_DELAYS = [500, 1_500, 4_000, 10_000];

function socketUrl(session: Session, noteId: number): string {
  const base = websocketOrigin(session.serverUrl);
  return `${base}/api/web/sync?doc=note-${noteId}&token=${encodeURIComponent(session.access)}`;
}

/** Open a live socket for one note with bounded reconnects. */
export function openNoteSocket(options: NoteSocketOptions): NoteSocket {
  const factory: SocketFactory =
    options.factory ??
    ((url) => new WebSocket(url) as unknown as SocketLike);
  let closed = false;
  let socket: SocketLike | null = null;
  let attempt = 0;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let lastText: string | null = null;

  const connect = (): void => {
    if (closed) return;
    const session = options.sessionProvider?.() ?? options.session;
    if (!session) {
      options.onClosed?.();
      return;
    }
    const current = factory(socketUrl(session, options.noteId));
    socket = current;
    current.addEventListener('open', () => {
      attempt = 0;
    });
    current.addEventListener('message', (event: MessageEvent) => {
      let payload: any;
      try {
        payload = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      const type = payload?.type;
      if (type === 'snapshot' || type === 'update' || type === 'ack') {
        const text = typeof payload.text === 'string' ? payload.text : '';
        if (type === 'update' && lastText !== null && text !== lastText) {
          lastText = text;
          options.onText(text, 'update');
          options.onRemoteChange?.();
          return;
        }
        lastText = text;
        options.onText(text, type);
      }
    });
    current.addEventListener('close', () => {
      if (closed) return;
      if (attempt < RETRY_DELAYS.length) {
        const delay = RETRY_DELAYS[attempt++];
        retry = setTimeout(connect, delay);
      } else {
        options.onClosed?.();
      }
    });
    current.addEventListener('error', () => {
      // The close handler schedules the retry; nothing to add here.
    });
  };

  connect();

  return {
    send(text: string): void {
      // A local save is not a remote change: remember it so the server's echo
      // of our own update does not reload the editor the user is typing in.
      lastText = text;
      socket?.send(JSON.stringify({ type: 'update', text }));
    },
    close(): void {
      closed = true;
      if (retry) clearTimeout(retry);
      socket?.close();
    },
  };
}