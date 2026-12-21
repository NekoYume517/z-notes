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
import { posix, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

import { shareEntryAvailability, vaultShareAvailability, collabRoomFor, presenceRoomFor, COLLAB_IDENTITY_CHECK_MS } from './AppShell';
import { isOwnComment } from '../collab/collabModel';
import { hasBodyBeyondHeadings } from '../mindmap/fromNote';
import MindMap from '../mindmap/MindMap';
import { NotesStore } from '../../stores/notes';

/**
 * Stand-in for `simple-mind-map` (N81).
 *
 * The real library builds an SVG canvas and its own layout; the contract this
 * test needs is narrower: the options the component passes (`readonly`) and a
 * way to emit the library's `data_change` event with new data. The fake keeps
 * the exact shape `MindMap.svelte` consumes: `usePlugin`/`defineTheme` static
 * hooks, `on`, `getData`, `setData`, `destroy` and `export`.
 */
const mindmapFake = vi.hoisted(() => {
  class FakeMindMap {
    static instances: FakeMindMap[] = [];
    static usePlugin(): void {}
    static defineTheme(): void {}
    readonly options: Record<string, unknown>;
    data: unknown;
    #handlers = new Map<string, () => void>();
    constructor(options: Record<string, unknown>) {
      this.options = options;
      this.data = options.data;
      FakeMindMap.instances.push(this);
    }
    on(event: string, handler: () => void): void {
      this.#handlers.set(event, handler);
    }
    getData(): unknown {
      return this.data;
    }
    setData(tree: unknown): void {
      this.data = tree;
    }
    destroy(): void {}
    export(): Promise<void> {
      return Promise.resolve();
    }
    emit(event: string): void {
      this.#handlers.get(event)?.();
    }
  }
  return { FakeMindMap };
});

vi.mock('simple-mind-map', () => ({ default: mindmapFake.FakeMindMap }));
vi.mock('simple-mind-map/src/plugins/Export.js', () => ({ default: class ExportPlugin {} }));
vi.mock('simple-mind-map/src/plugins/Drag.js', () => ({ default: class DragPlugin {} }));
vi.mock('simple-mind-map/src/plugins/KeyboardNavigation.js', () => ({
  default: class KeyboardNavigationPlugin {},
}));
vi.mock('simple-mind-map/src/plugins/Select.js', () => ({ default: class SelectPlugin {} }));

function readShellSource(file = 'AppShell.tsx'): string {
  const relativePath = `src/lib/features/shell/${file}`;
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate AppShell.tsx for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

function readShellCss(file = 'AppShell.css'): string {
  const source = readShellSource(file);
  return source.replace(/@import\s+['"]([^'"]+)['"]\s*;?/g, (_match, target: string) =>
    readShellCss(posix.join(posix.dirname(file), target)),
  );
}

const SHELL_SOURCE_FILES = [
  'AppShell.tsx',
  'workspaceModel.ts',
  'WorkspaceEditorPane.tsx',
  'ShellTopBar.tsx',
  'ShellOverlays.tsx',
] as const;

const APP_SHELL_SOURCE =
  SHELL_SOURCE_FILES.map((file) => readShellSource(file)).join('\n') + readShellCss();

function readNoteListSource(): string {
  const relativePath = 'src/lib/features/notelist/NoteList.tsx';
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate NoteList.tsx for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const NOTE_LIST_SOURCE = readNoteListSource();

function readEditorSource(): string {
  const relativePath = 'src/lib/features/editor/Editor.tsx';
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate Editor.tsx for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const EDITOR_SOURCE = readEditorSource();

function readEditorModule(name: string): string {
  const relativePath = `src/lib/features/editor/${name}`;
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error(`Could not locate editor module ${name}`);
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const TOOLBAR_CONFIG_SOURCE = readEditorModule('toolbarConfig.ts');

function readCommentThreadsSource(): string {
  const relativePath = 'src/lib/features/collab/CommentThreads.tsx';
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate CommentThreads.tsx for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const COMMENT_THREADS_SOURCE = readCommentThreadsSource();

function readRemoteCursorsSource(): string {
  const relativePath = 'src/lib/features/collab/RemoteCursors.tsx';
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate RemoteCursors.tsx for markup assertions');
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

describe('vaultShareAvailability (whole-vault sync mode)', () => {
  it('offers sharing while the live vault channel is connected or syncing', () => {
    for (const phase of ['connected', 'syncing'] as const) {
      const ready = vaultShareAvailability(
        { phase, connected: true, server_url: 'ws://127.0.0.1:8787' },
        '',
      );
      expect(ready.available).toBe(true);
      expect(ready.serverUrl).toBe('ws://127.0.0.1:8787');
      expect(ready.reason).toBe('');
    }
    // `connected` flag alone (phase lagging) still counts as connected.
    const flagOnly = vaultShareAvailability(
      { phase: 'connecting', connected: true, server_url: 'ws://127.0.0.1:8787' },
      null,
    );
    expect(flagOnly.available).toBe(true);
  });

  it('keeps the entry disabled with an offline reason while the live channel is down', () => {
    for (const phase of ['offline', 'connecting', 'error'] as const) {
      const offline = vaultShareAvailability(
        { phase, connected: false, server_url: 'ws://127.0.0.1:8787' },
        '',
      );
      expect(offline.available).toBe(false);
      expect(offline.serverUrl).toBe('ws://127.0.0.1:8787');
      expect(offline.reason).toContain('离线');
    }
    // No live status yet: still offline, not available.
    const missing = vaultShareAvailability(null, 'ws://127.0.0.1:8787');
    expect(missing.available).toBe(false);
    expect(missing.reason).toContain('离线');
  });

  it('falls back to the account server url and asks to sign in when none is known', () => {
    const fallback = vaultShareAvailability(
      { phase: 'connected', connected: true, server_url: null },
      'ws://127.0.0.1:8787',
    );
    expect(fallback.available).toBe(true);
    expect(fallback.serverUrl).toBe('ws://127.0.0.1:8787');

    const noAccount = vaultShareAvailability(
      { phase: 'connected', connected: true, server_url: null },
      '',
    );
    expect(noAccount.available).toBe(false);
    expect(noAccount.serverUrl).toBe('');
    expect(noAccount.reason).toContain('登录');

    const signedOut = vaultShareAvailability(null, null);
    expect(signedOut.available).toBe(false);
    expect(signedOut.reason).toContain('登录');
  });
});

describe('AppShell temporary single-note share wiring', () => {
  it('enables the share entry for signed-out/offline users via the default server', () => {
    expect(APP_SHELL_SOURCE).toContain('tempShareEntryAvailability(');
    expect(APP_SHELL_SOURCE).toContain('DEFAULT_SERVER_URL');
    expect(APP_SHELL_SOURCE).toContain(
      "const shareMode: 'account' | 'temp' = shareAvailability.available ? 'account' : 'temp'",
    );
    expect(APP_SHELL_SOURCE).toContain('shareMode={shareMode}');
    expect(APP_SHELL_SOURCE).toContain('mode={shareMode}');
    expect(APP_SHELL_SOURCE).toContain('tempShare={{');
    expect(APP_SHELL_SOURCE).toContain('mapping: tempShareMapping');
  });

  it('creates, persists, syncs and revokes temporary shares for one note only', () => {
    expect(APP_SHELL_SOURCE).toContain('createTempShareApi()');
    expect(APP_SHELL_SOURCE).toContain('commands.tempShareSave(');
    expect(APP_SHELL_SOURCE).toContain('commands.tempShareRemove(');
    expect(APP_SHELL_SOURCE).toContain('commands.tempShareList(');
    expect(APP_SHELL_SOURCE).toContain('commands.tempSharePruneExpired(');
    expect(APP_SHELL_SOURCE).toContain('createTempShareSyncer({');
    expect(APP_SHELL_SOURCE).toContain('onMappingGone');
    expect(APP_SHELL_SOURCE).toContain('scheduleTempSharePush');
    const create = APP_SHELL_SOURCE.split('async function createTempShare')[1].split(
      'async function revokeTempShare',
    )[0];
    expect(create).toContain('markdown: input.markdown');
    expect(create).toContain('title: input.title');
    expect(create).not.toContain('vaultSnapshot');
    expect(create).not.toContain('exportVaultSnapshot');
    expect(create).not.toContain('notes.tree');
    const revoke = APP_SHELL_SOURCE.split('async function revokeTempShare')[1].split(
      'function foldMarkdownIntoEditor',
    )[0];
    expect(revoke).toContain('tempShareApi.revoke(');
    expect(revoke).toContain('forgetTempShareMapping(');
  });
});

describe('AppShell share entry wiring', () => {
  it('mounts the share entry in the editor toolbar via the "…" menu', () => {
    expect(APP_SHELL_SOURCE).toContain("import { ShareButton } from '../share/SharePanel'");
    expect(APP_SHELL_SOURCE).toContain("import { docIdForNote } from '../share/shareModel'");
    expect(APP_SHELL_SOURCE).not.toContain('const shareControl = activeNote');
    expect(APP_SHELL_SOURCE).toContain('<ShareButton');
    expect(APP_SHELL_SOURCE).toContain('{sharePopover}');
    expect(APP_SHELL_SOURCE).toContain('showTrigger={false}');
    expect(APP_SHELL_SOURCE).not.toContain('className="whiteboard-header"');
    const editorHeader = APP_SHELL_SOURCE.split('className="editor-header"')[1].split('</div>')[0];
    expect(editorHeader).toContain('<EditorActionsMenu');
  });

  it('feeds the entry the open note, the connected server and the unavailable reason', () => {
    const snippet = APP_SHELL_SOURCE.split('<ShareButton')[1].split('/>')[0];
    expect(snippet).toContain('docId={docIdForNote(activeNote.node.id)}');
    expect(snippet).toContain("noteTitle={activeNote.node.title || ''}");
    expect(snippet).toContain('serverUrl={shareAvailability.serverUrl}');
    expect(snippet).toContain('disabled={!shareAvailability.available}');
    expect(snippet).toContain('disabledReason={shareAvailability.reason}');
  });

  it('tracks the sync connection and never offers the entry without one', () => {
    expect(APP_SHELL_SOURCE).toContain('shareEntryAvailability(shareSyncStatus)');
    expect(APP_SHELL_SOURCE).toContain('vaultShareAvailability(vaultLiveStatus, vaultShareServerUrl())');
    expect(APP_SHELL_SOURCE).toContain('const shareAvailability = wholeVaultMode');
    expect(APP_SHELL_SOURCE).toContain('vaultLiveStatus?.server_url || accountServerUrl || collabIdentity?.server_url');
    expect(APP_SHELL_SOURCE).toContain('await syncApi.status()');
    expect(APP_SHELL_SOURCE).toContain("listen<SyncStatusDto>('sync:status'");
    expect(APP_SHELL_SOURCE).toContain('unlistenSyncStatus?.()');
  });

  it('skips the legacy ensure-published and retry calls in whole-vault mode', () => {
    const publish = APP_SHELL_SOURCE.split('async function publishNoteBeforeShare')[1].split(
      'async function retryShareSync',
    )[0];
    const wholeVaultBranch = publish.split('if (wholeVaultModeActive()) {')[1]?.split('}')[0] ?? '';
    expect(wholeVaultBranch).toContain("outcome: 'already_published'");
    expect(wholeVaultBranch).toContain("message: ''");
    expect(wholeVaultBranch).not.toContain('ensurePublished');
    expect(publish.indexOf('wholeVaultModeActive()')).toBeLessThan(publish.indexOf('syncApi.ensurePublished'));

    const retry = APP_SHELL_SOURCE.split('async function retryShareSync')[1].split(
      'function foldMarkdownIntoEditor',
    )[0];
    expect(retry).toContain('if (wholeVaultModeActive()) return;');
    expect(retry.indexOf('wholeVaultModeActive()')).toBeLessThan(retry.indexOf('syncApi.now()'));
  });

  it('resolves the server note document id for sharing in whole-vault mode', () => {
    const publish = APP_SHELL_SOURCE.split('async function publishNoteBeforeShare')[1].split(
      'async function retryShareSync',
    )[0];
    expect(publish).toContain('await resolveNoteDocIdForShare(docId)');
    expect(publish).toContain('doc_id: resolved || docId');
    expect(APP_SHELL_SOURCE).toContain('vaultSyncApi.noteDocId(uid)');
    expect(APP_SHELL_SOURCE).toContain('shareNoteUidForDocId(docId)');
    expect(APP_SHELL_SOURCE).toContain('resolveDocId={wholeVaultModeActive() ? resolveNoteDocIdForShare : undefined}');
    // The editor pane forwards the resolver to the share panel.
    expect(APP_SHELL_SOURCE).toContain('resolveDocId={resolveDocId}');
    expect(APP_SHELL_SOURCE).toContain('resolveDocId?: (docId: string) => Promise<string | null>');
  });

  it('refreshes the host identity when the share panel opens so its token is present', () => {
    const setter = APP_SHELL_SOURCE.split('function setShareOpenNote')[1].split(
      'function handleTitleFocus',
    )[0];
    expect(setter).toContain('shareOpenNoteId = noteId;');
    expect(setter).toContain('if (noteId !== null) void refreshCollabIdentity();');
    expect(APP_SHELL_SOURCE).toContain("accessToken={collabIdentity?.token ?? ''}");
    // The account server url is remembered for the whole-vault share fallback.
    expect(APP_SHELL_SOURCE).toContain("let accountServerUrl = '';");
    expect(APP_SHELL_SOURCE).toContain('accountServerUrl = info.server_url.trim();');
    expect(APP_SHELL_SOURCE).toContain('accountServerUrl = url;');
  });

  it('keeps note actions on the same single line as the toolbar without clipping the share popover', () => {
    const editorHeader = cssRuleBody(APP_SHELL_SOURCE, /\.editor-header\s/);
    expect(editorHeader).toContain('flex-wrap: nowrap');
    expect(editorHeader).not.toContain('overflow-x: auto');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.whiteboard-header\s/)).toContain('display: flex');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.editor-title\s/)).toContain('min-width: 0');
  });
});

describe('AppShell breadcrumb markup', () => {
  function breadcrumbNav(): string {
    return APP_SHELL_SOURCE.split('<nav className="breadcrumbs" aria-label="位置">')[1].split('</nav>')[0] ?? '';
  }

  it('renders each separator as its own element and keeps crumb text title-only', () => {
    const nav = breadcrumbNav();
    // Each folder crumb is a plain location label (the 浏览 tab owns browsing);
    // its text is only the folder title, with the separator as its own span.
    expect(nav).toMatch(
      /<span className="crumb-sep" aria-hidden="true">\/<\/span>\s*<span className="crumb">\{folder\.title\}<\/span>/,
    );
    // One separator per folder plus the one before the current note.
    expect(nav.match(/className="crumb-sep"/g) ?? []).toHaveLength(2);
    expect(nav).not.toContain("{' '}");
    expect(nav).not.toContain('/ {folder.title}');
    expect(nav).toContain('<span className="crumb crumb-current" title={activeNote.node.title}>');
    expect(APP_SHELL_SOURCE).toContain('<nav className="breadcrumbs" aria-label="位置">');
  });

  it('spaces every crumb and separator with the same gap and no horizontal padding', () => {
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.breadcrumbs\s/)).toContain('gap: var(--space-1)');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.crumb\s/)).toContain('padding: 3px 0');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.crumb-sep\s/)).not.toContain('padding');
  });
});

