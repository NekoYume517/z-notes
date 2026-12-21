/**
 * Regression contracts for multi-device sync / presence performance.
 *
 * These paths used to re-render the whole AppShell (and with it the editor,
 * outline and explorer) for every remote presence frame, note-text ack and
 * vault status event. The tests pin the guards that keep those high-frequency
 * events cheap.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) throw new Error(`Could not locate ${relativePath}`);
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const SHELL = readSource('src/lib/features/shell/AppShell.tsx');
const EDITOR = readSource('src/lib/features/editor/Editor.tsx');
const EXPLORER = readSource('src/lib/features/explorer/ExplorerTree.tsx');
const RUST_SYNC = readSource('src-tauri/src/commands/vault_sync.rs');

describe('multi-device sync and presence performance contracts', () => {
  it('handles note-text events without refetching the tree/list or publishing the shell', () => {
    const handler = SHELL.split('async function handleVaultChanged')[1].split(
      "if (payload.reason === 'attachments')",
    )[0];
    expect(handler).toContain("if (payload.reason === 'note-text')");
    expect(handler).toContain('requestRemoteDocUpdate(');
    expect(handler).not.toContain('refreshTree');
    expect(handler).not.toContain('reloadNotes');
    expect(handler).not.toContain('publish()');
  });

  it('serialises and coalesces overlapping remote document folds', () => {
    expect(SHELL).toContain('let remoteDocBusy = false;');
    expect(SHELL).toContain('let remoteDocQueued: SyncDocUpdatePayload | null = null;');
    expect(SHELL).toContain('function requestRemoteDocUpdate(payload: SyncDocUpdatePayload): void');
    expect(SHELL).toContain('function queueVaultChanged(payload: VaultChangedPayload): void');
    expect(SHELL).toContain('queueVaultChanged(event.payload)');
    expect(SHELL).toContain('requestRemoteDocUpdate(event.payload)');
    const queue = SHELL.split('function requestRemoteDocUpdate')[1].split(
      'async function handleRemoteDocUpdate',
    )[0];
    expect(queue).toContain('if (remoteDocBusy)');
    expect(queue).toContain('remoteDocQueued = payload;');
    expect(queue).toContain('void handleRemoteDocUpdate(payload).finally(');
  });

  it('does not publish the shell for cursor-only presence frames or unchanged rosters', () => {
    const onPresence = SHELL.split('function onPresence(')[1].split('\n  }')[0];
    expect(onPresence).toContain('if (samePeople(collaborators, people)) return;');
    expect(onPresence).toContain('collaborators = people;');
    expect(onPresence).toContain('publish();');

    const notePresence = SHELL.split('notePresenceUnsubscribe = session.subscribe(')[1].split(
      '});',
    )[0];
    expect(notePresence).toContain('sameNotePresencePeers(notePresencePeers, next)');
    expect(notePresence).toContain('return;');

    expect(EDITOR).toContain('let lastPresenceRoster = \'\';');
    const snapshot = EDITOR.split('function applyCollabSnapshot')[1].split('\n  }')[0];
    expect(snapshot).toContain('if (rosterKey !== lastPresenceRoster)');
    expect(snapshot).toContain('onpresence?.(roster);');
  });

  it('only publishes on UI-relevant live status / legacy sync status changes', () => {
    const liveListener = SHELL.split("listen<VaultLiveStatusDto>('vault:sync-status'")[1].split(
      '})\n      .then',
    )[0];
    expect(liveListener).toContain('previous.phase !== event.payload.phase');
    expect(liveListener).toContain('previous.connected !== event.payload.connected');
    expect(liveListener).toContain('if (changed) publish();');

    const syncStatus = SHELL.split('function handleSyncStatus')[1].split('\n  }')[0];
    expect(syncStatus).toContain('previous.phase !== next.phase');
    expect(syncStatus).toContain('if (statusChanged) publish();');

    // Rust also suppresses duplicate status frames (acks used to emit one per
    // note-text save).
    const rustPhase = RUST_SYNC.split('fn set_live_phase(')[1].split('fn mark_live_connected')[0];
    expect(rustPhase).toContain('let changed =');
    expect(rustPhase).toContain('if changed {');
  });

  it('does not publish the shell when a preference sync check finds no changes', () => {
    const sync = SHELL.split('async function syncPreferencesFromBackend')[1].split(
      'function syncPreferencesToBackend',
    )[0];
    expect(sync).toContain('const changed = applyRemotePreferences(');
    expect(sync).toContain('if (changed) {');
    expect(sync).toContain('preferencesRevision += 1;');
  });

  it('memoizes the explorer with stable callbacks so unrelated publishes skip it', () => {
    expect(EXPLORER).toContain('export default memo(ExplorerTree)');
    const jsx = SHELL.slice(
      SHELL.indexOf('<ExplorerTree'),
      SHELL.indexOf('/>', SHELL.indexOf('<ExplorerTree')),
    );
    expect(jsx).toContain('onfolder={explorerOnFolder}');
    expect(jsx).toContain('oncreate={explorerOnCreate}');
    expect(jsx).toContain('onselectnote={explorerOnSelectNote}');
    expect(jsx).toContain('onimport={explorerOnImport}');
    expect(jsx).toContain('onexport={explorerOnExport}');
    expect(SHELL).toContain('function explorerOnFolder(id: number): void');
    expect(SHELL).toContain('function explorerOnSelectNote(id: number): void');
  });
});

describe('local typing and remote fold render budget', () => {
  it('does not publish the whole shell for every keystroke', () => {
    const change = SHELL.split('function handleEditorChange')[1].split(
      'function handleSourceDocChange',
    )[0];
    // `onchange` only fires for changed documents, so identity replaces the
    // O(document) equality scan and typing publishes only doc-derived panels.
    expect(change).toContain('const same = currentDoc === doc;');
    expect(change).not.toContain('.eq(doc)');
    expect(change).not.toContain('currentDoc = doc;\n    publish();');
    expect(change).toContain('scheduleDocDerivedPublish()');
    expect(SHELL).toContain('const DOC_DERIVED_PUBLISH_MS = 120;');
    expect(SHELL).toContain('function scheduleDocDerivedPublish(): void');
    expect(SHELL).toContain('if (detailCollapsed) return;');
    expect(SHELL).toContain('cancelDocDerivedPublish();');
    // Source-mode mirroring avoids the same structural comparison per parse.
    const source = SHELL.split('function handleSourceDraftChange')[1].split(
      'function handleSourceModeChange',
    )[0];
    expect(source).toContain('if (currentDoc !== doc) currentDoc = doc;');
    expect(source).not.toContain('.eq(doc)');
  });

  it('publishes save-state changes only when the visible UI changes', () => {
    const save = SHELL.split('function handleSaveState')[1].split(
      'function createAutosaveFor',
    )[0];
    expect(save).toContain('const previousUiKey = saveStateUiKey(saveState);');
    expect(save).toContain('if (saveStateUiKey(next) !== previousUiKey) publish();');
    expect(save).not.toContain('saveState = next;\n    publish();');
    // The saved transition side effects must stay intact.
    expect(save).toContain('notes.patchSavedNote(showedNoteId, next.version)');
    expect(save).toContain("new CustomEvent('znotes:note-saved'");
    expect(save).toContain('void vaultSyncApi.pushLocal()');
  });

  it('folds remote updates without publishing (or double-publishing) the shell', () => {
    const fold = SHELL.split('function foldMarkdownIntoEditor')[1].split(
      'let remoteDocBusy',
    )[0];
    expect(fold).toContain('const previousDoc = currentDoc;');
    expect(fold).toContain('if (previousDoc === null) publish();');
    expect(fold).toContain('else scheduleDocDerivedPublish();');
    expect(fold).not.toContain('hugePlaceholderDoc = false;\n      publish();');
    const temp = SHELL.split('async function applyTempShareRemote')[1].split(
      '/** Create + persist a temporary share',
    )[0];
    expect(temp).toContain('if (foldMarkdownIntoEditor(markdown)) {');
    expect(temp).not.toContain('autosave?.change();\n        publish();');
  });

  it('keeps the editor asset resolver live so token refreshes reach retries', () => {
    expect(EDITOR).toContain('let currentResolveAssetUrl = resolveAssetUrl;');
    expect(EDITOR).toContain('currentResolveAssetUrl = next.resolveAssetUrl;');
    expect(EDITOR).toContain('currentResolveAssetUrl ? currentResolveAssetUrl(href) : localAssetResolver(href)');
  });
});
