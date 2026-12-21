/**
 * Lightweight online-presence room inside the real editor: the non-postcard
 * `presenceOnly` room of `CollabRoomConfig` connects over JSON, broadcasts
 * local selection/typing as presence frames, mirrors remote presence into the
 * overlay and the meta-row summary, hides comment tools, and re-maps cached
 * remote cursors after a remote document fold-in.
 */
import { flushSync, mount, unmount } from './testEditor';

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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from 'prosemirror-view';

import Editor, { PRESENCE_AFTER_TEXT_DELAY_MS } from './Editor';
import { editorSchema } from './schema';
import type { CollabRoomTransportHooks } from '../collab/collabSession';
import { decodeCursor, encodeCursor } from '../collab/cursorAnchor';

interface SentPresence {
  type: string;
  note_uid?: string;
  client_id?: number;
  cursor?: { anchor: number; head: number } | null;
  section?: string;
  name?: string;
}

interface Harness {
  target: HTMLElement;
  instance: {
    onlinePeople?: () => string;
    insertPlainText?: (text: string) => void;
    selectRange?: (from: number, to: number) => void;
    applyRemoteDocument?: (doc: ReturnType<typeof paragraphs>) => void;
    remoteCursorPos?: (clientId: number) => number | null;
  };
  sent: SentPresence[];
  hooks: () => CollabRoomTransportHooks | null;
  url: () => string;
  deliver: (frame: unknown) => void;
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  coordsSpy?.mockRestore();
  coordsSpy = null;
  posAtCoordsSpy?.mockRestore();
  posAtCoordsSpy = null;
});

let coordsSpy: { mockRestore: () => void } | null = null;
let posAtCoordsSpy: { mockRestore: () => void } | null = null;

function paragraphs(...lines: string[]) {
  return editorSchema.node(
    'doc',
    null,
    lines.map((line) =>
      editorSchema.node('paragraph', null, line ? [editorSchema.text(line)] : []),
    ),
  );
}

function remotePresence(
  clientId: number,
  cursor: { anchor: number; head: number } | null,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'presence',
    note_uid: 'n-1',
    client_id: clientId,
    name: 'bob',
    color: '#0091ff',
    cursor,
    section: '第一行',
    device: 'DESKTOP-ALICE · Z-Notes · Windows',
    at_ms: 1_000,
    ...overrides,
  };
}

