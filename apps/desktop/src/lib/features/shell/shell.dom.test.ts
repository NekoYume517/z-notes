/**
 * AppShell share entry wiring (node N85).
 *
 * The full shell cannot be mounted in this setup (it boots a Tauri vault and
 * imports the window APIs), so this file pins the two things that would
 * regress silently:
 *
 * * the availability rule — sharing is only offered once a sync server is
 *   connected, and the disabled entry carries an actionable reason;
 * * the structural wiring — one `ShareButton` in the editor header and the
 *   whiteboard header, fed the open note's doc id and the connected server.
 *
 * The entry itself (open → generate → copy, permission switch) is exercised
 * against the real components in `../share/SharePanel.dom.test.ts`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { shareEntryAvailability, collabRoomFor, COLLAB_IDENTITY_CHECK_MS } from './AppShell.svelte';

function readShellSource(): string {
  const relativePath = 'src/lib/features/shell/AppShell.svelte';
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate AppShell.svelte for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const APP_SHELL_SOURCE = readShellSource();

function readEditorSource(): string {
  const relativePath = 'src/lib/features/editor/Editor.svelte';
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate Editor.svelte for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const EDITOR_SOURCE = readEditorSource();

function readRemoteCursorsSource(): string {
  const relativePath = 'src/lib/features/collab/RemoteCursors.svelte';
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate RemoteCursors.svelte for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const REMOTE_CURSORS_SOURCE = readRemoteCursorsSource();


function cssRuleBody(source: string, selector: RegExp): string {
  const match = source.match(new RegExp(`${selector.source}[^{]*\\{([^}]*)\\}`));
  if (!match) {
    throw new Error(`Could not find CSS rule matching ${selector}`);
  }
  return match[1];
}

describe('shareEntryAvailability', () => {
  it('keeps the entry unavailable until a server address is known', () => {
    const beforeStatus = shareEntryAvailability(null);
    expect(beforeStatus.available).toBe(false);
    expect(beforeStatus.serverUrl).toBe('');
    expect(beforeStatus.reason).toContain('连接同步服务器');

    const noServer = shareEntryAvailability({ phase: 'idle', server_url: null });
    expect(noServer.available).toBe(false);
    expect(noServer.reason.length).toBeGreaterThan(0);
  });

  it('explains an offline server instead of opening a panel that cannot reach it', () => {
    const offline = shareEntryAvailability({
      phase: 'offline',
      server_url: 'wss://notes.example.com',
    });
    expect(offline.available).toBe(false);
    expect(offline.serverUrl).toBe('wss://notes.example.com');
    expect(offline.reason).toContain('离线');
  });

  it('offers sharing once the sync server is connected', () => {
    for (const phase of ['idle', 'syncing', 'connecting', 'error'] as const) {
      const ready = shareEntryAvailability({
        phase,
        server_url: 'wss://notes.example.com',
      });
      expect(ready.available).toBe(true);
      expect(ready.serverUrl).toBe('wss://notes.example.com');
      expect(ready.reason).toBe('');
    }
  });
});

describe('AppShell share entry wiring', () => {
  it('mounts the share entry in the editor toolbar and the whiteboard header', () => {
    expect(APP_SHELL_SOURCE).toContain("import ShareButton from '../share/ShareButton.svelte'");
    expect(APP_SHELL_SOURCE).toContain("import { docIdForNote } from '../share/shareModel'");
    expect(APP_SHELL_SOURCE).toContain('{#snippet shareControl()}');
    expect(APP_SHELL_SOURCE).toContain('<ShareButton');
    // One component definition, rendered by both headers.
    expect(APP_SHELL_SOURCE.match(/\{@render shareControl\(\)\}/g) ?? []).toHaveLength(2);
    const whiteboardHeader = APP_SHELL_SOURCE.split('class="whiteboard-header"')[1].split(
      '</div>',
    )[0];
    expect(whiteboardHeader).toContain('{@render noteTypeControl()}');
    expect(whiteboardHeader).toContain('{@render shareControl()}');
  });

  it('feeds the entry the open note, the connected server and the unavailable reason', () => {
    const snippet = APP_SHELL_SOURCE.split('{#snippet shareControl()}')[1].split('{/snippet}')[0];
    expect(snippet).toContain('docId={docIdForNote(activeNote.node.id)}');
    expect(snippet).toContain('noteTitle={activeNote.node.title || \'\'}');
    expect(snippet).toContain('serverUrl={shareAvailability.serverUrl}');
    expect(snippet).toContain('disabled={!shareAvailability.available}');
    expect(snippet).toContain('disabledReason={shareAvailability.reason}');
  });

  it('tracks the sync connection and never offers the entry without one', () => {
    expect(APP_SHELL_SOURCE).toContain('shareEntryAvailability(shareSyncStatus)');
    expect(APP_SHELL_SOURCE).toContain('await syncApi.status()');
    expect(APP_SHELL_SOURCE).toContain("listen<SyncStatusDto>('sync:status'");
    expect(APP_SHELL_SOURCE).toContain('unlistenSyncStatus?.()');
  });

  it('lets both headers wrap so the extra action cannot overflow a narrow pane', () => {
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.editor-header\s/)).toContain('flex-wrap: wrap');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.whiteboard-header\s/)).toContain('flex-wrap: wrap');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.editor-title\s/)).toContain('min-width: 0');
  });
});

describe('AppShell collaboration wiring (N86)', () => {
  it('builds a room descriptor from the open note, server and host identity', () => {
    expect(APP_SHELL_SOURCE).toContain("import type { CollabRoomConfig } from '../collab/collabSession'");
    expect(APP_SHELL_SOURCE).toContain('const collabConfig = $derived<CollabRoomConfig | null>');
    expect(APP_SHELL_SOURCE).toContain('collabRoomFor(collabIdentity, shareSyncStatus');
    expect(APP_SHELL_SOURCE).toContain('handleSyncStatus(event.payload)');
    expect(APP_SHELL_SOURCE).toContain('await commands.collabIdentity()');
  });

  it('turns the host identity into a room only when a note is open and the server is live', () => {
    const identity = {
      server_url: 'ws://hub:8787',
      token: 'za1.aaaa.bbbb',
      role: 'write' as const,
      display_name: 'alice@example.com',
    };
    const connected = { phase: 'idle' as const, server_url: 'ws://hub:8787' };
    expect(collabRoomFor(identity, connected, 42)).toEqual({
      docId: 'note-42',
      serverUrl: 'ws://hub:8787',
      token: 'za1.aaaa.bbbb',
      role: 'write',
      displayName: 'alice@example.com',
    });
    expect(collabRoomFor(null, connected, 42)).toBeNull();
    expect(collabRoomFor(identity, connected, null)).toBeNull();
    expect(collabRoomFor(identity, null, 42)).toBeNull();
    expect(collabRoomFor({ ...identity, token: '' }, connected, 42)).toBeNull();
    expect(
      collabRoomFor(identity, { phase: 'offline', server_url: 'ws://hub:8787' }, 42),
    ).toBeNull();
    expect(
      collabRoomFor(identity, { phase: 'error', server_url: 'ws://hub:8787' }, 42),
    ).toBeNull();
  });

  it('clears the identity when the sync connection drops', () => {
    const handler = APP_SHELL_SOURCE.split('function handleSyncStatus')[1].split('\n  }\n')[0];
    expect(handler).toContain("next.phase === 'offline'");
    expect(handler).toContain('collabIdentity = null');
  });

  it('hands the room to the rich editor', () => {
    const snippet = APP_SHELL_SOURCE.split('{#snippet richEditor()}')[1].split('{/snippet}')[0];
    expect(snippet).toContain('<EditorComponent');
    expect(snippet).toContain('collab={collabConfig}');
  });
});

describe('AppShell /sync subscription and token freshness (N86 rework)', () => {
  it('re-resolves the collaboration identity at least once a minute', () => {
    expect(COLLAB_IDENTITY_CHECK_MS).toBeLessThanOrEqual(60_000);
    expect(APP_SHELL_SOURCE).toContain('}, COLLAB_IDENTITY_CHECK_MS);');
    // The old five-minute timer could leave a live socket on an already-expired
    // access token for minutes after startup.
    expect(APP_SHELL_SOURCE).not.toContain('5 * 60 * 1000');
  });

  it('subscribes the shown note to /sync and releases the previous one', () => {
    // A reader that never saves has an empty outbox, so the supervisor only
    // ever opens a session for a *watched* document.
    expect(APP_SHELL_SOURCE).toContain('let watchedDocId: string | null = null;');
    expect(APP_SHELL_SOURCE).toContain(
      'const docId = showedNoteId === null ? null : docIdForNote(showedNoteId);',
    );
    expect(APP_SHELL_SOURCE).toContain('commands.syncWatchDoc(docId)');
    expect(APP_SHELL_SOURCE).toContain('commands.syncUnwatchDoc(docId)');
    // A switch or a close ends the previous note's subscription…
    expect(APP_SHELL_SOURCE).toContain('releaseDocumentInSyncHost(previous)');
    // …and so does unmounting the window.
    expect(APP_SHELL_SOURCE).toContain('releaseDocumentInSyncHost(watchedDocId)');
  });

  it('re-asserts the subscription when the sync session comes online', () => {
    const handler = APP_SHELL_SOURCE.split('function handleSyncStatus')[1].split('\n  }\n')[0];
    expect(handler).toContain('cameOnline');
    expect(handler).toContain('watchDocumentInSyncHost(docIdForNote(showedNoteId))');
  });
});

describe('Editor collaboration wiring (N86 / N87)', () => {
  it('renders remote cursors, body comment markers and the comment panel', () => {
    expect(EDITOR_SOURCE).toContain("import RemoteCursors from '../collab/RemoteCursors.svelte'");
    expect(EDITOR_SOURCE).toContain('<RemoteCursors');
    // N87: comments render from the server channel: a body marker per thread
    // and a panel rail; both entries are gated on a collaboration session.
    expect(EDITOR_SOURCE).toContain("import CommentThreads from '../collab/CommentThreads.svelte'");
    expect(EDITOR_SOURCE).toContain('<CommentThreads');
    expect(EDITOR_SOURCE).toContain('data-comment-id');
    expect(EDITOR_SOURCE).toContain('comment-marker');
    expect(EDITOR_SOURCE).toContain('collab-panel');
    expect(EDITOR_SOURCE).toContain('data-role="comment-add"');
    // No debug caption in the online list.
    expect(REMOTE_CURSORS_SOURCE).not.toContain('你的光标 id');
  });

  it('sends comment operations on the server channel, never as a document commit', () => {
    expect(EDITOR_SOURCE).toContain('session.addComment(encodePosition(from), body, section)');
    expect(EDITOR_SOURCE).toContain('collabSession?.reply(rootId, body)');
    expect(EDITOR_SOURCE).toContain('collabSession?.resolve(rootId, resolved)');
    expect(EDITOR_SOURCE).not.toContain('submitUpdate');
  });

  it('gives a read-only session no posting entry', () => {
    // The creation entry only exists for a connected writer; the panel is a
    // viewer and its composer/resolve controls are disabled by the role.
    expect(EDITOR_SOURCE).toContain("collabRole === 'write'");
    expect(EDITOR_SOURCE).toContain('{#if collabCanComment}');
    expect(EDITOR_SOURCE).toContain("session.role === 'read'");
    expect(EDITOR_SOURCE).toContain('editable: () => false');
    expect(EDITOR_SOURCE).toContain("collabRole === 'read'");
  });

  it('folds a remote document in place and keeps peer carets anchored to its text', () => {
    expect(EDITOR_SOURCE).toContain('export function applyRemoteDocument');
    expect(EDITOR_SOURCE).toContain('docRemapper(before, doc)');
    expect(EDITOR_SOURCE).toContain('collabBridge.applyRemoteUpdate');
    expect(EDITOR_SOURCE).toContain('applyLocalMapping(map)');
  });

  it('broadcasts the ProseMirror selection and maps cached cursors on edit', () => {
    expect(EDITOR_SOURCE).toContain('encodeCursor({ anchor: next.selection.anchor, head: next.selection.head })');
    expect(EDITOR_SOURCE).toContain('sectionForPos(next.doc, next.selection.head)');
    expect(EDITOR_SOURCE).toContain('applyLocalMapping');
  });

  it('gates a read-only share with no editing entry', () => {
    expect(EDITOR_SOURCE).toContain("session.role === 'read'");
    expect(EDITOR_SOURCE).toContain('editable: () => false');
    expect(EDITOR_SOURCE).toContain("collabRole === 'read'");
  });

  it('shows a reconnect banner while offline', () => {
    expect(EDITOR_SOURCE).toContain('collab-reconnect');
    expect(EDITOR_SOURCE).toContain("'重连中…'");
  });
});