describe('AppShell collaboration wiring (N86)', () => {
  it('builds a room descriptor from the open note, server and host identity', () => {
    expect(APP_SHELL_SOURCE).toContain("import type { CollabRoomConfig } from '../collab/collabSession'");
    expect(APP_SHELL_SOURCE).toContain('const collabConfig: CollabRoomConfig | null =');
    expect(APP_SHELL_SOURCE).toMatch(/collabRoomFor\(\s*collabIdentity,\s*shareSyncStatus,\s*activeNote\?\.node\.id \?\? null\s*\)/);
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

  it('builds a presence-only room over the live vault channel in whole-vault mode', () => {
    const identity = {
      server_url: 'ws://hub:8787',
      token: 'za1.aaaa.bbbb',
      display_name: 'alice@example.com',
    };
    const note = { node: { id: 7, uid: 'abc123def456' } };
    const connected = { phase: 'connected', connected: true };
    expect(presenceRoomFor(identity, connected, note)).toEqual({
      docId: 'note-7',
      serverUrl: 'ws://hub:8787',
      token: 'za1.aaaa.bbbb',
      role: 'write',
      displayName: 'alice@example.com',
      presenceOnly: true,
      noteUid: 'abc123def456',
    });
    // syncing is still a live channel
    expect(presenceRoomFor(identity, { phase: 'syncing', connected: true }, note)?.presenceOnly).toBe(true);
    // no connection / connecting / error / offline → no presence room
    expect(presenceRoomFor(identity, null, note)).toBeNull();
    expect(presenceRoomFor(identity, { phase: 'connecting', connected: false }, note)).toBeNull();
    expect(presenceRoomFor(identity, { phase: 'error', connected: false }, note)).toBeNull();
    expect(presenceRoomFor(identity, { phase: 'offline', connected: false }, note)).toBeNull();
    // no note / no uid / no identity → null
    expect(presenceRoomFor(identity, connected, null)).toBeNull();
    expect(presenceRoomFor(identity, connected, { node: { id: 7, uid: '' } })).toBeNull();
    expect(presenceRoomFor(null, connected, note)).toBeNull();
    expect(presenceRoomFor({ ...identity, token: '' }, connected, note)).toBeNull();
  });

  it('uses the presence room only in whole-vault mode and keeps legacy collab otherwise', () => {
    expect(APP_SHELL_SOURCE).toContain('presenceRoomFor');
    expect(APP_SHELL_SOURCE).toContain('wholeVaultMode');
    expect(APP_SHELL_SOURCE).toContain('presenceRoomFor(collabIdentity, vaultLiveStatus, activeNote)');
    expect(APP_SHELL_SOURCE).toContain('collabRoomFor(collabIdentity, shareSyncStatus, activeNote?.node.id ?? null)');
    // A temporary single-note share joins its own presence room while the
    // shared note is open in the desktop editor (the account room wins when
    // both exist).
    expect(APP_SHELL_SOURCE).toContain("import { tempSharePresenceRoom } from '../share/sharePresence'");
    expect(APP_SHELL_SOURCE).toContain('accountCollabConfig ??');
    expect(APP_SHELL_SOURCE).toContain('tempSharePresenceRoom(tempShareMappings, tempSharePresenceNoteId)');
    expect(APP_SHELL_SOURCE).toContain('editorVisible && showedNoteId !== null && showedNoteId === activeNote?.node.id');
    // The presence identity is resolved as soon as the live vault channel is up.
    const listener = APP_SHELL_SOURCE.split("listen<VaultLiveStatusDto>('vault:sync-status'")[1].split('})\n      .then')[0];
    expect(listener).toContain('refreshCollabIdentity()');
    expect(listener).toContain('wholeVaultSyncReady = true');
  });

  it('hands the room to the rich editor', () => {
    const snippet = APP_SHELL_SOURCE.split('<EditorComponent')[1].split('/>')[0];
    expect(snippet).toContain('ref={bindEditor}');
    expect(snippet).toContain('firstLineIndent={firstLineIndent}');
    expect(APP_SHELL_SOURCE).toContain('collab={collabConfig}');
    expect(APP_SHELL_SOURCE).toContain('firstLineIndent={settings.firstLineIndent}');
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
    expect(EDITOR_SOURCE).toContain("import RemoteCursors from '../collab/RemoteCursors'");
    expect(EDITOR_SOURCE).toContain('<RemoteCursors');
    // N87: comments render from the server channel: a body marker per thread
    // and a panel rail; both entries are gated on a collaboration session.
    expect(EDITOR_SOURCE).toContain("import CommentThreads from '../collab/CommentThreads'");
    expect(EDITOR_SOURCE).toContain('<CommentThreads');
    expect(EDITOR_SOURCE).toContain('data-comment-id');
    expect(EDITOR_SOURCE).toContain('comment-marker');
    expect(EDITOR_SOURCE).toContain('collab-panel');
    expect(EDITOR_SOURCE).toContain('currentToolbarGroups');
    expect(TOOLBAR_CONFIG_SOURCE).toContain("key: 'comment-add'");
    expect(TOOLBAR_CONFIG_SOURCE).toContain("key: 'comment'");
    expect(EDITOR_SOURCE).not.toContain('data-role="comment-add"');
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
    expect(EDITOR_SOURCE).toContain("collabSession?.role === 'write'");
    expect(EDITOR_SOURCE).toContain('canAdd: canComment()');
    expect(TOOLBAR_CONFIG_SOURCE).toContain('if (comments.canAdd)');
    expect(EDITOR_SOURCE).toContain("session.role === 'read'");
    expect(EDITOR_SOURCE).toContain('editable: () => false');
    expect(EDITOR_SOURCE).toContain("collabRole === 'read'");
  });

  it('folds a remote document in place and keeps peer carets anchored to its text', () => {
    expect(EDITOR_SOURCE).toContain('function applyRemoteDocument');
    expect(EDITOR_SOURCE).toContain('remoteDocumentDiff(before, nextDoc)');
    expect(EDITOR_SOURCE).toContain('docRemapper(before, nextDoc)');
    // Only the differing range is replaced; unchanged blocks keep their DOM.
    expect(EDITOR_SOURCE).toContain('v.state.tr.replace(diff.from, diff.to, diff.slice)');
    expect(EDITOR_SOURCE).not.toContain('replaceWith(0, before.content.size, doc.content)');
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

/* --------------------------------------------------------------------------
 * N89 — only a comment's author may resolve or delete it
 * ---------------------------------------------------------------------- */

describe('comment author-only actions (N89)', () => {
  it('compares a comment owner by the name the server assigned', () => {
    expect(isOwnComment({ author: 'alice@example.com' }, 'alice@example.com')).toBe(true);
    expect(isOwnComment({ author: 'bob@example.com' }, 'alice@example.com')).toBe(false);
    // No usable session identity never claims ownership.
    expect(isOwnComment({ author: '' }, '   ')).toBe(false);
    expect(isOwnComment({ author: '访客' }, '')).toBe(false);
  });

  it('hands the session identity to the panel and offers resolve/delete only there', () => {
    expect(EDITOR_SOURCE).toContain('collabSession?.displayName');
    expect(EDITOR_SOURCE).toContain('selfAuthor={collabSelfAuthor}');
    expect(EDITOR_SOURCE).toContain('collabSession?.deleteComment(commentId)');
    // Roots: resolve and delete sit behind the ownership check, reply does not.
    expect(COMMENT_THREADS_SOURCE).toContain('isOwnComment(thread.root, selfAuthor)');
    expect(COMMENT_THREADS_SOURCE).toContain('isOwnComment(reply, selfAuthor)');
    expect(COMMENT_THREADS_SOURCE).toContain('ondelete?.(thread.root.id)');
  });
});
/* --------------------------------------------------------------------------
 * N81 — filter lifecycle and the read-only mind map's data safety
 * ---------------------------------------------------------------------- */

describe('AppShell filter lifecycle (N81)', () => {
  it('clears the tag filter when a different vault is opened', async () => {
    // Only `listTree`/`listNotes` are reached by `setDbPath`; the rest of the
    // ExplorerApi surface is irrelevant to this rule.
    const store = new NotesStore({
      listTree: async () => [],
      listNotes: async () => ({ notes: [], next_cursor: null, has_more: false }),
    } as never);
    store.setFilterNoteIds([2, 3]);
    expect(store.filterActive).toBe(true);

    await store.setDbPath('/vault-b/index.db');

    expect(store.filterNoteIds).toBeNull();
    expect(store.filterActive).toBe(false);
  });

  it('drops the shell badge and allow-list when the vault bootstraps', () => {
    const body = APP_SHELL_SOURCE.split('async function bootstrapVault')[1].split(
      'async function ensureEditorHost',
    )[0];
    expect(body).toContain('tagFilterIds = null');
    expect(body).toContain('notes.setFilterNoteIds(null)');
  });

  it('clears a filter that excludes the note being opened', () => {
    const body = APP_SHELL_SOURCE.split('function clearFilterExcludingNote')[1].split(
      'async function restoreLastNote',
    )[0];
    // A jump from the graph / backlinks / search / palette to a note outside
    // the current allow-list clears the filter instead of leaving the editor
    // open beside a list that can never highlight it.
    expect(body).toContain('notes.filterNoteIds && !notes.filterNoteIds.has(noteId)');
    expect(body).toContain('tagFilterIds = null');
    expect(body).toContain('notes.setFilterNoteIds(null)');
    expect(body).toContain('当前笔记不在标签筛选结果中');
    // Both the "already open" early return and the freshly loaded note path
    // reconcile the filter.
    expect(body.match(/clearFilterExcludingNote\(noteId\)/g) ?? []).toHaveLength(2);
  });
});

describe('NoteList filtered empty state (N81)', () => {
  it('says how many loaded rows missed, and that more can be loaded', () => {
    expect(NOTE_LIST_SOURCE).toContain(
      '当前已加载 ${store.notes.length} 条无匹配，可加载更多',
    );
    // The wording only applies while the server still has pages; the load-more
    // entry stays rendered so the reader can continue.
    expect(NOTE_LIST_SOURCE).toContain('store.hasMore');
    expect(NOTE_LIST_SOURCE).toContain('加载更多');
    // The old hardcoded "no results" line must not be the only filtered state.
    expect(NOTE_LIST_SOURCE).toContain('没有匹配此标签的笔记');
  });
});

interface MapHarness {
  destroy: () => void;
}

const mountedMaps: MapHarness[] = [];

afterEach(() => {
  while (mountedMaps.length > 0) {
    mountedMaps.pop()?.destroy();
  }
  mindmapFake.FakeMindMap.instances.length = 0;
  document.body.innerHTML = '';
});

/**
 * Mount the real `MindMap.svelte` with the props the shell derives.
 *
 * `readonly` comes from the same `hasBodyBeyondHeadings` rule the shell uses,
 * and `onchange` is withheld exactly when that rule says read-only. `simple-
 * mind-map` is replaced by the fake above so the test can emit `data_change`
 * directly.
 */
async function mountMap(
  markdown: string,
  onchange: ((next: string) => void) | undefined,
): Promise<{ fake: InstanceType<typeof mindmapFake.FakeMindMap> }> {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(createElement(MindMap, {
    markdown, readonly: hasBodyBeyondHeadings(markdown), onchange,
  })));
  mountedMaps.push({
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  await vi.waitFor(() => {
    expect(target.querySelector('[data-status="ready"]')).not.toBeNull();
  });
  const fake = mindmapFake.FakeMindMap.instances.at(-1);
  if (!fake) throw new Error('MindMap did not construct the library');
  return { fake };
}

describe('AppShell read-only mind map data safety (N81)', () => {
  it('gives a body note a read-only map and no onchange', async () => {
    const markdown = '# 项目\n\n这是一段正文段落，导图无法表示。\n\n## 目标\n';
    const readonly = hasBodyBeyondHeadings(markdown);
    expect(readonly).toBe(true);

    let storedBody = markdown;
    const hostWriteback = vi.fn((next: string) => {
      storedBody = next;
    });
    const onchange = readonly ? undefined : hostWriteback;
    expect(onchange).toBeUndefined();

    const { fake } = await mountMap(markdown, onchange);
    expect(fake.options.readonly).toBe(true);

    // Even when the library emits an edit, the read-only map has no write-back
    // channel: the note's bytes must be untouched.
    fake.data = { data: { text: '被改掉的标题' }, children: [] };
    fake.emit('data_change');
    flushSync(() => {});

    expect(hostWriteback).not.toHaveBeenCalled();
    expect(storedBody).toBe(markdown);
  });

  it('still delivers edits for a pure-outline note (control case)', async () => {
    const markdown = '# 一\n## 二\n';
    const readonly = hasBodyBeyondHeadings(markdown);
    expect(readonly).toBe(false);

    const hostWriteback = vi.fn();
    const { fake } = await mountMap(markdown, readonly ? undefined : hostWriteback);
    expect(fake.options.readonly).toBe(false);

    // Changing the tree first keeps the emitted Markdown different from the
    // initial snapshot, so the `data_change` handler really runs.
    fake.data = { data: { text: '一改' }, children: [] };
    fake.emit('data_change');
    flushSync(() => {});

    expect(hostWriteback).toHaveBeenCalledTimes(1);
    expect(typeof hostWriteback.mock.calls[0]?.[0]).toBe('string');
  });
});

describe('AppShell history detail tab wiring', () => {
  it('adds the history tab last and lazily loads its panel', () => {
    expect(APP_SHELL_SOURCE).toContain("{ id: 'history', label: '历史' }");
    expect(APP_SHELL_SOURCE).toContain("await import('../history/HistoryPanel')");
    expect(APP_SHELL_SOURCE).not.toMatch(/from '\.\.\/history\//);
    expect(APP_SHELL_SOURCE).toContain('async function ensureHistoryPanel()');
    expect(APP_SHELL_SOURCE).toContain('HistoryPanelComponent={HistoryPanelComponent}');
    expect(APP_SHELL_SOURCE).toContain('onHistoryRolledBack={handleHistoryRolledBack}');
    const snippet = APP_SHELL_SOURCE.split('<HistoryPanelComponent')[1].split('/>')[0];
    expect(snippet).toContain('key={activeNote.node.id}');
    expect(snippet).toContain('noteUid={activeNote.node.uid}');
    expect(snippet).toContain('onRolledBack={onHistoryRolledBack}');
  });
});

describe('AppShell format toolbar slot and created-at row', () => {
  it('puts the format toolbar slot in the editor header left of the "…" menu', () => {
    const header = APP_SHELL_SOURCE.split('className="editor-header"')[1].split('</div>')[0];
    expect(header).toContain('className="editor-header-toolbar-slot"');
    expect(header.indexOf('editor-header-toolbar-slot')).toBeLessThan(
      header.indexOf('<EditorActionsMenu'),
    );
    expect(APP_SHELL_SOURCE).toContain('toolbarSlot={toolbarSlot}');
    expect(APP_SHELL_SOURCE).toContain('const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null)');
    // The bar styles are overridden inside the header slot (flush padding/no
    // extra bottom border) while the header keeps its single divider.
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.editor-header-toolbar-slot \.znote-toolbar\s/)).toContain(
      'border-bottom: 0',
    );
    // Hiding the middle column must not hide the editor header/toolbar.
    expect(APP_SHELL_SOURCE).not.toContain('.panes.writing');
    expect(APP_SHELL_SOURCE).not.toContain('.app-shell.writing');
    // Docked header stays one line: no wrap, slot shrinks with flex-basis 0.
    const headerRule = cssRuleBody(APP_SHELL_SOURCE, /\.editor-header\s/);
    expect(headerRule).toContain('flex-wrap: nowrap');
    const slotRule = cssRuleBody(APP_SHELL_SOURCE, /\.editor-header-toolbar-slot\s/);
    expect(slotRule).toMatch(/flex:\s*1 1 0/);
    // Floating bars are not width-capped to the slot.
    expect(
      cssRuleBody(APP_SHELL_SOURCE, /\.editor-header-toolbar-slot \.znote-toolbar-wrap\.floating\s/),
    ).toContain('max-width: none');
  });

  it('renders the CreatedAtField under the title row and writes through notes.setCreatedAt', () => {
    expect(APP_SHELL_SOURCE).toContain("import CreatedAtField from './CreatedAtField'");
    const snippet = APP_SHELL_SOURCE.split('<CreatedAtField')[1].split('/>')[0];
    expect(snippet).toContain('key={activeNote.node.id}');
    expect(snippet).toContain('value={activeNote.node.created_at}');
    expect(snippet).toContain('notes.setCreatedAt(activeNote.node.id, iso)');
    const titleIndex = APP_SHELL_SOURCE.indexOf('className="editor-title-row"');
    const createdIndex = APP_SHELL_SOURCE.indexOf('<CreatedAtField');
    const bodyIndex = APP_SHELL_SOURCE.indexOf('className="editor-body"');
    expect(createdIndex).toBeGreaterThan(titleIndex);
    expect(createdIndex).toBeLessThan(bodyIndex);
    // The created-at row stays visible when the middle column is hidden.
    expect(APP_SHELL_SOURCE).not.toContain('.panes.writing .created-at-field');
  });

  it('puts the folder pill, date, time and online status on one meta line in that order', () => {
    const metaOpen = APP_SHELL_SOURCE.indexOf('<div className="editor-meta-row">');
    expect(metaOpen).toBeGreaterThan(APP_SHELL_SOURCE.indexOf('className="editor-title-row"'));
    const metaClose = APP_SHELL_SOURCE.indexOf('</div>', metaOpen);
    expect(metaClose).toBeGreaterThan(metaOpen);
    const metaBlock = APP_SHELL_SOURCE.slice(metaOpen, metaClose);
    const folderIndex = metaBlock.indexOf('<EditorFolderPicker');
    const createdIndex = metaBlock.indexOf('<CreatedAtField');
    const saveIndex = metaBlock.indexOf('className="save-status"');
    const onlineIndex = metaBlock.indexOf('className="online-chip"');
    expect(folderIndex).toBeGreaterThan(-1);
    expect(createdIndex).toBeGreaterThan(folderIndex);
    expect(saveIndex).toBeGreaterThan(createdIndex);
    expect(onlineIndex).toBeGreaterThan(saveIndex);
    expect(metaBlock).toContain('{!sourceView && people && (');
    expect(metaBlock).not.toContain('save-banner');
    expect(metaClose).toBeLessThan(APP_SHELL_SOURCE.indexOf('className="editor-body"'));
    // The online status no longer sits in the title row.
    const titleBlock = APP_SHELL_SOURCE.slice(
      APP_SHELL_SOURCE.indexOf('className="editor-title-row"'),
      metaOpen,
    );
    expect(titleBlock).not.toContain('online-chip');
    // CSS: one nowrap flex line aligned to the reading column; the folder pill
    // is the only flexible item (ellipsizes first), date/time stay fixed, and
    // the online chip pins to the right edge of the same line.
    const rowRule = cssRuleBody(APP_SHELL_SOURCE, /\.editor-meta-row\s/);
    expect(rowRule).toContain('flex-wrap: nowrap');
    expect(rowRule).toContain('align-items: center');
    expect(rowRule).toContain('width: min(100%, var(--reading-width))');
    expect(rowRule).toContain('margin-inline: auto');
    const folderRule = cssRuleBody(APP_SHELL_SOURCE, /\.editor-meta-row \.editor-folder-bar\s/);
    expect(folderRule).toMatch(/flex:\s*0 1 auto/);
    expect(folderRule).toContain('min-width: 0');
    const fieldRule = cssRuleBody(APP_SHELL_SOURCE, /\.editor-meta-row \.created-at-field\s/);
    expect(fieldRule).toMatch(/flex:\s*0 0 auto/);
    const partsRule = cssRuleBody(APP_SHELL_SOURCE, /\.editor-meta-row \.created-at-parts\s/);
    expect(partsRule).toContain('flex-wrap: nowrap');
    expect(partsRule).toContain('white-space: nowrap');
    const onlineRule = cssRuleBody(APP_SHELL_SOURCE, /\.editor-meta-row \.online-chip\s/);
    expect(onlineRule).toMatch(/flex:\s*0 1 auto/);
    expect(onlineRule).toContain('min-width: 0');
    expect(onlineRule).toContain('margin-inline-start: auto');
  });

  it('scrolls the title and created-at rows together with the body inside one scroll container', () => {
    const headerIndex = APP_SHELL_SOURCE.indexOf('className="editor-header"');
    const scrollIndex = APP_SHELL_SOURCE.indexOf('className="editor-scroll"');
    const titleIndex = APP_SHELL_SOURCE.indexOf('className="editor-title-row"');
    const createdIndex = APP_SHELL_SOURCE.indexOf('<CreatedAtField');
    const bodyIndex = APP_SHELL_SOURCE.indexOf('className="editor-body"');
    expect(scrollIndex).toBeGreaterThan(headerIndex);
    expect(scrollIndex).toBeLessThan(titleIndex);
    expect(createdIndex).toBeLessThan(bodyIndex);
    // Keyed by the editor session so switching notes starts at the top again.
    expect(APP_SHELL_SOURCE.slice(scrollIndex - 60, scrollIndex + 60)).toContain('key={editorSessionKey}');
    expect(APP_SHELL_SOURCE.slice(bodyIndex - 60, bodyIndex + 20)).not.toContain('key={editorSessionKey}');
    const scrollRule = cssRuleBody(APP_SHELL_SOURCE, /\.editor-scroll\s/);
    expect(scrollRule).toContain('overflow-y: auto');
    expect(scrollRule).toContain('flex: 1 1 auto');
    expect(scrollRule).toContain('min-height: 0');
    expect(scrollRule).toContain('padding-inline: var(--writing-gutter)');
    expect(scrollRule).toContain('scrollbar-gutter: stable');
    const bodyRule = APP_SHELL_SOURCE.match(/\.editor-body\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(bodyRule).toContain('flex: 1 0 auto');
    expect(bodyRule).toContain('overflow: visible');
    expect(bodyRule).not.toContain('overflow: hidden');
  });
});

describe('desktop update prompt wiring', () => {
  it('mounts the shared update prompt and passes the store into the settings page', () => {
    expect(APP_SHELL_SOURCE).toContain('const updateStore = new UpdateStore();');
    expect(APP_SHELL_SOURCE).toContain('<UpdatePrompt store={updateStore} />');
    const settingsBranch = APP_SHELL_SOURCE.split('visitedTabs.settings && (')[1].split('</SettingsPage>')[0];
    expect(settingsBranch).toContain('updateStore={updateStore}');
    expect(settingsBranch).toContain('desktop={isTauriDesktop()}');
    // The scheduler only starts inside a Tauri window; browser builds skip it.
    const mount = APP_SHELL_SOURCE.split('function mount() {')[1].split('void bootstrapVault(null);')[0];
    expect(mount).toContain('if (isTauriDesktop()) {');
    expect(mount).toContain('updateScheduler = createUpdateScheduler({');
  });
});