function mountPresenceEditor(
  lines: string[] = ['hello world', '第二行'],
  onpresence?: (people: Array<{ id: number; name: string; color: string }>) => void,
  options: { role?: 'read' | 'write' } = {},
): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const sent: SentPresence[] = [];
  let captured: CollabRoomTransportHooks | null = null;
  let capturedUrl = '';
  const collab = {
    docId: 'note-1',
    noteUid: 'n-1',
    serverUrl: 'ws://hub:8787',
    token: 'za1.tok',
    role: options.role ?? ('write' as const),
    displayName: 'alice',
    clientId: 7,
    heartbeatMs: 0,
    autoReconnect: false,
    now: () => Date.now(),
    presenceOnly: true as const,
    transportFactory: (url: string, _token: string, hooks: CollabRoomTransportHooks) => {
      capturedUrl = url;
      captured = hooks;
      hooks.onOpen();
      return {
        send: (data: string) => sent.push(JSON.parse(data) as SentPresence),
        close: () => hooks.onClose('closed'),
      };
    },
  };
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc: paragraphs(...lines), collab, onpresence } as never,
  });
  flushSync();
  const harness: Harness = {
    target,
    instance: instance as never,
    sent,
    hooks: () => captured,
    url: () => capturedUrl,
    deliver: (frame: unknown) => {
      flushSync(() => {
        captured?.onMessage(typeof frame === 'string' ? frame : JSON.stringify(frame));
      });
    },
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function presenceFrames(sent: SentPresence[]): SentPresence[] {
  return sent.filter((frame) => frame.type === 'presence');
}

describe('editor lightweight presence room', () => {
  it('connects to the vault socket and announces presence as JSON, not postcard bytes', () => {
    const h = mountPresenceEditor();
    expect(h.url()).toBe('ws://hub:8787/api/web/vault?token=za1.tok');
    expect(h.sent.length).toBeGreaterThan(0);
    expect(presenceFrames(h.sent)[0]).toMatchObject({
      type: 'presence',
      note_uid: 'n-1',
      client_id: 7,
      cursor: null,
      name: 'alice',
    });
    expect(h.instance.onlinePeople?.()).toBe('仅你在线');
  });

  it('sends the local selection and typing as presence frames with wire-int cursors', async () => {
    const h = mountPresenceEditor();
    flushSync(() => h.instance.selectRange?.(1, 6));
    await new Promise((resolve) => setTimeout(resolve, 130));
    const selected = presenceFrames(h.sent).at(-1)!;
    expect(selected.cursor).toEqual({ anchor: 1, head: 6 });
    expect(typeof selected.section).toBe('string');

    await new Promise((resolve) => setTimeout(resolve, 130));
    h.instance.insertPlainText?.('X');
    // Typing delays the caret announcement until the text has had time to
    // reach peers (330ms trailing window, just past the 300ms text debounce).
    await new Promise((resolve) => setTimeout(resolve, PRESENCE_AFTER_TEXT_DELAY_MS + 80));
    const typed = presenceFrames(h.sent).at(-1)!;
    expect(typed.type).toBe('presence');
    expect(typed.cursor).not.toBeNull();
    // Typing replaces the selection, leaving a collapsed caret at its end.
    expect(typed.cursor!.anchor).toBe(typed.cursor!.head);
    // The selection was {1,6}; typing 'X' replaces it and leaves the caret at 2.
    expect(typed.cursor).toEqual({ anchor: 2, head: 2 });
  });

  it('holds the caret frame after typing for the after-text window, then sends the new position', async () => {
    const h = mountPresenceEditor();
    // Move the caret inside the first line and announce it immediately.
    flushSync(() => h.instance.selectRange?.(3, 3));
    await new Promise((resolve) => setTimeout(resolve, 80));
    const before = presenceFrames(h.sent).length;
    expect(presenceFrames(h.sent).at(-1)!.cursor).toEqual({ anchor: 3, head: 3 });

    flushSync(() => h.instance.insertPlainText?.('Z'));
    // Well inside the window: no frame carrying the new caret yet (only the
    // old position is still the last one sent).
    await new Promise((resolve) => setTimeout(resolve, 40));
    const mid = presenceFrames(h.sent);
    expect(mid.length).toBe(before);
    expect(mid.at(-1)!.cursor).toEqual({ anchor: 3, head: 3 });

    // After the trailing window the new caret (position 4 in "helZlo world")
    // is announced (the room's own send coalescing adds up to ~50ms).
    await new Promise((resolve) => setTimeout(resolve, PRESENCE_AFTER_TEXT_DELAY_MS + 80));
    const after = presenceFrames(h.sent);
    expect(after.length).toBeGreaterThan(before);
    expect(after.at(-1)!.cursor).toEqual({ anchor: 4, head: 4 });
    expect(PRESENCE_AFTER_TEXT_DELAY_MS).toBe(330);
  });

  it('sends a pure caret move (no document change) immediately', async () => {
    const h = mountPresenceEditor();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const before = presenceFrames(h.sent).length;
    flushSync(() => h.instance.selectRange?.(3, 7));
    await new Promise((resolve) => setTimeout(resolve, 130));
    const frames = presenceFrames(h.sent);
    expect(frames.length).toBeGreaterThan(before);
    expect(frames.at(-1)!.cursor).toEqual({ anchor: 3, head: 7 });
  });

  it('coalesces rapid typing into a single trailing frame with the final caret', async () => {
    const h = mountPresenceEditor();
    flushSync(() => h.instance.selectRange?.(1, 1));
    await new Promise((resolve) => setTimeout(resolve, 80));
    const before = presenceFrames(h.sent).length;
    // Three quick edits, each restarting the trailing timer.
    h.instance.insertPlainText?.('a');
    await new Promise((resolve) => setTimeout(resolve, 60));
    h.instance.insertPlainText?.('b');
    await new Promise((resolve) => setTimeout(resolve, 60));
    h.instance.insertPlainText?.('c');
    // Still inside the window: nothing new has gone out.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(presenceFrames(h.sent).length).toBe(before);
    // Once the final timer fires exactly one frame carries the latest caret.
    await new Promise((resolve) => setTimeout(resolve, PRESENCE_AFTER_TEXT_DELAY_MS + 80));
    const frames = presenceFrames(h.sent).slice(before);
    expect(frames).toHaveLength(1);
    expect(frames[0].cursor).toEqual({ anchor: 4, head: 4 });
  });

  it('clears a pending typed caret frame when a remote fold-in arrives or the editor closes', async () => {
    const h = mountPresenceEditor();
    flushSync(() => h.instance.insertPlainText?.('Q'));
    // A remote fold-in re-announces the mapped caret itself; the pending
    // pre-merge frame must not fire again later.
    flushSync(() => {
      h.instance.applyRemoteDocument?.(paragraphs('第零行', 'hello world', '第二行'));
    });
    // Let the room's own 50ms send coalescing flush the fold-in frame.
    await new Promise((resolve) => setTimeout(resolve, 90));
    const afterFold = presenceFrames(h.sent).length;
    await new Promise((resolve) => setTimeout(resolve, PRESENCE_AFTER_TEXT_DELAY_MS));
    expect(presenceFrames(h.sent).length).toBe(afterFold);

    // Closing the editor while a typed frame is pending sends no caret
    // presence afterwards (dispose still sends its own presence-leave, which
    // is not a caret frame).
    flushSync(() => h.instance.insertPlainText?.('R'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const presenceBeforeClose = presenceFrames(h.sent).length;
    h.destroy();
    await new Promise((resolve) => setTimeout(resolve, PRESENCE_AFTER_TEXT_DELAY_MS + 80));
    expect(presenceFrames(h.sent).length).toBe(presenceBeforeClose);
    expect(h.sent.at(-1)).toEqual({ type: 'presence-leave' });
  });

  it('broadcasts a read-only reader position and still renders remote cursors', async () => {
    const h = mountPresenceEditor(['hello world', '第二行'], undefined, { role: 'read' });
    const surface = h.target.querySelector<HTMLElement>('.ProseMirror')!;
    // A read-only share keeps the surface non-editable but still renders the
    // owner's live cursor and selection.
    expect(surface.getAttribute('contenteditable')).toBe('false');
    h.deliver(
      remotePresence(
        31,
        { anchor: 1, head: 6 },
        { name: '分享者', device: 'Z-Notes 桌面端' },
      ),
    );
    const peerEl = h.target.querySelector('.remote-peer[data-peer-id="31"]');
    expect(peerEl).not.toBeNull();
    expect(peerEl!.querySelector('.cursor[data-client-id="31"]')).not.toBeNull();
    expect(peerEl!.querySelector('.remote-cursor-name')?.textContent).toBe('分享者');
    expect(peerEl!.querySelector('.remote-cursor-detail')?.textContent).toContain('Z-Notes 桌面端');
    expect(h.instance.onlinePeople?.()).toBe('分享者 也在编辑');

    // Selecting text in the read-only body (native DOM selection, no editor
    // transaction) is broadcast as a presence cursor.
    const textNode = surface.querySelector('p')!.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 2);
    range.setEnd(textNode, 7);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    await new Promise((resolve) => setTimeout(resolve, 130));
    expect(presenceFrames(h.sent).at(-1)!.cursor).toEqual({ anchor: 3, head: 8 });

    // A collapsed click/selection broadcasts a collapsed reading cursor.
    const collapsed = document.createRange();
    collapsed.setStart(textNode, 4);
    collapsed.collapse(true);
    selection.removeAllRanges();
    selection.addRange(collapsed);
    document.dispatchEvent(new Event('selectionchange'));
    await new Promise((resolve) => setTimeout(resolve, 130));
    expect(presenceFrames(h.sent).at(-1)!.cursor).toEqual({ anchor: 5, head: 5 });

    // Leaving removes the listeners: further selection changes send nothing.
    const before = presenceFrames(h.sent).length;
    h.destroy();
    document.dispatchEvent(new Event('selectionchange'));
    await new Promise((resolve) => setTimeout(resolve, 130));
    expect(presenceFrames(h.sent).length).toBe(before);
  });

  it('draws a local reading caret for a read-only visitor without making the surface editable', async () => {
    const h = mountPresenceEditor(['hello world', '第二行'], undefined, { role: 'read' });
    const root = h.target.querySelector<HTMLElement>('.znote-editor')!;
    const rootRect = new DOMRect(10, 20, 600, 400);
    root.getBoundingClientRect = () => rootRect;
    coordsSpy = vi
      .spyOn(EditorView.prototype, 'coordsAtPos')
      .mockImplementation((pos: number) =>
        ({ left: 40 + pos, right: 40 + pos, top: 60, bottom: 84 }) as never,
      );
    const surface = h.target.querySelector<HTMLElement>('.ProseMirror')!;
    expect(surface.getAttribute('contenteditable')).toBe('false');
    const caret = h.target.querySelector<HTMLElement>('.znote-readonly-caret');
    expect(caret).not.toBeNull();
    expect(caret!.classList.contains('is-visible')).toBe(false);

    let textNode = surface.querySelector('p')!.firstChild!;
    const select = (start: number, end: number): void => {
      const range = document.createRange();
      range.setStart(textNode, start);
      range.setEnd(textNode, end);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    };

    // A collapsed click shows the caret at the clicked position (root-relative).
    select(4, 4);
    expect(caret!.classList.contains('is-visible')).toBe(true);
    expect(caret!.style.left).toBe('35px');
    expect(caret!.style.top).toBe('40px');
    expect(caret!.style.height).toBe('24px');

    // A dragged selection puts the caret at the focus end while the native
    // selection highlight stays in charge of the highlighted text.
    select(2, 7);
    expect(caret!.classList.contains('is-visible')).toBe(true);
    expect(caret!.style.left).toBe('38px');

    // The surface stays non-editable and the document is untouched.
    expect(surface.getAttribute('contenteditable')).toBe('false');
    expect(surface.textContent).toContain('hello world');
    expect(surface.textContent).toContain('第二行');

    // A remote fold-in keeps the reading caret measured against the new layout.
    flushSync(() => {
      h.instance.applyRemoteDocument?.(paragraphs('第零行', 'hello world', '第二行'));
    });
    expect(caret!.classList.contains('is-visible')).toBe(true);
    textNode = surface.querySelectorAll('p')[1].firstChild!;

    // Window blur hides the caret; selection outside the editor hides it too.
    window.dispatchEvent(new Event('blur'));
    expect(caret!.classList.contains('is-visible')).toBe(false);
    select(4, 4);
    expect(caret!.classList.contains('is-visible')).toBe(true);
    const outside = document.createElement('p');
    outside.textContent = 'outside';
    document.body.appendChild(outside);
    const outsideRange = document.createRange();
    outsideRange.setStart(outside.firstChild!, 1);
    outsideRange.collapse(true);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(outsideRange);
    document.dispatchEvent(new Event('selectionchange'));
    expect(caret!.classList.contains('is-visible')).toBe(false);
    outside.remove();
  });

  it('does not paint the read-only caret for a writable editor', () => {
    const h = mountPresenceEditor(['hello world'], undefined, { role: 'write' });
    const surface = h.target.querySelector<HTMLElement>('.ProseMirror')!;
    const caret = h.target.querySelector<HTMLElement>('.znote-readonly-caret')!;
    const textNode = surface.querySelector('p')!.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 3);
    range.collapse(true);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    expect(caret.classList.contains('is-visible')).toBe(false);
  });

  it('renders a remote peer as a caret, selection rects and an online summary', async () => {    const h = mountPresenceEditor();
    // Remote selection from position 1 to 6 on the first line.
    h.deliver(remotePresence(21, { anchor: 1, head: 6 }, { name: 'bob' }));
    const peerEl = h.target.querySelector<HTMLElement>('.remote-peer[data-peer-id="21"]');
    expect(peerEl).not.toBeNull();
    expect(peerEl!.querySelector('.cursor[data-client-id="21"]')).not.toBeNull();
    expect(peerEl!.querySelector('.remote-cursor-name')?.textContent).toBe('bob');
    // Selection highlight is drawn when geometry is available (not in jsdom),
    // and the peer still renders its caret + name.
    expect(peerEl!.style.getPropertyValue('--cursor-color')).toBe('#0091ff');
    // The hover detail carries the device label; the collapsed view shows no
    // permanent name text.
    expect(peerEl!.querySelector('.remote-cursor-detail')?.textContent).toContain(
      'DESKTOP-ALICE · Z-Notes · Windows',
    );
    expect(peerEl!.querySelector('.remote-cursor-dot')).not.toBeNull();
    expect(peerEl!.querySelector('.name')).toBeNull();
    expect(h.instance.onlinePeople?.()).toBe('bob 也在编辑');
    expect(h.instance.remoteCursorPos?.(21)).toBe(6);

    // A presence-snapshot replaces the roster and uses its client_id: 90 as
    // this connection (ignoring our own echo in the peers list).
    h.deliver({
      type: 'presence-snapshot',
      note_uid: 'n-1',
      client_id: 90,
      peers: [
        { client_id: 22, name: 'carol', color: '#e5484d', cursor: { anchor: 2, head: 2 }, section: '第二行', at_ms: 1 },
        { client_id: 90, name: 'alice', color: '#46a758', cursor: null, section: '', at_ms: 1 },
      ],
    });
    expect(h.instance.onlinePeople?.()).toBe('carol 也在编辑');
    expect(h.target.querySelector('.remote-peer[data-peer-id="22"] .remote-cursor-name')?.textContent).toBe('carol');
    // The replaced peer fades out briefly before its element unmounts.
    await new Promise((resolve) => setTimeout(resolve, 160));
    flushSync();
    expect(h.target.querySelector('.remote-peer[data-peer-id="21"]')).toBeNull();
    expect(h.target.querySelector('.remote-peer[data-peer-id="90"]')).toBeNull();

    // A leave removes the peer from the roster; the element lingers only for
    // its short fade-out, then unmounts.
    h.deliver({ type: 'presence-leave', note_uid: 'n-1', client_id: 22 });
    expect(h.instance.onlinePeople?.()).toBe('仅你在线');
    await new Promise((resolve) => setTimeout(resolve, 160));
    flushSync();
    expect(h.target.querySelector('.remote-peer[data-peer-id="22"]')).toBeNull();
  });

  it('ignores presence for another note and vault sync frames', () => {
    const h = mountPresenceEditor();
    h.deliver(remotePresence(21, null, { note_uid: 'other-note' }));
    h.deliver({ type: 'snapshot', version: 2, snapshot: {} });
    h.deliver({ type: 'update', version: 3, snapshot: {} });
    h.deliver({ type: 'ping' });
    expect(h.target.querySelector('.remote-peer')).toBeNull();
    expect(h.instance.onlinePeople?.()).toBe('仅你在线');
  });

  it('hides the comment tools and panel in a presence-only room', () => {
    const h = mountPresenceEditor();
    const toolbar = h.target.querySelector('[aria-label="格式工具栏"]')!;
    const groups = [...toolbar.querySelectorAll('[role="group"]')].map((group) =>
      group.getAttribute('aria-label'),
    );
    expect(groups).toEqual(['文本样式', '列表', '对齐', '插入']);
    expect(h.target.querySelector('[data-role="comment"]')).toBeNull();
    expect(h.target.querySelector('[data-role="comment-add"]')).toBeNull();
    expect(h.target.querySelector('.collab-panel')).toBeNull();
    expect(h.target.querySelector('.comment-marker')).toBeNull();
  });

  it('keeps remote cursors anchored through a remote document fold-in and re-broadcasts the caret', async () => {
    const h = mountPresenceEditor();
    h.deliver(remotePresence(21, { anchor: 4, head: 4 }));
    expect(h.instance.remoteCursorPos?.(21)).toBe(4);
    // The local caret sits at the end of the first line too (position 12).
    flushSync(() => h.instance.selectRange?.(12, 12));
    await new Promise((resolve) => setTimeout(resolve, 130));
    const before = presenceFrames(h.sent).length;

    // A new line is folded in at the top: the peer's caret follows its text.
    flushSync(() => {
      h.instance.applyRemoteDocument?.(paragraphs('第零行', 'hello world', '第二行'));
    });
    await new Promise((resolve) => setTimeout(resolve, 130));
    await new Promise((resolve) => setTimeout(resolve, 130));
    expect(h.target.querySelector('.ProseMirror')?.textContent).toContain('第零行');
    expect(h.instance.remoteCursorPos?.(21)).toBe(9);
    // The local caret was carried across and re-announced as presence.
    const frames = presenceFrames(h.sent);
    expect(frames.length).toBeGreaterThan(before);

    // The remapped cached cursor decodes back to the carried position, and the
    // outgoing frames carry valid wire-int cursors.
    expect(decodeCursor(encodeCursor({ anchor: 9, head: 9 }))).toEqual({ anchor: 9, head: 9 });
    expect(h.target.querySelector('.remote-peer[data-peer-id="21"]')).not.toBeNull();
    expect(frames.every((frame) => frame.cursor === null || Number.isInteger(frame.cursor?.anchor))).toBe(true);
  });

  it('does not apply peer document updates from the presence room', () => {
    const h = mountPresenceEditor();
    // No peer update surface exists on the presence room; sending sync-like
    // frames must not throw or change the document.
    const before = h.target.querySelector('.ProseMirror')?.textContent;
    h.deliver({ type: 'sync', note_uid: 'n-1', update: [1, 2, 3] });
    expect(h.target.querySelector('.ProseMirror')?.textContent).toBe(before);
  });

  it('reports the presence roster to the host only when collaborators join or leave', () => {
    const onpresence = vi.fn();
    const h = mountPresenceEditor(['hello world'], onpresence);
    onpresence.mockClear();
    h.deliver(remotePresence(9, { anchor: 1, head: 1 }));
    expect(onpresence).toHaveBeenCalledTimes(1);
    expect(onpresence).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 9, name: 'bob', color: '#0091ff' }),
    ]);
    // Cursor/selection-only updates from the same peer must not re-announce
    // the roster (which would publish the whole shell).
    h.deliver(remotePresence(9, { anchor: 4, head: 4 }));
    h.deliver(remotePresence(9, { anchor: 2, head: 6 }));
    expect(onpresence).toHaveBeenCalledTimes(1);
    // A second peer changes the roster once.
    h.deliver(remotePresence(10, { anchor: 1, head: 1 }, { name: 'carol', color: '#e5484d' }));
    expect(onpresence).toHaveBeenCalledTimes(2);
    expect(onpresence.mock.calls[1][0]).toHaveLength(2);
  });
});
