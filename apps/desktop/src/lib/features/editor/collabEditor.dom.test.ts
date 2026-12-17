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
import { flushSync, mount, tick, unmount } from './testEditor';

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

import { afterEach, describe, expect, it } from 'vitest';

import Editor from './Editor';
import { editorSchema } from './schema';
import {
  decodeCollabMessage,
  encodeCollabMessage,
  type CollabMessage,
  type CommentRecord,
} from '../collab/collabProtocol';
import type { CollabTransportHooks } from '../collab/collabClient';
import { encodeCursor, encodePosition } from '../collab/cursorAnchor';
import { cursorColor, type Presence } from '../collab/collabModel';

interface Harness {
  target: HTMLElement;
  instance: {
    onlinePeople?: () => string;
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

function commentRecord(overrides: Partial<CommentRecord> = {}): CommentRecord {
  return {
    id: 'c1-1',
    parentId: null,
    anchor: encodePosition(1),
    section: '第一行',
    author: 'bob',
    body: '这里需要补充',
    resolved: false,
    deleted: false,
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    ...overrides,
  };
}

/** Click the first element whose trimmed text equals `text`. */
function clickByText(target: HTMLElement, text: string): void {
  const match = [...target.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === text,
  );
  if (!match) throw new Error(`no button labelled ${text}`);
  flushSync(() => {
    match.click();
  });
}

/** Type into a bound textarea the way a user would (input event). */
function typeInto(target: HTMLElement, text: string): void {
  const area = target.querySelector('textarea');
  if (!area) throw new Error('no textarea');
  flushSync(() => {
    area.value = text;
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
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
  it('labels every SVG tool and groups formatting, lists, insertion, and comments', () => {
    const h = mountCollaborativeEditor('hello');
    const toolbar = h.target.querySelector('[aria-label="格式工具栏"]')!;
    const groups = [...toolbar.querySelectorAll('[role="group"]')];
    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual(['文本样式', '列表', '对齐', '插入', '评论']);
    for (const button of toolbar.querySelectorAll('button')) {
      expect(button.getAttribute('aria-label')).toBeTruthy();
      expect(button.getAttribute('title')).toBeTruthy();
      expect(button.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    }
    // Comment tools are ordinary toolbar items: they live before the "更多"
    // button so they collapse into the same overflow menu when space runs out.
    const roles = [...toolbar.querySelectorAll<HTMLElement>('button[data-role]')].map(
      (button) => button.dataset.role!,
    );
    const overflow = roles.indexOf('overflow');
    expect(overflow).toBeGreaterThan(0);
    expect(roles.indexOf('comment-add')).toBeLessThan(overflow);
    expect(roles.indexOf('comment')).toBeLessThan(overflow);
    expect(roles.indexOf('comment')).toBe(roles.indexOf('comment-add') + 1);
  });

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

  it('exposes solo and peer presence for the editor meta row', async () => {
    const harness = mountCollaborativeEditor('hello');
    // With a room open but no peers, the meta-row chip says "仅你在线".
    expect(harness.instance.onlinePeople?.()).toBe('仅你在线');
    harness.deliver({
      kind: 'presence',
      presence: peer(2, {
        displayName: 'bob',
        cursor: encodeCursor({ anchor: 1, head: 1 }),
      }),
    });
    await tick();
    expect(harness.instance.onlinePeople?.()).toContain('bob');
  });

  it('renders a server comment as a body marker and a panel thread, and posts reply/resolve', async () => {
    const harness = mountCollaborativeEditor('hello world');
    harness.deliver({
      kind: 'commentSnapshot',
      docId: 'note-1',
      comments: [commentRecord()],
    });
    await tick();

    // A marker sits in the body at the anchored position.
    expect(harness.target.querySelector('[data-comment-id="c1-1"]')).not.toBeNull();
    // The toggle carries the thread count and opens the panel.
    expect(harness.target.querySelector('.collab-toggle')?.textContent).toContain('1');
    const commentButton = harness.target.querySelector<HTMLButtonElement>('button[aria-label="评论"]');
    expect(commentButton?.querySelector('svg')).not.toBeNull();
    expect(commentButton?.textContent?.trim()).toBe('1');
    flushSync(() => commentButton?.click());
    await tick();
    const toggledComment = harness.target.querySelector<HTMLButtonElement>('button[aria-label="评论"]');
    expect(toggledComment?.getAttribute('aria-pressed')).toBe('true');
    expect(toggledComment?.classList.contains('pressed')).toBe(true);
    const panel = harness.target.querySelector('.collab-panel');
    expect(panel?.textContent).toContain('这里需要补充');
    // The anchor context (the paragraph the thread was placed in) is quoted.
    expect(panel?.textContent).toContain('第一行');

    // N89: bob wrote this thread, the session is alice. It offers a reply but
    // never resolve or delete — only the author may change its state.
    const labels = [...harness.target.querySelectorAll('button')].map((button) =>
      button.textContent?.trim(),
    );
    expect(labels).toContain('回复');
    expect(labels).not.toContain('标记解决');
    expect(labels).not.toContain('删除');

    // Reply: composer -> textarea -> send, and the reply goes out as a Comment
    // frame (never a document Commit).
    clickByText(harness.target, '回复');
    await tick();
    typeInto(harness.target, '收到');
    clickByText(harness.target, '发送');
    await tick();
    const comments = harness.sent.filter((frame) => frame.kind === 'comment');
    expect(comments).toHaveLength(1);
    if (comments[0].kind !== 'comment') throw new Error('expected a comment frame');
    expect(comments[0].op).toBe('reply');
    expect(comments[0].record.parentId).toBe('c1-1');
    expect(comments[0].record.body).toBe('收到');
    expect(harness.sent.filter((frame) => frame.kind === 'commit')).toHaveLength(0);

    // A thread authored by this session does offer resolve and delete, and both
    // travel the same comment channel.
    harness.deliver({
      kind: 'comment',
      docId: 'note-1',
      opId: 1,
      op: 'create',
      record: commentRecord({ id: 'c2-1', body: '第二条', author: 'alice' }),
    });
    await tick();
    clickByText(harness.target, '标记解决');
    await tick();
    const resolveFrame = harness.sent.filter((frame) => frame.kind === 'comment').at(-1);
    if (resolveFrame?.kind !== 'comment') throw new Error('expected a resolve frame');
    expect(resolveFrame.op).toBe('resolve');
    expect(resolveFrame.record.id).toBe('c2-1');
    expect(resolveFrame.record.resolved).toBe(true);

    clickByText(harness.target, '删除');
    await tick();
    const deleteFrame = harness.sent.filter((frame) => frame.kind === 'comment').at(-1);
    if (deleteFrame?.kind !== 'comment') throw new Error('expected a delete frame');
    expect(deleteFrame.op).toBe('delete');
    expect(deleteFrame.record.id).toBe('c2-1');
  });

  it('gives a read-only session no posting entry and no composer', async () => {
    const harness = mountCollaborativeEditor('hello', 'read');
    harness.deliver({
      kind: 'commentSnapshot',
      docId: 'note-1',
      comments: [commentRecord()],
    });
    await tick();
    // Reading the thread is allowed; writing is not offered at all.
    const commentButton = harness.target.querySelector<HTMLButtonElement>('button[aria-label="评论"]');
    expect(commentButton?.querySelector('svg')).not.toBeNull();
    expect(commentButton?.textContent?.trim()).toBe('1');
    flushSync(() => commentButton?.click());
    await tick();
    expect(harness.target.querySelector('.collab-panel')?.textContent).toContain('这里需要补充');
    expect(harness.target.querySelector('[data-role="comment-add"]')).toBeNull();
    // N90: a read-only thread renders no reply entry at all — not even a
    // disabled one — so there is nothing to click into a composer.
    expect(harness.target.querySelector('textarea')).toBeNull();
    // Neither action exists for a read-only session (and the thread is not
    // even its own), so there is no resolve/delete/reply entry to disable.
    const labels = [...harness.target.querySelectorAll('button')].map((button) =>
      button.textContent?.trim(),
    );
    expect(labels).not.toContain('回复');
    expect(labels).not.toContain('标记解决');
    expect(labels).not.toContain('重新打开');
    expect(labels).not.toContain('删除');
    expect(harness.sent.filter((frame) => frame.kind === 'comment')).toHaveLength(0);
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

});



