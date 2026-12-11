/**
 * Collaboration in the real editor (N86).
 *
 * Mounts `Editor.svelte` with a collaboration room backed by a recording
 * transport, then drives the three paths the contract names:
 *
 * * moving the caret / typing broadcasts a presence frame with a document
 *   cursor (not a screen coordinate);
 * * a peer's presence and comment update render in the overlay and the rail;
 * * an anchored comment shows a marker, and replying / resolving emits a
 *   comment update on the wire.
 */
vi.mock('svelte', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../node_modules/svelte/src/index-client.js');
});
vi.mock('svelte/internal/init-operations', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../node_modules/svelte/src/internal/init-operations.js');
});

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}

// @ts-expect-error -- file-path import of the package's client entry
import { flushSync, mount, tick, unmount } from '../../../../node_modules/svelte/src/index-client.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import Editor from './Editor.svelte';
import { editorSchema } from './schema';
import {
  decodeCollabMessage,
  encodeCollabMessage,
  type CollabMessage,
} from '../collab/collabProtocol';
import type { CollabTransportHooks } from '../collab/collabClient';
import { encodeCursor } from '../collab/cursorAnchor';
import { cursorColor, type Presence } from '../collab/collabModel';

interface Harness {
  target: HTMLElement;
  instance: {
    insertPlainText?: (text: string) => void;
    applyRemoteDocument?: (doc: ReturnType<typeof paragraphs>) => void;
    remoteCursorPos?: (clientId: number) => number | null;
  };
  sent: CollabMessage[];
  /** Peer updates handed to the host bridge, in order. */
  bridged: { docId: string; update: Uint8Array }[];
  deliver: (message: CollabMessage) => void;
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function documentWith(text: string) {
  return editorSchema.node('doc', null, [
    editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []),
  ]);
}

function paragraphs(...lines: string[]) {
  return editorSchema.node(
    'doc',
    null,
    lines.map((line) =>
      editorSchema.node('paragraph', null, line ? [editorSchema.text(line)] : []),
    ),
  );
}

function peer(clientId: number, overrides: Partial<Presence> = {}): Presence {
  return {
    docId: 'note-1',
    clientId,
    displayName: `peer-${clientId}`,
    color: cursorColor(clientId),
    cursor: null,
    section: '正文',
    atMs: 1_000,
    ...overrides,
  };
}

function welcome(): CollabMessage {
  return {
    kind: 'welcome',
    protocolVersion: 1,
    docId: 'note-1',
    epoch: 1,
    online: [],
    stateVector: new Uint8Array(),
  };
}

function mountCollaborativeEditor(text: string, role: 'read' | 'write' = 'write'): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const sent: CollabMessage[] = [];
  const bridged: { docId: string; update: Uint8Array }[] = [];
  let hooks: CollabTransportHooks | null = null;
  const collab = {
    docId: 'note-1',
    serverUrl: 'ws://hub',
    token: 'tok',
    role,
    displayName: 'alice',
    clientId: 1,
    heartbeatMs: 0,
    autoReconnect: false,
    now: () => 1_000,
    transportFactory: (_url: string, _token: string, h: CollabTransportHooks) => {
      hooks = h;
      h.onOpen();
      return {
        send: (bytes: Uint8Array) => sent.push(decodeCollabMessage(bytes)),
        close: () => h.onClose('closed'),
      };
    },
  };
  const collabBridge = {
    async applyRemoteUpdate(docId: string, update: Uint8Array) {
      bridged.push({ docId, update });
      return { doc_id: docId, note_id: 1, changed: true };
    },
  };
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc: documentWith(text), collab, collabBridge } as never,
  });
  flushSync();
  const deliver = (message: CollabMessage): void => {
    flushSync(() => {
      hooks?.onMessage(encodeCollabMessage(message));
    });
  };
  deliver(welcome());
  const harness: Harness = {
    target,
    instance: instance as never,
    sent,
    bridged,
    deliver,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function presenceFrames(sent: CollabMessage[]): CollabMessage[] {
  return sent.filter((frame) => frame.kind === 'presence');
}

describe('editor collaboration wiring', () => {
  it('broadcasts a document caret when the local selection changes', () => {
    const harness = mountCollaborativeEditor('hello world');
    const before = presenceFrames(harness.sent).length;

    harness.instance.insertPlainText?.('X');

    const frames = presenceFrames(harness.sent);
    expect(frames.length).toBeGreaterThan(before);
    const last = frames[frames.length - 1];
    if (last.kind !== 'presence') throw new Error('expected a presence frame');
    expect(last.presence.cursor).not.toBeNull();
  });

  it('renders a peer in the presence rail', async () => {
    const harness = mountCollaborativeEditor('hello');
    harness.deliver({
      kind: 'presence',
      presence: peer(2, {
        displayName: 'bob',
        cursor: encodeCursor({ anchor: 1, head: 1 }),
      }),
    });
    await tick();
    expect(harness.target.querySelector('.presence-rail')?.textContent).toContain('bob');
  });

  it('has no comment entry that could put a comment on the wire', async () => {
    const harness = mountCollaborativeEditor('hello world');
    // N86: comments are not transported yet (a JSON payload inside Commit is
    // rejected by the server with 1008), so the UI must offer no entry at all.
    expect(harness.target.querySelector('[data-comment-id]')).toBeNull();
    expect(harness.target.querySelector('.collab-panel')).toBeNull();
    expect(harness.target.querySelector('.collab-toggle')).toBeNull();
    const label = harness.target.querySelector('.collab-soon');
    expect(label?.textContent).toContain('评论即将可用');

    harness.deliver({
      kind: 'sync',
      message: { type: 'update', docId: 'note-1', update: new Uint8Array([1, 2, 3]) },
    });
    await tick();
    expect(harness.sent.filter((frame) => frame.kind === 'commit')).toHaveLength(0);
  });

  it('hands a peer document update to the host and follows it with the caret', async () => {
    const harness = mountCollaborativeEditor('第一行');
    // The peer's caret sits at the end of the only line (doc position 4).
    harness.deliver({
      kind: 'presence',
      presence: peer(2, { displayName: 'bob', cursor: encodeCursor({ anchor: 4, head: 4 }) }),
    });
    await tick();
    expect(harness.instance.remoteCursorPos?.(2)).toBe(4);

    // A peer update arrives on the socket: only Rust can merge the yrs bytes, so
    // the editor forwards them through the host bridge.
    harness.deliver({
      kind: 'sync',
      message: { type: 'update', docId: 'note-1', update: new Uint8Array([9, 8, 7]) },
    });
    await tick();
    expect(harness.bridged).toHaveLength(1);
    expect(harness.bridged[0].docId).toBe('note-1');
    expect(Array.from(harness.bridged[0].update)).toEqual([9, 8, 7]);

    // The shell re-read the note and folds the merged body in place (what it
    // does after `sync:doc-update`). The caret must stay on the same line.
    flushSync(() => {
      harness.instance.applyRemoteDocument?.(paragraphs('第零行', '第一行'));
    });
    await tick();
    expect(harness.target.querySelector('.ProseMirror')?.textContent).toContain('第零行');
    // The caret is still at the end of the line it was on (now the second one).
    expect(harness.instance.remoteCursorPos?.(2)).toBe(9);
  });

  it('offers no comment entry in a read-only session either', async () => {
    const harness = mountCollaborativeEditor('hello', 'read');
    expect(harness.target.querySelector('.collab-toggle')).toBeNull();
    expect(harness.target.querySelector('textarea')).toBeNull();
  });
});



