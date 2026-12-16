import {
  Fragment,
  useId,
  useState,
  useLayoutEffect,
  useReducer,
  useMemo,
  useRef,
  type CSSProperties,
  type KeyboardEvent as ReactKey,
} from 'react';
import { useStore } from '../../stores/externalStore';
import Glyph from '../../design/Glyph';
import './AppShell.css';
// Editor header overflow menu + the reading-column width grips (N97). Both
// are small standalone components so their interaction can be unit-tested
// without booting the whole Tauri shell.
import EditorActionsMenu from './EditorActionsMenu';
import CreatedAtField from './CreatedAtField';
import ReadingWidthHandles from './ReadingWidthHandles';
import {
  readReadingPreferences,
  readingStorage,
  writeReadingFullWidth,
  writeReadingWidth,
} from './readingWidth';
import {
  COLLAB_IDENTITY_CHECK_MS,
  collabRoomFor,
  shareEntryAvailability,
  CLOSE_PAUSED_PROMPT,
  type CloseChoice,
  CLOSE_PAUSED_ACTIONS,
  type CloseChoiceHandlers,
  resolveCloseChoice,
  type SaveFailureKind,
  saveFailureKind,
  saveFailureMessage,
  PERMANENT_SAVE_PROMPT,
  PERMANENT_CLOSE_PROMPT,
  ABANDON_SAVE_ACTIONS,
  ABANDON_SAVE_CONFIRM_PROMPT,
  confirmAbandonSave,
} from './sessionGuards';
export * from './sessionGuards';
import type { EditorHandle } from '../editor/host';
import type { Node as PMNode } from 'prosemirror-model';

import WorkspaceNav, { type WorkspaceTab } from './WorkspaceNav';
import AvatarStack from '../../components/AvatarStack';
import { Splitter } from './PaneControls';
function motionDuration() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 220;
}
import { WorkspaceNavigation } from './navigation';
import WorkspaceHome from './WorkspaceHome';
import { LayoutStore, LIST_MIN_WIDTH } from '../../stores/layout';
import { NotesStore } from '../../stores/notes';
import ExplorerTree from '../explorer/ExplorerTree';
import TrashPanel from '../trash/TrashPanel';
import { createTrashApi } from '../trash/trashApi';
import { installCommandPalette, type PaletteController } from '../palette';
import TransferDialog from '../export/TransferDialog';
import type { TransferKind } from '../export/transfer';
import { openExternal } from './openExternal';
import { CommandRegistry, createDefaultCommands } from '../../commands/registry';
import {
  AutosaveConflictError,
  CONFLICT_ACTIONS,
  CONFLICT_PROMPT,
  createAutosave,
  createTauriAutosaveBackend,
  initialSaveState,
  type Autosave,
  type AutosaveBackend,
  type SaveState,
} from '../editor/autosave';
import { getCurrentWindow, type CloseRequestedEvent } from '@tauri-apps/api/window';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { commands } from '../../ipc/bindings';
import type { FlushResult } from '../editor/autosave';
import type { NodeDto, NoteDto, SearchHitDto, SyncStatusDto } from '../../ipc/bindings';
// Account and background sync stay active independently of settings.
import { AccountSync } from '../sync/accountSync';
import { syncApi } from '../sync/syncApi';
import CreateNote from '../notetypes/CreateNote';
// N85: the share entry and the doc-id rule it needs. The panel itself keeps
// all server I/O; the shell only decides whether the entry is usable.
import { ShareButton } from '../share/SharePanel';
import { docIdForNote } from '../share/shareModel';
import type { PublishNoteResult } from '../share/shareModel';
// N86: the editor joins a collaboration room for the open note. The shell
// resolves the host-supplied identity (server, access token, role, display
// name) and builds the room descriptor; the editor owns the socket and all
// cursor rendering.
import type { CollabRoomConfig } from '../collab/collabSession';
// N63: rebuild the block tree (parent_block_id + sort) before spelling the
// blocks as Markdown. The previous flat join emitted every top-level block
// first and pushed all children to the end of the note.
import { blocksToMarkdown as markdownFromBlocks } from '../editor/blocks';
import { classifyDoc, measureDoc, type DocSize, type LargeDocLevel } from '../editor/large-doc';
// N71: settings page (account, devices, storage, editing, about) and the
// persisted editor timings it controls.
import SettingsPage from '../settings/SettingsPage';
import { SettingsStore } from '../../stores/settings';

const TAB_LABELS: Record<WorkspaceTab, string> = {
  home: '首页',
  browse: '浏览',
  search: '搜索',
  trash: '回收站',
  settings: '设置',
};
function isContentTab(tab: WorkspaceTab): boolean {
  return tab === 'home' || tab === 'browse' || tab === 'search';
}
type EditorHostModule = typeof import('../editor/host');
// Type-only derivations keep the shell free of static source/outline imports
// (the lazy-entry tests treat even a type import as a coupling).
type OutlineItem = ReturnType<EditorHostModule['outlineOf']>[number];
type WordCount = ReturnType<EditorHostModule['countDocument']>;
type DetailTab = 'outline' | 'backlinks' | 'tags';
const DETAIL_STORAGE_KEY = 'znotes.layout.detail';
/** Below this viewport width the detail drawer starts collapsed. */
const DETAIL_TABS: ReadonlyArray<{ id: DetailTab; label: string }> = [
  { id: 'outline', label: '大纲' },
  { id: 'backlinks', label: '反链' },
  { id: 'tags', label: '标签' },
];

interface DetailPreference {
  collapsed: boolean;
}

function readDetailPreference(): DetailPreference | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(DETAIL_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const collapsed = (parsed as Record<string, unknown>).collapsed;
    return typeof collapsed === 'boolean' ? { collapsed } : null;
  } catch {
    return null;
  }
}

function writeDetailPreference(collapsed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DETAIL_STORAGE_KEY, JSON.stringify({ collapsed }));
  } catch {
    // Storage may be unavailable; the in-memory state still applies.
  }
}

const EMPTY_COUNT: WordCount = {
  characters: 0,
  words: 0,
  cjkCharacters: 0,
  latinWords: 0,
  codeCharacters: 0,
  codeWords: 0,
};

function createWorkspace(shellId: string, publish: () => void) {
  const layout = new LayoutStore();
  const navigation = new WorkspaceNavigation(layout);
  const notes = new NotesStore();
  const settings = new SettingsStore();
  const trashApi = createTrashApi(commands);
  const detailId = `${shellId}-detail`;
  // N97: reading-column width preference. Resolved once at startup; corrupt
  // values fall back to the 720px default (see readingWidth.ts).
  const readingStore = readingStorage();
  const readingPreferences = readReadingPreferences(readingStore);
  let initState: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
  let initError = '',
    vaultPath = '',
    vaultPathInput = '',
    initGeneration = 0;
  let activeTab: WorkspaceTab = 'home';
  /** Per-tab editor sheet visibility: each full-page tab remembers whether
      its right-side editor is open, so switching tabs and back resumes it. */
  const editorOpenTabs: Record<'home' | 'browse' | 'search', boolean> = {
    home: false,
    browse: false,
    search: false,
  };
  function editorOpenFor(tab: WorkspaceTab): boolean {
    if (tab === 'home') return editorOpenTabs.home;
    if (tab === 'browse') return editorOpenTabs.browse;
    if (tab === 'search') return editorOpenTabs.search;
    return false;
  }
  /** Last content tab left for Trash/Settings, used to restore editor focus. */
  let lastEditorTab: WorkspaceTab | null = null;
  const visitedTabs = { search: false, trash: false, settings: false };
  let notice: string | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let sourceDraftMissingWarned = false;
  let editorHost: EditorHostModule | null = null;
  let EditorComponent: EditorHostModule['Editor'] | null = null;
  let SourceModeComponent: typeof import('../editor/source/SourceMode').default | null = null;
  let OutlinePanelComponent: typeof import('../editor/outline/OutlinePanel').default | null = null;
  let WordCountComponent: typeof import('../editor/outline/WordCount').default | null = null;
  let SearchPanelComponent: typeof import('../search/SearchPanel').default | null = null;
  let BacklinksPanelComponent: typeof import('../links/BacklinksPanel').default | null = null;
  let TagsPanelComponent: typeof import('../tags/TagsPanel').default | null = null;
  let editorRef: EditorHandle | null = null;
  const bindEditor = (ref: EditorHandle | null) => {
    editorRef = ref;
  };
  let sourceModeRef: import('../editor/source/SourceMode').SourceHandle | null = null;
  const bindSource = (ref: typeof sourceModeRef) => {
    sourceModeRef = ref;
  };
  let detailCollapsed = readDetailPreference()?.collapsed ?? true;
  let detailTab: DetailTab = 'outline';
  // N97: reading column width (px) and full-width mode, plus the note id whose
  // controlled share dialog is open in the editor header menu.
  let readingWidth = readingPreferences.width;
  let readingFullWidth = readingPreferences.fullWidth;
  let shareOpenNoteId: number | null = null;
  let tagFilterIds: number[] | null = null;
  let currentDoc: PMNode | null = null,
    showedNoteId: number | null = null,
    noteDir: string | null = null;
  let noteDirReady = false;
  let editorSessionKey = 0,
    editorKey = 0,
    sourceView = false;
  let docSize: DocSize = { bytes: 0, lines: 0 };
  let largeDocLevel: LargeDocLevel = 'none',
    largeDocMarkdown = '',
    hugePlaceholderDoc = false;
  let openedDoc: PMNode | null = null,
    openedMarkdown = '',
    lazyError: string | null = null;
  let documentGeneration = 0,
    autosave: Autosave | null = null,
    saveState: SaveState = initialSaveState();
  let closeDialog: { reason: 'conflict' | 'error'; resolve: (choice: CloseChoice) => void } | null = null;
  let lastSaveFailureKind: SaveFailureKind | null = null;
  let abandonDialog = false;
  const closeDialogTitleId = `${shellId}-close-title`;
  const abandonDialogTitleId = `${shellId}-abandon-title`;
  function tick() {
    publish();
    return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function setNotice(message: string | null): void {
    if (noticeTimer !== undefined) {
      clearTimeout(noticeTimer);
      noticeTimer = undefined;
    }
    notice = message;
    publish();
    if (message !== null) {
      noticeTimer = setTimeout(() => {
        notice = null;
        noticeTimer = undefined;
        publish();
      }, 7000);
    }
  }

  /**
   * Tell the user that a save was skipped because the source view has not
   * produced its draft yet (N59). The placeholder document must never be
   * serialized: for a >5 MB note it is empty.
   */
  function warnSourceDraftMissing(): void {
    if (sourceDraftMissingWarned) return;
    sourceDraftMissingWarned = true;
    setNotice('源码视图尚未就绪，已暂停保存；笔记原文未被覆盖。');
  }

  /* ---------------------------------------------------------------------- */
  /* Vault bootstrap                                                        */
  /* ---------------------------------------------------------------------- */

  async function bootstrapVault(path: string | null): Promise<void> {
    const generation = (initGeneration += 1);
    // A vault switch invalidates the tag cross-filter: its ids belong to the
    // previous index, so the badge and the narrowed list must not survive.
    tagFilterIds = null;
    notes.setFilterNoteIds(null);
    initState = 'loading';
    initError = '';
    publish();
    try {
      const envelope = await commands.openVault(path);
      if (generation !== initGeneration) return;
      if (envelope.status === 'error') {
        initState = 'error';
        initError = envelope.error.message;
        return;
      }
      const info = envelope.data;
      vaultPath = info.vault_path;
      vaultPathInput = info.vault_path;
      await notes.setDbPath(info.db_path);
      if (generation !== initGeneration) return;
      initState = 'ready';
      publish();
      await accountSync.signedIn();
      // Startup always lands on the full-page welcome Home tab; notes open in
      // the slide-in editor sheet only after the user clicks one.
    } catch (error) {
      if (generation !== initGeneration) return;
      initState = 'error';
      initError = errorMessage(error);
    } finally {
      publish();
    }
  }
  async function ensureEditorHost(): Promise<boolean> {
    if (editorHost) return true;
    try {
      const module = await import('../editor/host');
      editorHost = module;
      EditorComponent = module.Editor;
      return true;
    } catch (error) {
      lazyError = `编辑器加载失败：${errorMessage(error)}`;
      return false;
    } finally {
      publish();
    }
  }
  async function ensureEditorPanels(): Promise<void> {
    if (!SourceModeComponent) {
      try {
        const sourceLazy = await import('../editor/source/lazy');
        SourceModeComponent = (await sourceLazy.loadSourceMode()).default;
      } catch (error) {
        lazyError = `源码模式加载失败：${errorMessage(error)}`;
      }
      publish();
    }
    if (!OutlinePanelComponent || !WordCountComponent) {
      try {
        const outlineLazy = await import('../editor/outline/lazy');
        const [outline, word] = await Promise.all([
          outlineLazy.loadOutlinePanel(),
          outlineLazy.loadWordCount(),
        ]);
        OutlinePanelComponent = outline.default;
        WordCountComponent = word.default;
      } catch (error) {
        lazyError = `大纲面板加载失败：${errorMessage(error)}`;
      }
      publish();
    }
  }

  /** N23: the search panel is its own lazy chunk. */
  async function ensureSearchPanel(): Promise<void> {
    if (SearchPanelComponent) return;
    try {
      const module = await import('../search/SearchPanel');
      SearchPanelComponent = module.default;
    } catch (error) {
      lazyError = `搜索面板加载失败：${errorMessage(error)}`;
    }
    publish();
  }

  /* N75: the detail drawer's panels and the mind map are separate chunks. */

  async function ensureBacklinksPanel(): Promise<void> {
    if (BacklinksPanelComponent) return;
    try {
      const module = await import('../links/BacklinksPanel');
      BacklinksPanelComponent = module.default;
    } catch (error) {
      lazyError = `反向链接面板加载失败：${errorMessage(error)}`;
    }
    publish();
  }

  async function ensureTagsPanel(): Promise<void> {
    if (TagsPanelComponent) return;
    try {
      const module = await import('../tags/TagsPanel');
      TagsPanelComponent = module.default;
    } catch (error) {
      lazyError = `标签面板加载失败：${errorMessage(error)}`;
    }
    publish();
  }

  /* ---------------------------------------------------------------------- */
  /* Detail drawer (N75)                                                     */
  /* ---------------------------------------------------------------------- */  /* ---------------------------------------------------------------------- */
  /* Detail drawer + mind map (N75)                                         */
  /* ---------------------------------------------------------------------- */

  /** Load whatever the drawer currently shows; called when it opens. */
  function ensureDetailPanel(): void {
    if (detailTab === 'outline') {
      void ensureEditorPanels();
    } else if (detailTab === 'backlinks') {
      void ensureBacklinksPanel();
    } else {
      void ensureTagsPanel();
    }
  }

  function setDetailCollapsed(collapsed: boolean): void {
    detailCollapsed = collapsed;
    writeDetailPreference(collapsed);
    if (!collapsed) ensureDetailPanel();
    publish();
  }

  function toggleDetail(): void {
    setDetailCollapsed(!detailCollapsed);
  }

  /* N97: reading-column width. The drag already previewed the value on the
     column element, so this only commits state + localStorage once. */
  function commitReadingWidth(width: number): void {
    readingWidth = width;
    writeReadingWidth(readingStore, width);
    publish();
  }

  function toggleReadingFullWidth(): void {
    readingFullWidth = !readingFullWidth;
    writeReadingFullWidth(readingStore, readingFullWidth);
    publish();
  }

  function selectDetailTab(tab: DetailTab): void {
    detailTab = tab;
    publish();
    if (detailTab === 'backlinks') void ensureBacklinksPanel();
    else if (detailTab === 'tags') void ensureTagsPanel();
    else void ensureEditorPanels();
  }

  /** Roving-tabindex keyboard model for the tablist. */
  function handleDetailTabKeydown(event: KeyboardEvent): void {
    const current = DETAIL_TABS.findIndex((tab) => tab.id === detailTab);
    let next = current;
    if (event.key === 'ArrowRight') next = (current + 1) % DETAIL_TABS.length;
    else if (event.key === 'ArrowLeft') next = (current - 1 + DETAIL_TABS.length) % DETAIL_TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = DETAIL_TABS.length - 1;
    else return;
    event.preventDefault();
    const target = DETAIL_TABS[next];
    if (!target) return;
    selectDetailTab(target.id);
    const button = document.getElementById(`${detailId}-tab-${target.id}`);
    button?.focus();
  }

  function handleTagFilter(ids: number[], active = false): void {
    // The cross-filter returns every note in the vault for an empty selection,
    // so "cleared" is not simply `ids.length === 0`. Treat a result that covers
    // the whole note set (or an empty list) as "no filter": the badge
    // disappears and the list is no longer narrowed.
    const noteIds = notes.tree
      .filter((entry) => entry.node.node_type === 'note')
      .map((entry) => entry.node.id);
    const idSet = new Set(ids);
    const coversEverything = ids.length === noteIds.length && noteIds.every((id) => idSet.has(id));
    const next = active ? ids : ids.length === 0 || coversEverything ? null : ids;
    tagFilterIds = next;
    if (active && !ids.length) notes.filterNoteIds = new Set();
    else notes.setFilterNoteIds(next);
    publish();
  }

  /* ---------------------------------------------------------------------- */
  /* Autosave                                                               */
  /* ---------------------------------------------------------------------- */

  function handleSaveState(next: SaveState): void {
    const wasSaved = saveState.status === 'saved';
    saveState = next;
    publish();
    if (next.status === 'saved' && !wasSaved) {
      // Keep the list summary (updated-at ordering) in step with the save;
      // `mtime` is the note's `updated_at` stamp.
      if (showedNoteId !== null && next.version) {
        notes.patchSavedNote(showedNoteId, next.version);
      }
      // N83 write path: a successful save is a local edit that must enter the
      // sync outbox. Fire-and-forget: a sync hiccup (no session configured, a
      // queue write error) must never turn a successful save into a failure.
      if (showedNoteId !== null && typeof autosave?.lastSavedContent === 'string') {
        void syncApi.enqueueLocal(showedNoteId, autosave.lastSavedContent).catch(() => {
          /* queueing is best-effort; the note is already durable on disk */
        });
      }
    }
  }

  function createAutosaveFor(note: NoteDto): void {
    autosave?.dispose();
    autosave = null;
    lastSaveFailureKind = null;
    const path = notes.dbPath;
    if (!path) {
      saveState = initialSaveState();
      return;
    }
    const noteId = note.node.id;
    const noteMarkdown = markdownFromBlocks(note.blocks);
    // A missing source draft is recovered into this text. It never falls back
    // to `currentDoc`: for a >5 MB note that document is an empty placeholder,
    // and serializing it would overwrite the whole body (N59).
    let controller: Autosave | null = null;
    const baseBackend = createTauriAutosaveBackend(path, noteId);
    // N64: the stock adapter keeps only the coarse `message` ("database
    // error") and drops `detail`, which is exactly where the cause (disk full,
    // os error 5/28, read-only database) lives. Classify here while the whole
    // AppError is still in hand, then hand the controller the same error
    // contract it expects.
    const backend: AutosaveBackend = {
      writeDraft: (content, baseVersion) => baseBackend.writeDraft(content, baseVersion),
      deleteDraft: () => baseBackend.deleteDraft(),
      async save(content, expectedVersion) {
        let envelope: Awaited<ReturnType<typeof commands.writeNote>>;
        try {
          envelope = await commands.writeNote(path, noteId, content, expectedVersion);
        } catch (error) {
          // No envelope (the IPC bridge itself failed): that is not evidence of
          // a full disk, so keep the retry behaviour.
          lastSaveFailureKind = null;
          throw error;
        }
        if (envelope.status === 'ok') {
          lastSaveFailureKind = null;
          return { version: envelope.data.mtime };
        }
        const failure = envelope.error;
        if (failure.code === 'CONFLICT') {
          lastSaveFailureKind = null;
          // Same mapping as `createTauriAutosaveBackend`: the controller must
          // recognize a conflict (with the remote stamp), not a generic error.
          throw new AutosaveConflictError(failure.message, failure.detail ?? null);
        }
        const text = saveFailureMessage(failure.message, failure.detail);
        lastSaveFailureKind = saveFailureKind(text);
        throw new Error(text);
      },
    };
    const created = createAutosave({
      backend,
      version: note.node.updated_at,
      // The baseline the source-mode draft is compared against: a draft that
      // differs from the text on disk is a change even when it parses to the
      // same document (blank lines, `*` vs `-`, table alignment).
      initialContent: noteMarkdown,
      // N71: the user-adjustable timings; the effect below keeps a controller
      // created before the settings page was opened in step too.
      debounceMs: settings.autosaveDelayMs,
      snapshotMs: settings.snapshotIntervalMs,
      getContent: () => {
        // While the source view is open its raw text is authoritative: it is
        // what the user sees, including keystrokes newer than the debounced
        // preview document.
        if (sourceView) {
          const draft = sourceModeRef?.currentMarkdown?.();
          if (typeof draft === 'string') return draft;
          // Source mode was requested (a huge note auto-opens in it) but the
          // chunk has not produced a draft yet, or failed to load. Returning
          // the placeholder document here would save an empty/short body over
          // the multi-megabyte original, so the save is refused and the user
          // is told. The renderer also shows a read-only placeholder instead
          // of the editable fallback.
          warnSourceDraftMissing();
          return controller?.lastSavedContent ?? noteMarkdown;
        }
        if (hugePlaceholderDoc) {
          // The source view was left without producing a document (implicit
          // note switch/close) and `currentDoc` is still the empty placeholder
          // for a >5 MB note. Refuse to serialize it (N59).
          return controller?.lastSavedContent ?? noteMarkdown;
        }
        if (!editorHost || !currentDoc) return '';
        // An unedited document is written back byte-for-byte (N73). Serializing
        // it would produce the canonical spelling (list markers, blank lines,
        // table alignment) and silently rewrite a note the user never touched —
        // including a pending save that outlives a source view the user opened
        // and left without changes.
        if (currentDoc === openedDoc) return openedMarkdown;
        return editorHost.editorDocToMarkdown(currentDoc).markdown;
      },
      onState: handleSaveState,
      reload: async () => {
        const reloaded = await notes.openNote(noteId);
        if (!reloaded) return null;
        await loadNoteDocument(reloaded, { recreateAutosave: false });
        return {
          version: reloaded.node.updated_at,
          content: markdownFromBlocks(reloaded.blocks),
        };
      },
    });
    controller = created;
    autosave = created;
    saveState = created.state;
  }

  /**
   * Save a dirty source draft while its raw text is still authoritative.
   *
   * The exit path parses the source back into a document, and that parse
   * discards blank-line / delimiter / alignment differences. The draft is
   * therefore written *before* the session closes. Returns `false` when the
   * save could not land (conflict or error), so an exit path can keep the
   * session open instead of losing the text to the re-serialization.
   */
  async function saveSourceDraftBeforeExit(): Promise<boolean> {
    if (!sourceView) return true;
    const controller = autosave;
    const draft = sourceModeRef?.currentMarkdown?.();
    if (!controller) return true;
    if (typeof draft !== 'string') {
      // The source chunk has not mounted its editor yet, or failed to load.
      // There is no raw draft to save, and the editable fallback is replaced
      // by a read-only placeholder (and `getContent` refuses to serialize the
      // placeholder), so nothing can overwrite the original body. Tell the
      // user once instead of blocking navigation on a broken chunk.
      warnSourceDraftMissing();
      return true;
    }
    // Nothing was typed in source mode: the entered text IS the stored body
    // (the host passes the original bytes on the first entry), so there is no
    // draft to write. Skipping the save here keeps "look at the source, change
    // nothing, leave" byte-identical instead of writing a normalized spelling
    // (N73).
    if (sourceModeRef?.sourceDirty?.() === false) return true;
    if (draft === controller.lastSavedContent) return true;
    controller.change();
    await controller.flush();
    if (saveState.status === 'conflict' || saveState.status === 'error') {
      setNotice('当前笔记尚未保存，请先处理保存冲突或重试，再离开源码模式。');
      return false;
    }
    return true;
  }

  /**
   * Leave source mode through its own session, so text typed there is parsed
   * back into the shared document before anything flushes or switches note.
   *
   * Returns `false` when the draft could not be saved; the caller must then
   * abort the navigation and leave the user in the source view.
   */
  async function exitSourceModeIfNeeded(): Promise<boolean> {
    if (!sourceView) return true;
    if (!(await saveSourceDraftBeforeExit())) return false;
    sourceModeRef?.exitSourceNow?.();
    await tick();
    return true;
  }

  /**
   * Synchronous variant for `beforeunload` and unmount, which cannot await.
   *
   * The flush is kicked off, not awaited; the crash snapshot already covers
   * the gap. Leaving still happens synchronously so the session's parse can
   * update `currentDoc` before the page goes away.
   */
  function flushSourceDraftBeforeExit(): void {
    if (!sourceView) return;
    const controller = autosave;
    const draft = sourceModeRef?.currentMarkdown?.();
    // An untouched source session has nothing to flush (N73); `undefined`
    // (older host/mock) keeps the previous best-effort behaviour.
    const dirty = sourceModeRef?.sourceDirty?.();
    if (controller && dirty !== false && typeof draft === 'string' && draft !== controller.lastSavedContent) {
      controller.change();
      void controller.flush();
    }
    sourceModeRef?.exitSourceNow?.();
  }

  /**
   * Ask the user how to resolve a paused close/switch through the in-app
   * dialog. Awaiting this while the dialog is open keeps a window close
   * (Tauri `onCloseRequested`) or a note switch on hold instead of dropping
   * the edits.
   */
  function askCloseChoice(reason: 'conflict' | 'error'): Promise<CloseChoice> {
    return new Promise((resolve) => {
      closeDialog = { reason, resolve };
      publish();
    });
  }

  /** Settle the open dialog (button press / Escape). */
  function settleCloseChoice(choice: CloseChoice): void {
    const pending = closeDialog;
    closeDialog = null;
    publish();
    pending?.resolve(choice);
  }

  /** Adapt the live controller to the choice handler, keyed on the paused kind. */
  function closeChoiceHandlers(controller: Autosave, reason: 'conflict' | 'error'): CloseChoiceHandlers {
    return {
      async keepAndSave() {
        if (reason === 'conflict') await controller.keepLocal();
        else await controller.retry();
        // The following flush() reports whatever the state is now, so a retry
        // that slides into another conflict still refuses to close.
      },
      async discard() {
        // Conflict: reload the note / delete the draft so the pending local
        // copy is gone. Error: there is nothing to write, so abandoning simply
        // means not saving (the crash snapshot stays recoverable).
        if (reason === 'conflict') await controller.discardLocal();
      },
      flush: () => controller.flush(),
    };
  }

  /**
   * Label for a close-guard choice.
   *
   * A failed save is not a conflict: "保留本地并保存" would promise a save that
   * keeps failing. The error wording says what actually happens — retry, or
   * discard and close — while the conflict wording stays unchanged (N77).
   */
  function closeActionLabel(choice: CloseChoice): string {
    if (closeDialog?.reason === 'error') {
      if (choice === 'keep-local') return '重试保存';
      if (choice === 'discard-local') return '放弃更改并关闭';
    }
    return CLOSE_PAUSED_ACTIONS.find((action) => action.choice === choice)?.label ?? choice;
  }

  /**
   * Leave the open note after discarding edits that cannot be saved (N64).
   *
   * Ordering matters: the controller is stopped before the surface is cleared,
   * so no debounced or queued retry can fire against a half-torn-down session.
   * The crash snapshot is deleted best-effort — the user explicitly chose to
   * discard, so the next launch must not offer the same discarded text back.
   * With `autosave = null` and an `idle` save state, the close guard and
   * `beforeunload` no longer see pending work, so leaving cannot re-prompt.
   */
  async function abandonUnsavedNote(): Promise<void> {
    const controller = autosave;
    const noteId = showedNoteId;
    const path = notes.dbPath;
    autosave = null;
    abandonDialog = false;
    publish();
    // Leave source mode through its unconditional close: the save gate would
    // refuse the exit for exactly the reason this exit exists.
    if (sourceView) {
      sourceModeRef?.exitSourceNow?.();
      sourceView = false;
    }
    controller?.dispose();
    if (path && noteId !== null) {
      try {
        await commands.discardDraft(path, noteId);
      } catch {
        // A draft cannot be written either when the vault is full/read-only;
        // the pressed exit must still work.
      }
    }
    documentGeneration += 1;
    sourceDraftMissingWarned = false;
    currentDoc = null;
    openedDoc = null;
    openedMarkdown = '';
    hugePlaceholderDoc = false;
    noteDir = null;
    noteDirReady = false;
    showedNoteId = null;
    lastSaveFailureKind = null;
    saveState = initialSaveState();
    editorSessionKey += 1;
    notes.selectNote(null);
    notes.selectNode(null);
    notes.activeNote = null;
    layout.selectNote(null);
    setNotice('已放弃未保存的更改，并从这篇笔记离开。');
  }

  /** Run the discard exit from the second confirmation. */
  function handleAbandonSave(): void {
    abandonDialog = false;
    publish();
    void confirmAbandonSave(true, { abandon: abandonUnsavedNote });
  }

  /**
   * Flush for a window close. Source drafts are committed first while their raw
   * text is still authoritative (same ordering as `beforeunload`), then the
   * controller reports whether the content really reached disk.
   */
  async function flushBeforeClose(): Promise<FlushResult> {
    flushSourceDraftBeforeExit();
    const controller = autosave;
    if (!controller) return { saved: true };
    return controller.flush();
  }

  /**
   * Hide the main window to the tray once a close is allowed to proceed.
   *
   * The window must stay alive (hidden, not destroyed): Tauri's JS
   * `onCloseRequested` wrapper calls `destroy()` whenever the handler returns
   * without `preventDefault()`, which is what previously left the tray's
   * "show main window" action with no window to show. Hiding preserves the
   * webview state and the same window instance can be recalled from the tray
   * (or by launching the exe again via single-instance). Real quit goes through
   * the tray's "退出" item (`app.exit(0)`), bypassing this guard.
   */
  async function hideMainWindowToTray(): Promise<void> {
    try {
      await getCurrentWindow().hide();
    } catch {
      // If the hide call is unavailable, the backend CloseRequested handler
      // still prevents the close, so the window is never destroyed here.
    }
  }

  /**
   * Tauri window-close interception (N77).
   *
   * `beforeunload` cannot await an async in-app dialog, so the real guard lives
   * here: register on the window's `close-requested` event, finish the save
   * check / three-way dialog, and only then let the close proceed. Proceeding
   * means hiding the window to the tray (`preventDefault()` + `hide()`), never
   * closing/destroying it, so tray recall keeps working. Cancelling the dialog
   * keeps the window open with `preventDefault()` and leaves the pending edits
   * untouched.
   */
  async function handleWindowCloseRequested(event: CloseRequestedEvent): Promise<void> {
    const controller = autosave;
    const result = await flushBeforeClose();
    if (result.saved) {
      // clean: hide to the tray instead of letting the JS wrapper destroy the window
      event.preventDefault();
      await hideMainWindowToTray();
      return;
    }
    if (!('paused' in result) || !controller) {
      // disposed: nothing left to guard, so treat it like a clean close
      event.preventDefault();
      await hideMainWindowToTray();
      return;
    }
    const reason = result.paused;
    const choice = await askCloseChoice(reason);
    const proceed = await resolveCloseChoice(choice, closeChoiceHandlers(controller, reason));
    if (!proceed) {
      event.preventDefault(); // stay open; the user can resolve and retry
      if (choice === 'keep-local') {
        setNotice('未能保存，窗口保持打开。请先处理保存冲突或重试。');
      }
      return;
    }
    event.preventDefault();
    await hideMainWindowToTray();
  }

  let unlistenCloseRequested: (() => void) | null = null;

  /** Attach the close guard when running inside a Tauri window. */
  async function registerCloseGuard(): Promise<void> {
    const internals = (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    if (!internals) return; // plain browser (preview/dev): only beforeunload applies
    try {
      const appWindow = getCurrentWindow();
      unlistenCloseRequested = await appWindow.onCloseRequested(handleWindowCloseRequested);
    } catch {
      // If the window API is unavailable, closing falls back to `beforeunload`.
    }
  }

  /** Stop the current controller after a successful flush / resolution. */
  async function prepareToLeaveNote(): Promise<boolean> {
    if (!(await exitSourceModeIfNeeded())) return false;
    const controller = autosave;
    if (!controller) return true;
    const result = await controller.flush();
    if (!result.saved) {
      if (!('paused' in result)) {
        // Disposed mid-flush: never tear the session down silently.
        setNotice('当前笔记尚未保存，请稍后再试。');
        return false;
      }
      const reason = result.paused;
      const choice = await askCloseChoice(reason);
      const proceed = await resolveCloseChoice(choice, closeChoiceHandlers(controller, reason));
      if (!proceed) return false;
    }
    controller.dispose();
    if (autosave === controller) autosave = null;
    return true;
  }

  function handleEditorChange(doc: PMNode): void {
    const same = currentDoc?.eq(doc) ?? false;
    currentDoc = doc;
    publish();
    if (!same) autosave?.change();
  }

  function handleSourceDocChange(doc: PMNode): void {
    currentDoc = doc;
    // From here on `currentDoc` is the real parsed body, not the placeholder.
    hugePlaceholderDoc = false;
    editorKey += 1;
    publish();
    // Every exit path writes the raw source draft *before* this callback
    // (`saveSourceDraftBeforeExit` / `flushSourceDraftBeforeExit`), so the
    // parsed document describes text that is already on disk. Marking it dirty
    // here would serialize it again on the next debounce and overwrite the
    // exact spelling with the canonical one (blank lines, list markers, table
    // alignment) — the second, silent write N73 removes for every note, not
    // just the >5 MB ones N59 protected. The first real rich edit goes through
    // `handleEditorChange`.
  }

  /**
   * Debounced draft parsed from the source text while still in source mode.
   *
   * Without this the crash snapshot and the debounced autosave both read the
   * stale `currentDoc` until the user leaves source mode, so a window close or
   * crash could lose the last source edits. The document is mirrored only; the
   * rich surface is not remounted until the session actually exits.
   *
   * The change test is the *text*, not the document: blank-line edits,
   * `*` → `-`, or re-aligning a table row leave the parsed document equal but
   * still must reach disk. `lastSavedContent` is the exact text of the last
   * successful write (or the load baseline).
   */
  function handleSourceDraftChange(doc: PMNode): void {
    if (!currentDoc?.eq(doc)) currentDoc = doc;
    const controller = autosave;
    if (!controller) return;
    const draft = sourceModeRef?.currentMarkdown?.();
    if (typeof draft !== 'string') return;
    if (draft === controller.lastSavedContent) return;
    controller.change();
  }

  function handleSourceModeChange(active: boolean): void {
    // SourceMode stays mounted and owns its session; the host only mirrors the
    // mode so the toolbar button reflects it (and never unmounts the view
    // while unsaved source text is inside the session).
    sourceView = active;
    publish();
  }

  /* ---------------------------------------------------------------------- */
  /* Note opening                                                           */
  /* ---------------------------------------------------------------------- */

  async function loadNoteDocument(
    note: NoteDto,
    options: { recreateAutosave?: boolean } = {},
  ): Promise<void> {
    const { recreateAutosave = true } = options;
    const generation = (documentGeneration += 1);
    const noteId = note.node.id;
    showedNoteId = noteId;
    sourceView = false;
    // A share dialog belongs to the note that opened it; never carry it over.
    shareOpenNoteId = null;
    // A new document also ends the mind-map session (its snapshot is stale).
    sourceDraftMissingWarned = false;
    lazyError = null;
    // A fresh document also means a fresh source session; the keyed block
    // remounts SourceMode in rich mode instead of leaving a stale session.
    editorSessionKey += 1;
    publish();

    const ready = await ensureEditorHost();
    if (!ready || generation !== documentGeneration) return;

    const markdown = markdownFromBlocks(note.blocks);
    docSize = measureDoc(markdown);
    largeDocLevel = classifyDoc(docSize);
    // N59: a >5 MiB body never goes through the Markdown -> ProseMirror
    // conversion on open. The source view receives the raw text directly, so
    // the window becomes interactive instead of blocking for ~1 s. Only the
    // tiny placeholder document below reaches ProseMirror.
    const huge = largeDocLevel === 'huge';
    largeDocMarkdown = huge ? markdown : '';
    hugePlaceholderDoc = huge;
    sourceView = huge;
    try {
      currentDoc = editorHost!.markdownToEditorDoc(huge ? '' : markdown).doc;
    } catch (error) {
      lazyError = `无法解析笔记内容：${errorMessage(error)}`;
      publish();
      return;
    }
    // Remember the exact bytes this document came from (N73). A huge note has
    // no document (the placeholder is not a parse of the body), so it never
    // offers an original spelling to the ordinary source path.
    openedDoc = huge ? null : currentDoc;
    openedMarkdown = huge ? '' : markdown;
    editorKey += 1;

    // Attachments are resolved relative to the note's directory. Mount only
    // after it arrives so a card never resolves against the wrong directory.
    noteDir = null;
    noteDirReady = false;
    const path = notes.dbPath;
    if (path) {
      try {
        const envelope = await commands.noteDirectory(path, noteId);
        if (generation !== documentGeneration) return;
        noteDir = envelope.status === 'ok' ? envelope.data : null;
      } catch {
        if (generation !== documentGeneration) return;
        noteDir = null;
      }
    }
    if (generation !== documentGeneration) return;
    noteDirReady = true;

    if (recreateAutosave) createAutosaveFor(note);
    // Every note opens in the default editor; legacy stored note sub-types
    // (task / board / table / whiteboard) are ignored. Mind map and whiteboard
    // views are not mounted in this build.
    void ensureEditorPanels();
    // N86: a note open is when the room is (re)resolved — this also picks up a
    // sign-out/sign-in that happened while the previous note was open.
    void refreshCollabIdentity();
    publish();
  }

  function retryOpenNote(): void {
    const note = notes.activeNote;
    if (note) void loadNoteDocument(note);
  }

  function clearFilterExcludingNote(noteId: number): void {
    if (notes.filterNoteIds && !notes.filterNoteIds.has(noteId)) {
      tagFilterIds = null;
      notes.setFilterNoteIds(null);
      setNotice('当前笔记不在标签筛选结果中，已清除筛选。');
    }
  }

  function markEditorOpen(): void {
    if (activeTab === 'trash' || activeTab === 'settings') activeTab = 'browse';
    if (activeTab === 'home') editorOpenTabs.home = true;
    else if (activeTab === 'browse') editorOpenTabs.browse = true;
    else if (activeTab === 'search') editorOpenTabs.search = true;
  }

  function markEditorClosed(): void {
    if (activeTab === 'home') editorOpenTabs.home = false;
    else if (activeTab === 'browse') editorOpenTabs.browse = false;
    else if (activeTab === 'search') editorOpenTabs.search = false;
  }

  async function closeEditor(): Promise<void> {
    if (!isContentTab(activeTab) || !editorOpenFor(activeTab)) return;
    // Flush the draft before sliding out; a paused/conflicting save keeps the
    // sheet open so no edit is silently lost.
    if (!(await settleEditor())) return;
    markEditorClosed();
    navigation.focused = false;
    publish();
  }

  async function openNoteById(noteId: number): Promise<void> {
    if (showedNoteId === noteId && currentDoc) {
      markEditorOpen();
      notes.selectNode(noteId);
      notes.selectNote(noteId);
      clearFilterExcludingNote(noteId);
      publish();
      return;
    }
    if (!(await prepareToLeaveNote())) {
      // The list/explorer already moved their highlight to the requested row;
      // put it back so the visual selection never disagrees with the editor.
      if (showedNoteId !== null) {
        notes.selectNote(showedNoteId);
        notes.selectNode(showedNoteId);
      }
      return;
    }

    currentDoc = null;
    showedNoteId = null;
    noteDir = null;
    noteDirReady = false;
    saveState = initialSaveState();
    documentGeneration += 1;
    markEditorOpen();
    notes.selectNote(noteId);
    notes.selectNode(noteId);
    publish();

    const request = documentGeneration;
    const note = await notes.openNote(noteId);
    if (request !== documentGeneration) return;
    if (!note) {
      setNotice(notes.error ?? '无法打开这条笔记');
      return;
    }
    clearFilterExcludingNote(noteId);
    // Persist only after the note actually loaded, so a stale id never wins
    // over a valid previous selection on the next launch.
    layout.selectNote(noteId);
    await loadNoteDocument(note);
  }

  async function openNoteFromPalette(noteId: number): Promise<void> {
    await openNoteById(noteId);
  }

  /* ---------------------------------------------------------------------- */
  /* Full-text search (N23)                                                 */
  /* ---------------------------------------------------------------------- */

  async function openSearch(): Promise<void> {
    if (!notes.dbPath) {
      setNotice('尚未打开笔记库，无法搜索。');
      return;
    }
    switchTab('search');
    await ensureSearchPanel();
    publish();
  }

  /** Modal fallback used only by non-tab callers of SearchPanel. */
  function closeSearch(): void {
    if (activeTab === 'search') switchTab('browse');
  }

  /** Open a search hit, then try to scroll the editor to the matched block. */
  async function handleSearchOpen(hit: SearchHitDto): Promise<void> {
    await openNoteById(hit.node_id);
    if (hit.matched === 'body') {
      await locateSearchHit(hit.snippet);
    }
  }

  /**
   * Best-effort scroll to the body text of a hit (N23 rework).
   *
   * The needle comes from the escaping-aware snippet parser — not a raw
   * `/\[([^\]]+)\]/`, which grabbed `link` from `see [link](url)` or `0` from
   * `array[0]`. The rendered body can split one phrase across several text
   * nodes (bold/links), so `indexOf` per node misses it; we concatenate the
   * editor text, find the needle there, then build a Range spanning whichever
   * nodes it covers. If the needle is absent we scroll nothing rather than
   * jumping to the wrong place.
   */
  async function locateSearchHit(markedSnippet: string): Promise<void> {
    const { snippetNeedle } = await import('../search/searchLogic');
    const needle = snippetNeedle(markedSnippet);
    if (!needle) return;
    await tick();
    const root = document.querySelector('.editor-body');
    if (!root) return;
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const nodes: { node: Node; start: number }[] = [];
      let full = '';
      let currentNode = walker.nextNode();
      while (currentNode) {
        const text = currentNode.nodeValue ?? '';
        nodes.push({ node: currentNode, start: full.length });
        full += text;
        currentNode = walker.nextNode();
      }
      const index = full.indexOf(needle);
      if (index < 0) return;
      const end = index + needle.length;

      // Map a character offset in `full` to a (text node, offset) pair.
      const locate = (offset: number): { node: Node; offset: number } | null => {
        for (let i = nodes.length - 1; i >= 0; i -= 1) {
          const entry = nodes[i];
          if (offset >= entry.start) {
            return { node: entry.node, offset: offset - entry.start };
          }
        }
        return null;
      };
      const from = locate(index);
      const to = locate(end);
      if (!from || !to) return;

      const range = document.createRange();
      range.setStart(from.node, from.offset);
      range.setEnd(to.node, to.offset);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      (from.node.parentElement ?? root).scrollIntoView({ block: 'center' });
    } catch {
      // Locating the block is best-effort; opening the note is the contract.
    }
  }

  let pendingCreate: { parent: number | null; folder: string } | null = null;
  function defaultNewNoteParent(): number | null {
    const selected = notes.tree.find(({ node }) => node.id === notes.selectedNodeId)?.node;
    if (!selected) return null;
    return selected.node_type === 'folder' ? selected.id : (selected.parent_id ?? null);
  }
  function newNote(parent: number | null = defaultNewNoteParent()): void {
    if (!notes.dbPath || creating || pendingCreate) return;
    const folder = notes.tree.find(({ node }) => node.id === parent)?.node;
    if (parent !== null && folder?.node_type !== 'folder') {
      setNotice('请选择一个文件夹。');
      return;
    }
    pendingCreate = { parent, folder: folder?.title || '根目录' };
    publish();
  }

  async function createSelectedNote(title: string): Promise<void> {
    if (!pendingCreate || creating) return;
    const { parent } = pendingCreate;
    pendingCreate = null;
    creating = true;
    publish();
    try {
      if (!(await settleEditor())) return;
      const note = await notes.createNote(parent, title, { activate: false });
      if (!note) {
        setNotice(notes.error ?? '新建笔记失败');
        return;
      }
      await openNoteById(note.node.id);
      await tick();
      if (showedNoteId === note.node.id) {
        document.querySelector<HTMLElement>('.editor-sheet .editor-body .ProseMirror')?.focus();
      }
    } finally {
      creating = false;
      publish();
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Panel navigation                                                       */
  /* ---------------------------------------------------------------------- */

  /** Flush before changing surfaces without disposing the current session. */
  async function settleEditor(): Promise<boolean> {
    if (!(await exitSourceModeIfNeeded())) return false;
    const controller = autosave;
    if (!controller) return true;
    const result = await controller.flush();
    if (controller !== autosave) return false;
    if (!result.saved) {
      setNotice('当前笔记尚未保存，请先处理保存提示。');
      return false;
    }
    return true;
  }

  /**
   * Switch workspace tabs without touching the editor session: the split view
   * stays mounted (hidden while Trash/Settings are active), so drafts, cursor,
   * scroll position and per-tab directory/search state all survive round trips.
   */
  function switchTab(next: WorkspaceTab): void {
    if (next === activeTab) return;
    const leavingSettings = activeTab === 'settings';
    const fromContent = isContentTab(activeTab);
    const toContent = isContentTab(next);
    if (fromContent && !toContent) lastEditorTab = activeTab;
    activeTab = next;
    if (next === 'search' || next === 'trash' || next === 'settings') {
      visitedTabs[next] = true;
    }
    navigation.focused = false;
    navigation.mobilePane = null;
    if (next === 'search') void ensureSearchPanel();
    publish();
    if (leavingSettings) void refreshCollabIdentity();
    if (
      toContent &&
      !fromContent &&
      lastEditorTab === next &&
      next !== 'search' &&
      editorOpenFor(next) &&
      showedNoteId !== null
    ) {
      const targetTab = next;
      requestAnimationFrame(() => {
        if (activeTab !== targetTab) return;
        document.querySelector<HTMLElement>('.editor-sheet .editor-body .ProseMirror')?.focus();
      });
    }
  }

  let settingsSection: 'appearance' | 'account' = 'appearance';
  async function enterSettings(section: 'appearance' | 'account' = 'appearance'): Promise<void> {
    settingsSection = section;
    switchTab('settings');
  }


  async function handleOpenUrl(url: string): Promise<void> {
    if (!url) return;
    try {
      // The attachment card resolved this to an `asset:` URL or an http(s)
      // link. `openExternal` sends it to the OS default program through
      // tauri-plugin-opener; `window.open` is NOT an option here because
      // Tauri's `OnNewWindow` handler denies it in the packaged app.
      await openExternal(url);
    } catch (error) {
      setNotice(`无法打开文件：${errorMessage(error)}`);
    }
  }

  function jumpToHeading(item: OutlineItem): void {
    editorRef?.scrollToPosition?.(item.pos);
  }

  async function restoreFromTrash(node: NodeDto): Promise<void> {
    await Promise.all([notes.refreshTree(), notes.reloadNotes()]);
    notes.revision += 1;
    if (node.node_type === 'note') {
      if (activeTab !== 'search' && activeTab !== 'home' && activeTab !== 'browse') activeTab = 'browse';
      await openNoteById(node.id);
      publish();
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Command palette                                                        */
  /* ---------------------------------------------------------------------- */

  let palette: PaletteController | null = null;

  function installPalette(): void {
    const registry = new CommandRegistry();
    const allowed = new Set([
      'note.new',
      'view.toggle-sidebar',
      'view.toggle-note-list',
      'view.toggle-editor',
      'library.export',
      'library.import',
    ]);
    for (const command of createDefaultCommands()) {
      if (allowed.has(command.id)) registry.register(command);
    }
    registry.register({
      id: 'note.open',
      title: '打开笔记',
      category: '笔记',
      icon: 'search',
      keywords: ['open', 'switch', 'quick', 'dakai', 'qiehuan'],
      run: () => {
        palette?.close();
        void Promise.resolve().then(() => palette?.open('notes'));
      },
    });
    registry.register({
      id: 'trash.open',
      title: '打开回收站',
      category: '视图',
      icon: 'trash',
      keywords: ['trash', 'recycle', 'huishouzhan'],
      run: () => switchTab('trash'),
    });
    // N83: connection entry from the command palette.
    registry.register({
      id: 'sync.connect',
      title: '账号与同步设置…',
      category: '同步',
      icon: 'share',
      keywords: ['sync', 'connect', 'server', 'tongbu', 'lianjie'],
      run: () => {
        palette?.close();
        void enterSettings('account');
      },
    });

    palette = installCommandPalette({
      dbPath: () => notes.dbPath,
      registry,
      onOpenNote: (noteId) => void openNoteFromPalette(noteId),
      onError: (error) => setNotice(`命令面板出错：${errorMessage(error)}`),
      commandContext: {
        newNote: () => void newNote(),
        toggleSidebar: () => layout.toggleSidebar(),
        toggleNoteList: toggleNoteBrowser,
        toggleEditor: navigation.toggleEditorPane,
        exportLibrary: () => openTransferDialog('export'),
        importLibrary: () => openTransferDialog('import'),
      },
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Library export / import (N82)                                          */
  /* ---------------------------------------------------------------------- */

  /**
   * The open transfer dialog, if any. `kind` picks export vs. import; the
   * suggested path pre-fills the target field (an `export` sub-folder of the
   * vault for export, empty for import). Rendering is guarded below so the
   * dialog only mounts while open.
   */
  let transferDialog: { kind: TransferKind; defaultPath: string } | null = null;
  let unlistenSyncDoc: UnlistenFn | null = null;
  let shareSyncStatus: Pick<SyncStatusDto, 'phase' | 'server_url'> | null = null;
  let unlistenSyncStatus: UnlistenFn | null = null;
  let collabIdentity: {
    server_url: string;
    token: string;
    role: 'read' | 'write';
    display_name: string;
  } | null = null;
  let collabIdentityTimer: ReturnType<typeof setInterval> | undefined;
  let accountSyncError: string | null = null,
    accountRevision = 0;
  let collaborators: Array<{ id: number; name: string; color: string }> = [];
  function onPresence(people: typeof collaborators) {
    collaborators = people;
    publish();
  }
  const accountSync = new AccountSync(
    (identity, error) => {
      collabIdentity = identity;
      accountSyncError = error;
      if (error === '登录已失效，请重新登录') accountRevision += 1;
      publish();
    },
    syncApi,
    async () => {
      const result = await commands.collabIdentity();
      if (result.status === 'error') throw new Error(result.error.message);
      return result.data;
    },
  );

  async function refreshCollabIdentity(): Promise<void> {
    await accountSync.refresh();
  }

  async function handleAccountChange(signedIn: boolean): Promise<void> {
    if (signedIn) await accountSync.signedIn();
    else await accountSync.signOut();
  }

  /**
   * Follow the sync phase: a disconnected server ends the room, a connected one
   * (re)resolves the identity. A signed-out account resolves to `null` on the
   * next call, which is why returning from the settings page also refreshes it.
   */
  function handleSyncStatus(next: SyncStatusDto): void {
    shareSyncStatus = next;
    publish();
    if (!next.server_url || next.phase === 'offline' || next.phase === 'error') {
      syncSessionOnline = false;
      collabIdentity = null;
      return;
    }
    const cameOnline = !syncSessionOnline;
    syncSessionOnline = true;
    void refreshCollabIdentity();
    // A reconnect re-asserts the open note's subscription: a `/sync` watch is
    // only meaningful while a session exists, and the host keeps it in memory,
    // but re-sending it costs nothing and heals a watch that was refused before
    // the vault finished opening.
    if (cameOnline && showedNoteId !== null) {
      watchDocumentInSyncHost(docIdForNote(showedNoteId));
    }
  }

  /* ---------------------------------------------------------------------- */
  /* /sync subscription for the open note (N86)                             */
  /* ---------------------------------------------------------------------- */

  /**
   * The document the editor currently has subscribed, if any.
   *
   * The writer's edits travel over `/sync` (the `/collab` room carries presence
   * and carets), and the supervisor only opens a `/sync` socket for a document
   * with queued work — so a reader that never saves would never subscribe and a
   * peer's typing would never reach it. The shell therefore declares the note on
   * screen and releases it when the note closes.
   */
  let watchedDocId: string | null = null;
  /** Whether the last seen sync status counts as a live session. */
  let syncSessionOnline = false;

  function watchDocumentInSyncHost(docId: string): void {
    // The answer is the sync snapshot, which the status widget already shows;
    // an error envelope (no vault yet) is healed by the next online status.
    void commands.syncWatchDoc(docId).catch(() => {
      /* no IPC bridge outside a Tauri webview */
    });
  }

  function releaseDocumentInSyncHost(docId: string): void {
    void commands.syncUnwatchDoc(docId).catch(() => {
      /* no IPC bridge outside a Tauri webview */
    });
  }

  /**
   * Keep exactly the shown note subscribed: switching or closing a note
   * releases the previous document, so a long session never accumulates
   * subscriptions to notes the user left.
   */
  function syncWatch() {
    const docId = showedNoteId === null ? null : docIdForNote(showedNoteId);
    const previous = watchedDocId;
    if (previous === docId) return;
    watchedDocId = docId;
    if (previous !== null) releaseDocumentInSyncHost(previous);
    if (docId !== null) watchDocumentInSyncHost(docId);
  }
  interface SyncDocUpdatePayload {
    doc_id: string;
    note_id: number | null;
  }

  /**
   * Read the current sync state once, so the share entry knows whether a
   * server is configured. Outside a Tauri webview the command is unavailable;
   * the entry then explains how to connect rather than failing to open.
   */
  async function refreshShareAvailability(): Promise<void> {
    try {
      shareSyncStatus = await syncApi.status();
    } catch {
      shareSyncStatus = null;
    }
    publish();
  }

  /**
   * Push a note to the sync server before its share link is created (N94).
   *
   * The share API rejects a document the server has never seen, which is what a
   * note saved before signing in looks like. This hands the panel the host's
   * ensure-published call, which queues the note's full state once and waits for
   * delivery; an already-synced note is a no-op, and an offline session resolves
   * to a plain-language "not synced" answer the panel turns into a retry.
   */
  async function publishNoteBeforeShare(docId: string): Promise<PublishNoteResult> {
    const match = /^note-(\d+)$/.exec(docId);
    const noteId = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(noteId)) {
      return {
        outcome: 'not_synced',
        doc_id: docId,
        message: '这篇笔记还没有同步到服务器，连接同步后再试',
      };
    }
    try {
      return await syncApi.ensurePublished(noteId);
    } catch (error) {
      return {
        outcome: 'not_synced',
        doc_id: docId,
        message: error instanceof Error ? error.message : '这篇笔记还没有同步到服务器，连接同步后再试',
      };
    }
  }

  /** Nudge a stalled/offline sync session before the panel retries (N94). */
  async function retryShareSync(): Promise<void> {
    try {
      await syncApi.now();
    } catch {
      /* the ensure call that follows reports the real state */
    }
  }

  /**
   * A remote update changed a note body (N83 `/sync` or N86 collaboration).
   *
   * Refresh the open note only when it is the affected one and no local edit is
   * pending, so an incoming update never clobbers in-progress typing.
   *
   * When the rich editor is live and the note is in a normal size class the new
   * body is folded into that editor in place instead of remounting it: the
   * collaboration session (and every remote caret in it) survives, and the
   * editor itself remaps the cached carets by text. Remounting is kept for the
   * cases that have no live rich surface (source mode, the >5 MB placeholder,
   * the mind map) where nothing could be preserved anyway.
   */
  async function handleRemoteDocUpdate(payload: SyncDocUpdatePayload): Promise<void> {
    if (payload.note_id === null || payload.note_id !== showedNoteId) return;
    if (saveState.status !== 'saved' && saveState.status !== 'idle') return;
    const reloaded = await notes.openNote(payload.note_id);
    if (!reloaded) return;
    const liveEditor = editorRef;
    if (
      editorHost &&
      typeof liveEditor?.applyRemoteDocument === 'function' &&
      !sourceView &&
      largeDocLevel !== 'huge'
    ) {
      try {
        const markdown = markdownFromBlocks(reloaded.blocks);
        const doc = editorHost.markdownToEditorDoc(markdown).doc;
        currentDoc = doc;
        // The folded-in document was parsed from this exact body (N73).
        openedDoc = doc;
        openedMarkdown = markdown;
        hugePlaceholderDoc = false;
        autosave?.adoptRemote(markdown, reloaded.node.updated_at);
        publish();
        liveEditor.applyRemoteDocument(doc);
        setNotice('已应用协作者的更改。');
        return;
      } catch {
        // A body the rich schema cannot parse falls back to a full reload below.
      }
    }
    await loadNoteDocument(reloaded);
    setNotice('已应用来自同步服务器的更新。');
  }

  /**
   * Default export destination: a sibling folder *outside* the vault
   * (`<parent>/<vault-name>-导出`).
   *
   * The old default, `<vault>/export`, lived inside the vault: exporting and
   * then importing it re-ingested the export as brand-new notes, and it shared
   * the live vault tree. A sibling is always outside the vault, so the default
   * can never trip the new path guard or self-duplicate.
   */
  function suggestedExportPath(): string {
    const root = vaultPath.trim().replace(/[\\/]+$/u, '');
    if (!root) return '';
    const slash = Math.max(root.lastIndexOf('\\'), root.lastIndexOf('/'));
    // No parent component (e.g. a bare drive like "C:") — let the user type it.
    if (slash <= 0) return '';
    const parent = root.slice(0, slash);
    const name = root.slice(slash + 1);
    const sep = root.includes('\\') ? '\\' : '/';
    return `${parent}${sep}${name}-导出`;
  }

  function openTransferDialog(kind: TransferKind): void {
    if (!notes.dbPath) {
      setNotice('尚未打开笔记库，无法导出或导入。');
      return;
    }
    transferDialog = {
      kind,
      defaultPath: kind === 'export' ? suggestedExportPath() : '',
    };
    publish();
  }

  function closeTransferDialog(): void {
    transferDialog = null;
    publish();
  }

  /** After an import, reload both panes and invalidate derived caches. */
  async function handleImported(): Promise<void> {
    await Promise.all([notes.refreshTree(), notes.reloadNotes()]);
    notes.revision += 1;
    setNotice('导入完成，已刷新目录树与笔记列表。');
  }
  function breadcrumbs() {
    const activeNote = notes.activeNote;
    const note = activeNote;
    if (!note) return [] as { id: number; title: string }[];
    const byId = new Map(notes.tree.map((entry) => [entry.node.id, entry.node]));
    const chain: { id: number; title: string }[] = [];
    const seen = new Set<number>();
    let parentId = note.node.parent_id;
    while (parentId != null && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      if (parent.node_type === 'folder') chain.unshift({ id: parent.id, title: parent.title || '未命名' });
      parentId = parent.parent_id;
    }
    return chain;
  }
  let titleDraft = '',
    titleEditing = false;
  async function commitTitle(): Promise<void> {
    titleEditing = false;
    publish();
    const note = notes.activeNote;
    if (!note) return;
    const next = titleDraft.trim() || '未命名';
    titleDraft = next;
    if (next === note.node.title) return;
    await notes.renameNode(note.node.id, next);
  }

  function handleTitleKeydown(event: ReactKey<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      (event.currentTarget as HTMLInputElement).blur();
      document.querySelector<HTMLElement>('.editor-body .ProseMirror')?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      titleDraft = notes.activeNote?.node.title ?? '';
      (event.currentTarget as HTMLInputElement).blur();
    }
  }

  function handleViewportResize(): void {
    navigation.resize(window.innerWidth);
  }

  let creating = false;
  let dragging = false;
  function handleContentResize(width: number, commit: boolean): void {
    layout.setListWidth(width, { persist: commit });
  }
  function handleDragChange(next: boolean): void {
    dragging = next;
    publish();
  }
  function toggleNoteBrowser() {
    if (activeTab !== 'browse') switchTab('browse');
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || pendingCreate) return;
    if (
      event.key === 'Escape' &&
      navigation.focused &&
      !document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')
    ) {
      navigation.focused = false;
      publish();
      return;
    }
    // N23: Ctrl+Shift+F jumps to the persistent Search tab.
    if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
      if (event.code === 'KeyF' && !event.repeat) {
        event.preventDefault();
        void openSearch();
      }
      return;
    }
    if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey || event.repeat) return;
    if (event.code === 'KeyL') {
      event.preventDefault();
      toggleNoteBrowser();
    }
  }

  function handleBeforeUnload(event: BeforeUnloadEvent): void {
    // Commit any edit still sitting in the source session before flushing.
    // `beforeunload` cannot await: exit is synchronous and the flush is merely
    // kicked off (the crash snapshot already covers the 500 ms gap). A dirty
    // source draft is captured while it is still authoritative, so a
    // formatting-only edit is not lost to the exit re-serialization.
    flushSourceDraftBeforeExit();
    // A paused note must not be dropped silently. `beforeunload` cannot host an
    // async in-app dialog, so ask the browser to confirm (the packaged app
    // already shows the in-app dialog through `onCloseRequested`; this branch
    // only fires in a plain browser/dev preview).
    if (saveState.status === 'conflict' || saveState.status === 'error') {
      event.preventDefault();
      event.returnValue = '';
      return;
    }
    void autosave?.flush();
  }

  async function toggleSourceView(): Promise<void> {
    if (!SourceModeComponent) await ensureEditorPanels();
    if (!SourceModeComponent) {
      setNotice(lazyError ?? '源码视图尚不可用');
      return;
    }
    // Both directions go through the component's own session: entering from
    // rich text, and leaving through its save gate. Leaving a >5 MB note asks
    // for confirmation inside that path before parsing the body (N59).
    await tick();
    await sourceModeRef?.toggleSource?.();
  }
  function syncNote() {
    const activeNote = notes.activeNote;
    if (activeNote === null && showedNoteId !== null) {
      navigation.focused = false;
      const controller = autosave;
      autosave = null;
      controller?.dispose();
      currentDoc = null;
      noteDir = null;
      noteDirReady = false;
      showedNoteId = null;
      sourceView = false;
      saveState = initialSaveState();
      editorSessionKey += 1;
      layout.selectNote(null);
      publish();
    }
    syncWatch();
  }
  let seenRevision = 0;
  function syncRevision() {
    const revision = notes.revision;
    if (revision === seenRevision) return;
    seenRevision = revision;
  }
  function syncTiming() {
    const timing = {
      debounceMs: settings.autosaveDelayMs,
      snapshotMs: settings.snapshotIntervalMs,
    };
    autosave?.setTiming(timing);
  }
  function mount() {
    window.addEventListener('keydown', handleKeydown);
    window.addEventListener('resize', handleViewportResize);
    // Show the folder tree by default and respect an explicit compact preference.
    if (layout.listCollapsed && layout.editorCollapsed) layout.setEditorCollapsed(false);
    if (!layout.sidebarModeExplicit) {
      layout.setSidebarCompactPreference(false, { persist: false });
    }
    navigation.resize(window.innerWidth);
    installPalette();
    // N83: refresh the open note when the sync supervisor applies a remote
    // update. A missing webview event bridge (plain browser dev) is ignored.
    void listen<SyncDocUpdatePayload>('sync:doc-update', (event) => {
      void handleRemoteDocUpdate(event.payload);
    })
      .then((stop) => {
        unlistenSyncDoc = stop;
      })
      .catch(() => {
        /* no event bridge outside a Tauri webview */
      });
    // N85: follow the sync phase so the share entry flips between usable and
    // "connect first" as the user connects/disconnects.
    void refreshShareAvailability();
    void refreshCollabIdentity();
    // Keep the collaboration token fresh across a long editing session: the
    // bridge renews the access token once it is inside its lead time, so this
    // only costs a file read most of the time. Checking well inside the leeway
    // is what keeps a live socket off an already-expired token.
    collabIdentityTimer = setInterval(() => {
      void refreshCollabIdentity();
    }, COLLAB_IDENTITY_CHECK_MS);
    void listen<SyncStatusDto>('sync:status', (event) => {
      handleSyncStatus(event.payload);
    })
      .then((stop) => {
        unlistenSyncStatus = stop;
      })
      .catch(() => {
        /* no event bridge outside a Tauri webview */
      });
    window.addEventListener('beforeunload', handleBeforeUnload);
    // N77: the real close guard. `beforeunload` cannot await the in-app dialog,
    // so intercept the Tauri window's close request instead.
    void registerCloseGuard();
    void bootstrapVault(null);
    return () => {
      window.removeEventListener('keydown', handleKeydown);
      window.removeEventListener('resize', handleViewportResize);
      palette?.destroy();
      palette = null;
      window.removeEventListener('beforeunload', handleBeforeUnload);
      unlistenCloseRequested?.();
      unlistenCloseRequested = null;
      unlistenSyncDoc?.();
      unlistenSyncDoc = null;
      unlistenSyncStatus?.();
      unlistenSyncStatus = null;
      if (collabIdentityTimer !== undefined) {
        clearInterval(collabIdentityTimer);
        collabIdentityTimer = undefined;
      }
      collabIdentity = null;
      // Leave the document's `/sync` session: the host would otherwise keep
      // receiving updates for a note this window no longer shows.
      if (watchedDocId !== null) {
        releaseDocumentInSyncHost(watchedDocId);
        watchedDocId = null;
      }
      // Unmount path: leaving source mode parses the draft back into
      // `currentDoc` synchronously, then the last content is flushed. A dirty
      // source draft is flushed while still open, so formatting-only edits
      // survive the parse. Dispose only after the flush settles, otherwise
      // `dispose()` would make the in-flight `flush()` a no-op and drop the
      // final edit.
      flushSourceDraftBeforeExit();
      const controller = autosave;
      autosave = null;
      if (controller) {
        void controller.flush().finally(() => controller.dispose());
      }
      if (noticeTimer !== undefined) clearTimeout(noticeTimer);
    };
  }

  function focusGuard(node: HTMLDivElement | null) {
    node?.focus();
  }
  function useWorkspaceView() {
    useStore(notes);
    useStore(settings);
    useStore(navigation);
    useStore(layout);
    const { activeNote, dbPath } = notes;
    const narrow = navigation.narrow;
    useLayoutEffect(mount, []);
    useLayoutEffect(syncNote, [activeNote, showedNoteId]);
    useLayoutEffect(syncRevision, [notes.revision]);
    useLayoutEffect(syncTiming, [settings.autosaveDelayMs, settings.snapshotIntervalMs]);
    const [detailVisible, setDetailVisible] = useState(!detailCollapsed);
    useLayoutEffect(() => {
      if (!detailCollapsed || !motionDuration()) {
        setDetailVisible(!detailCollapsed);
        return;
      }
      const timer = window.setTimeout(() => setDetailVisible(false), motionDuration());
      return () => window.clearTimeout(timer);
    }, [detailCollapsed]);
    // N97: the column element receives the live `--reading-width` preview
    // during a drag and is the source of the max available width.
    const editorColumnRef = useRef<HTMLDivElement | null>(null);
    // The editor's format toolbar is portaled into the header slot above the
    // title; state (not a ref) so the Editor receives the element as a prop
    // once the slot mounts.
    const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null);
    const editorTab = isContentTab(activeTab);
    const editorVisible = editorTab && editorOpenFor(activeTab);
    // "Hide middle column": while a note is open, the content pane slides shut
    // and the editor takes the full stage. The editor header (toolbar, menu and
    // close button) plus the title/created-at rows stay exactly as they are.
    const middleHidden = navigation.focused && editorVisible && !!currentDoc;
    const viewportWidth = Number.isFinite(layout.viewportWidth)
      ? layout.viewportWidth
      : typeof window !== 'undefined'
        ? window.innerWidth
        : 1200;
    const railWidth = viewportWidth <= 640 ? 56 : viewportWidth <= 900 ? 72 : 88;
    const workspaceStageWidth = Math.max(0, viewportWidth - railWidth);
    // Keep at least ~360px for the editor; the content pane can be dragged
    // between LIST_MIN_WIDTH and min(LIST_MAX_WIDTH, remaining stage width).
    const contentMaxWidth = Math.max(
      LIST_MIN_WIDTH,
      Math.min(480, workspaceStageWidth - 6 - 360),
    );
    const contentWidth = Math.min(layout.listWidth, contentMaxWidth);
    const shareAvailability = shareEntryAvailability(shareSyncStatus);
    const collabConfig: CollabRoomConfig | null = collabRoomFor(
      collabIdentity,
      shareSyncStatus,
      activeNote?.node.id ?? null,
    );
    const permanentSaveFailure =
      saveState.status === 'error' &&
      (lastSaveFailureKind ?? saveFailureKind(saveState.error)) === 'permanent';
    const outlineItems = useMemo(
      () => (detailVisible && editorHost && currentDoc ? editorHost.outlineOf(currentDoc) : []),
      [detailVisible, currentDoc, editorHost],
    );
    const wordCount = useMemo(
      () => (detailVisible && editorHost && currentDoc ? editorHost.countDocument(currentDoc) : EMPTY_COUNT),
      [detailVisible, currentDoc, editorHost],
    );
    const huge = largeDocLevel === 'huge';
    const sourceOriginalMarkdown =
      currentDoc !== null && openedDoc !== null && currentDoc === openedDoc ? openedMarkdown : undefined;
    const heading = TAB_LABELS[activeTab];
    const people = editorRef?.onlinePeople();
    // N97: in the editor the "…" menu owns the trigger, so ShareButton only    // N97: the "…" menu owns the trigger, so ShareButton only renders its
    // dialog here.
    const sharePopover = activeNote && (
      <ShareButton
        key={activeNote.node.id}
        docId={docIdForNote(activeNote.node.id)}
        noteTitle={activeNote.node.title || ''}
        serverUrl={shareAvailability.serverUrl}
        accessToken={collabIdentity?.token ?? ''}
        ensurePublished={publishNoteBeforeShare}
        retrySync={retryShareSync}
        disabled={!shareAvailability.available}
        disabledReason={shareAvailability.reason}
        showTrigger={false}
        open={shareOpenNoteId === activeNote.node.id}
        onOpenChange={(next) => {
          shareOpenNoteId = next ? activeNote.node.id : null;
          publish();
        }}
      />
    );
    function cancelDialog() {
      if (closeDialog) settleCloseChoice('cancel');
      else {
        abandonDialog = false;
        publish();
      }
    }
    const dialogId = closeDialog ? closeDialogTitleId : abandonDialogTitleId;
    const detail = (
      <>
        <button className="detail-scrim pane-scrim" aria-label="关闭详情" onClick={toggleDetail} />
        <aside className="editor-aside" id={detailId} aria-label="详情栏">
          <div className="detail-tabs" role="tablist" aria-label="详情面板">
            {DETAIL_TABS.map((tab) => (
              <button
                key={tab.id}
                role="tab"
                className="detail-tab"
                id={`${detailId}-tab-${tab.id}`}
                aria-selected={detailTab === tab.id}
                aria-controls={`${detailId}-panel`}
                tabIndex={detailTab === tab.id ? 0 : -1}
                onClick={() => selectDetailTab(tab.id)}
                onKeyDown={(e) => handleDetailTabKeydown(e.nativeEvent)}
              >
                <span>{tab.label}</span>
                {tab.id === 'tags' && tagFilterIds !== null && (
                  <span className="tab-badge" aria-label={tagFilterIds.length + ' 条匹配'}>
                    {tagFilterIds.length}
                  </span>
                )}
              </button>
            ))}
            <button className="detail-tab" aria-label="关闭详情" onClick={toggleDetail}>
              ×
            </button>
          </div>
          <div
            className="detail-body"
            id={`${detailId}-panel`}
            role="tabpanel"
            aria-labelledby={`${detailId}-tab-${detailTab}`}
            tabIndex={0}
          >
            {detailTab === 'outline'
              ? OutlinePanelComponent && (
                  <OutlinePanelComponent items={outlineItems} onselect={jumpToHeading} />
                )
              : dbPath &&
                activeNote &&
                (detailTab === 'backlinks'
                  ? BacklinksPanelComponent && (
                      <BacklinksPanelComponent
                        dbPath={dbPath}
                        noteId={activeNote.node.id}
                        onopen={openNoteById}
                      />
                    )
                  : TagsPanelComponent && (
                      <TagsPanelComponent
                        dbPath={dbPath}
                        noteId={activeNote.node.id}
                        onfilter={handleTagFilter}
                      />
                    ))}
          </div>
          {WordCountComponent && (
            <div className="editor-count">
              <WordCountComponent count={wordCount} />
            </div>
          )}
        </aside>
      </>
    );
    function vaultErrorPage() {
      return (
        <div className="vault-error" role="alert">
          <h2>无法打开笔记库</h2>
          <p>{initError}</p>
          <label className="vault-path-field">
            笔记库路径
            <input
              value={vaultPathInput}
              onChange={(e) => {
                vaultPathInput = e.target.value;
                publish();
              }}
              placeholder="例如 D:\Notes"
            />
          </label>
          <div className="vault-actions">
            <button onClick={() => void bootstrapVault(vaultPathInput.trim() || null)}>打开笔记库</button>
            <button onClick={() => void bootstrapVault(null)}>重试</button>
          </div>
        </div>
      );
    }

    function editorPane() {
      if (!activeNote || !currentDoc) {
        if (lazyError) {
          return (
            <p className="editor-empty" role="alert">
              {lazyError}
              {activeNote && (
                <button className="editor-retry" onClick={retryOpenNote}>
                  重试打开
                </button>
              )}
            </p>
          );
        }
        if (initState === 'loading' || activeNote) {
          return <p className="editor-empty">正在加载…</p>;
        }
        const homeEmpty = activeTab === 'home';
        return (
          <div className="editor-placeholder">
            <span className="editor-placeholder-mark" aria-hidden="true">
              <Glyph name={homeEmpty ? 'file' : activeTab === 'search' ? 'search' : 'folder'} size={22} />
            </span>
            <h2>
              {homeEmpty
                ? '选择一篇最近编辑的笔记'
                : activeTab === 'search'
                  ? '从搜索结果打开笔记'
                  : '选择一篇笔记开始编辑'}
            </h2>
            <p>
              {homeEmpty
                ? '左侧按最近修改时间列出了所有笔记，点击任意一篇就会在这里打开；也可以直接新建。'
                : activeTab === 'search'
                  ? '在左侧搜索并点击结果，笔记会显示在这里。'
                  : '在左侧完整目录树或文件管理视图中点击一篇笔记，就会显示在这里。'}
            </p>
            <button type="button" className="editor-retry" onClick={() => newNote(null)}>
              <Glyph name="plus" size={15} />
              新建笔记
            </button>
          </div>
        );
      }
      return (
                <div className="editor-split">
          <div
            className="editor-column"
            ref={editorColumnRef}
            style={
              {
                // Full width lets the existing min(100%, …) rules resolve to
                // the pane width and the gutter calc to 0px.
                '--reading-width': readingFullWidth ? '100%' : `${readingWidth}px`,
              } as CSSProperties
            }
          >
            {/* N97: source / detail / share / full width live in the "…"
                menu. The left-hand note-type chip and save-status chip were
                removed at the product owner's request; the conflict banner
                below still surfaces anything that needs attention. */}
            <div className="editor-header" role="toolbar" aria-label="编辑器工具栏">
              <div
                className="editor-header-toolbar-slot"
                // The setter is stable; an inline arrow ref would detach and
                // reattach on every render and churn the portal target.
                ref={setToolbarSlot}
              />
              <EditorActionsMenu
                sourceView={sourceView}
                sourceTitle={sourceView ? '返回富文本编辑' : '查看 Markdown 源码'}
                detailOpen={!detailCollapsed}
                shareDisabled={!shareAvailability.available}
                shareDisabledReason={shareAvailability.reason}
                fullWidth={readingFullWidth}
                onToggleSource={() => void toggleSourceView()}
                onToggleDetail={toggleDetail}
                onOpenShare={() => {
                  shareOpenNoteId = activeNote.node.id;
                  publish();
                }}
                onToggleFullWidth={toggleReadingFullWidth}
              />
              <button
                type="button"
                className="editor-action editor-close"
                aria-label="关闭编辑器"
                title="关闭编辑器"
                onClick={() => void closeEditor()}
              >
                <Glyph name="close" size={16} />
              </button>
            </div>
            {/* Only the normal rich-text view gets width grips: source mode is
                a separate layout and grips are hidden below 900px / in
                full-width mode. */}
            {!sourceView && !readingFullWidth && !narrow && (
              <ReadingWidthHandles
                width={readingWidth}
                column={editorColumnRef}
                onCommit={commitReadingWidth}
              />
            )}
            {/* Title, created-at row and body share one scroll container so the
                title scrolls away with the note instead of staying pinned.
                Keyed by the editor session so switching notes starts at the top. */}
            <div className="editor-scroll" key={editorSessionKey}>
            <div className="editor-title-row">
              <input
                key={activeNote.node.id}
                className="editor-title"
                aria-label="笔记标题"
                spellCheck={false}
                title={activeNote.node.title || '未命名'}
                value={titleEditing ? titleDraft : activeNote.node.title}
                onFocus={(e) => {
                  titleEditing = true;
                  titleDraft = e.target.value;
                }}
                onChange={(e) => {
                  titleDraft = e.target.value;
                  publish();
                }}
                onBlur={() => void commitTitle()}
                onKeyDown={handleTitleKeydown}
              />
              {!sourceView && people && (
                <span className="online-chip" role="status" title={people}>
                  {people}
                </span>
              )}
            </div>
            <CreatedAtField
              key={activeNote.node.id}
              value={activeNote.node.created_at}
              onChange={(iso) => notes.setCreatedAt(activeNote.node.id, iso)}
            />
            {saveState.status === 'conflict' && (
              <div className="save-banner conflict" role="alert">
                <p>{CONFLICT_PROMPT}</p>
                <div className="save-actions">
                  <button onClick={() => void autosave?.keepLocal()}>{CONFLICT_ACTIONS.keepLocal}</button>
                  <button onClick={() => void autosave?.discardLocal()}>
                    {CONFLICT_ACTIONS.discardLocal}
                  </button>
                </div>
              </div>
            )}
            {saveState.status === 'error' && (
              <div className="save-banner error" role="alert">
                <p>保存失败：{saveState.error ?? '未知错误'}</p>
                {permanentSaveFailure && <p className="save-outlet-hint">{PERMANENT_SAVE_PROMPT}</p>}
                <div className="save-actions">
                  <button onClick={() => void autosave?.retry()}>重试</button>
                  {permanentSaveFailure && (
                    <button
                      className="save-abandon"
                      data-action="abandon-save"
                      onClick={() => {
                        abandonDialog = true;
                        publish();
                      }}
                    >
                      {ABANDON_SAVE_ACTIONS.abandon}
                    </button>
                  )}
                </div>
              </div>
            )}
            {lazyError && (
              <p className="editor-warning" role="status">
                {lazyError}
              </p>
            )}
            <div className="editor-body">
                <>
                  {SourceModeComponent ? (
                    <SourceModeComponent
                      ref={bindSource}
                      doc={currentDoc}
                      ariaLabel={activeNote.node.title || '笔记'}
                      initialSource={huge}
                      initialMarkdown={huge ? largeDocMarkdown : undefined}
                      originalMarkdown={huge ? undefined : sourceOriginalMarkdown}
                      largeDoc={huge ? { noteId: activeNote.node.id, size: docSize } : null}
                      onDocChange={handleSourceDocChange}
                      onDraftChange={handleSourceDraftChange}
                      onModeChange={handleSourceModeChange}
                      onBeforeExit={saveSourceDraftBeforeExit}
                      rich={false}
                    />
                  ) : (
                    sourceView && <p className="editor-empty">{lazyError || '正在打开源码…'}</p>
                  )}
                  {!sourceView &&
                    (EditorComponent && noteDirReady ? (
                      <EditorComponent
                        key={editorKey}
                        ref={bindEditor}
                        initialDoc={currentDoc}
                        ariaLabel={(activeNote.node.title || '笔记') + ' 正文'}
                        dbPath={dbPath ?? undefined}
                        noteId={activeNote.node.id}
                        noteDir={noteDir ?? undefined}
                        bodyBytes={docSize.bytes}
                        bodyLines={docSize.lines}
                        onswitchsource={() => void toggleSourceView()}
                        openUrl={handleOpenUrl}
                        onopenlink={openNoteById}
                        onchange={handleEditorChange}
                        collab={collabConfig}
                        onpresence={onPresence}
                        toolbarSlot={toolbarSlot}
                      />
                    ) : (
                      <p className="editor-empty">正在加载编辑器…</p>
                    ))}
                </>
            </div>
            </div>
          </div>
          {sharePopover}
          {detailVisible && (
            <div
              className={detailCollapsed ? 'detail-layer leaving' : 'detail-layer'}
              inert={detailCollapsed}
            >
              {detail}
            </div>
          )}
        </div>
      );
    }

    return (
      <div className="app-shell" data-tab={activeTab}>
        <header className={'shell-toolbar' + (narrow ? ' narrow' : '')}>
          <div className="toolbar-left">
            <div className="shell-brand">
              <button
                className="brand-mark"
                aria-label="返回首页"
                title="首页"
                onClick={() => switchTab('home')}
              >
                Z
              </button>
              {!narrow && (
                <span className="brand-name" title={vaultPath || 'Z-Notes'}>
                  Z-Notes
                </span>
              )}
            </div>
            <nav className="breadcrumbs" aria-label="位置">
              <span className="crumb crumb-current">{heading}</span>
              {editorVisible && activeNote && (
                <>
                  {breadcrumbs().map((folder) => (
                    <Fragment key={folder.id}>
                      <span className="crumb-sep" aria-hidden="true">/</span>
                      <span className="crumb">{folder.title}</span>
                    </Fragment>
                  ))}
                  <span className="crumb-sep" aria-hidden="true">/</span>
                  <span className="crumb crumb-current" title={activeNote.node.title}>
                    {activeNote.node.title || '未命名'}
                  </span>
                </>
              )}
            </nav>
          </div>
          <div className="toolbar-actions">
            {!narrow && (
              <button
                className="tool"
                title="命令面板 (Ctrl+Shift+P)"
                aria-label="命令面板"
                onClick={() => palette?.open('commands')}
              >
                <Glyph name="command" />
              </button>
            )}
            {editorVisible && activeNote && currentDoc && (
              <button
                className="tool"
                title={navigation.focused ? '显示中间栏 (Esc)' : '隐藏中间栏'}
                aria-label="隐藏中间栏"
                aria-pressed={navigation.focused}
                onClick={() => {
                  navigation.focused = !navigation.focused;
                  publish();
                }}
              >
                <Glyph name="focus" />
              </button>
            )}
            <button
              className="new-note-button"
              aria-label="新建笔记"
              disabled={creating}
              onClick={() => newNote()}
              title="新建笔记"
            >
              <Glyph name="plus" size={16} />
              <span className="new-note-label">新建</span>
            </button>
            {!!collaborators.length && editorVisible && <AvatarStack people={collaborators} />}
          </div>
        </header>
        {notice && (
          <div className="shell-notice" role="status" aria-live="polite">
            <span className="shell-notice-text">{notice}</span>
            <button className="shell-notice-dismiss" aria-label="关闭提示" onClick={() => setNotice(null)}>
              ×
            </button>
          </div>
        )}
        {pendingCreate && (
          <CreateNote
            folder={pendingCreate.folder}
            oncreate={createSelectedNote}
            onclose={() => {
              pendingCreate = null;
              publish();
            }}
          />
        )}
        {transferDialog && (
          <TransferDialog
            {...transferDialog}
            dbPath={dbPath ?? ''}
            onimported={handleImported}
            onclose={closeTransferDialog}
          />
        )}
        {(closeDialog || abandonDialog) && (
          <div className="close-dialog-layer" role="presentation">
            <div className="close-dialog-scrim" aria-hidden="true" />
            <div
              className="close-dialog"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby={dialogId}
              tabIndex={-1}
              ref={focusGuard}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  cancelDialog();
                }
              }}
            >
              <h2 className="close-dialog-title" id={dialogId}>
                {closeDialog
                  ? closeDialog.reason === 'conflict'
                    ? '笔记内容冲突'
                    : '笔记保存失败'
                  : '放弃未保存的更改'}
              </h2>
              <p className="close-dialog-prompt">
                {closeDialog
                  ? closeDialog.reason === 'error' && permanentSaveFailure
                    ? PERMANENT_CLOSE_PROMPT
                    : CLOSE_PAUSED_PROMPT
                  : ABANDON_SAVE_CONFIRM_PROMPT}
              </p>
              <div className="close-dialog-actions">
                {closeDialog ? (
                  CLOSE_PAUSED_ACTIONS.map((action) => (
                    <button
                      key={action.choice}
                      className="close-dialog-button"
                      data-choice={action.choice}
                      onClick={() => settleCloseChoice(action.choice)}
                    >
                      {closeActionLabel(action.choice)}
                    </button>
                  ))
                ) : (
                  <>
                    <button className="close-dialog-button" data-choice="abandon" onClick={handleAbandonSave}>
                      {ABANDON_SAVE_ACTIONS.abandon}
                    </button>
                    <button className="close-dialog-button" data-choice="cancel" onClick={cancelDialog}>
                      {ABANDON_SAVE_ACTIONS.cancel}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        )}
        {initState === 'error' ? (
          <div className="workspace-main" data-tab="error">
            {vaultErrorPage()}
          </div>
        ) : (
          <div className="workspace-main" data-tab={activeTab}>
            <WorkspaceNav tab={activeTab} onselect={switchTab} />
            <div className="workspace-stage">
              <div
                className={
                  'workspace-split' +
                  (editorVisible ? ' editor-open' : '') +
                  (middleHidden ? ' middle-hidden' : '') +
                  (dragging ? ' dragging' : '')
                }
              >
                <div
                  className="workspace-content"
                  style={editorVisible ? { width: middleHidden ? 0 : contentWidth } : undefined}
                  inert={middleHidden}
                  aria-hidden={middleHidden}
                >
                  <div className="workspace-tab-panel" hidden={activeTab !== 'home'}>
                    <WorkspaceHome
                      store={notes}
                      create={() => newNote(null)}
                      open={(id) => void openNoteById(id)}
                      switchNote={() => void palette?.open('notes')}
                      commands={() => void palette?.open('commands')}
                    />
                  </div>
                  <div className="workspace-tab-panel" hidden={activeTab !== 'browse'}>
                    {dbPath ? (
                      <div className="browse-page" aria-label="资源浏览器">
                        <ExplorerTree
                          store={notes}
                          onfolder={(id) => {
                            notes.selectNode(id);
                            publish();
                          }}
                          oncreate={(parent) => newNote(parent)}
                          onselectnote={(id) => void openNoteById(id)}
                        />
                      </div>
                    ) : (
                      <p className="sidebar-hint">
                        {initState === 'loading' ? '正在打开笔记库…' : '尚未打开笔记库'}
                      </p>
                    )}
                  </div>
                  <div className="workspace-tab-panel" hidden={activeTab !== 'search'}>
                    {SearchPanelComponent && dbPath ? (
                      <div className="search-page" aria-label="全文搜索">
                        <SearchPanelComponent
                          dbPath={dbPath}
                          tree={notes.tree}
                          onopen={(hit) => void handleSearchOpen(hit)}
                          onclose={closeSearch}
                          embedded
                          active={activeTab === 'search'}
                        />
                      </div>
                    ) : (
                      <p className="sidebar-hint">
                        {initState === 'loading' ? '正在打开笔记库…' : '正在加载搜索…'}
                      </p>
                    )}
                  </div>
                  {visitedTabs.trash && (
                    <div className="workspace-tab-panel" hidden={activeTab !== 'trash'}>
                      {dbPath && (
                        <TrashPanel
                          dbPath={dbPath}
                          api={trashApi}
                          onrestore={restoreFromTrash}
                          active={activeTab === 'trash'}
                        />
                      )}
                    </div>
                  )}
                  {visitedTabs.settings && (
                    <div className="workspace-tab-panel" hidden={activeTab !== 'settings'}>
                      <SettingsPage
                        initialSection={settingsSection}
                        settings={settings}
                        vaultPath={vaultPath}
                        dbPath={dbPath}
                        syncServerUrl={shareAvailability.serverUrl || null}
                        onaccountchange={handleAccountChange}
                        accountRevision={accountRevision}
                        accountSyncError={accountSyncError}
                      />
                    </div>
                  )}
                </div>
                {editorVisible && !middleHidden && (
                  <Splitter
                    value={contentWidth}
                    min={LIST_MIN_WIDTH}
                    max={contentMaxWidth}
                    label="调整内容栏宽度"
                    resize={handleContentResize}
                    onDragChange={handleDragChange}
                  />
                )}
                <aside
                  className={'editor-sheet' + (editorVisible ? ' open' : '')}
                  aria-label="笔记编辑与查看"
                  aria-hidden={!editorVisible}
                  inert={!editorVisible}
                >
                  {editorPane()}
                </aside>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }
  return useWorkspaceView;
}

export default function AppShell() {
  const id = useId();
  const [, refresh] = useReducer((n) => n + 1, 0);
  const [useWorkspaceView] = useState(() => createWorkspace(id, refresh));
  return useWorkspaceView();
}
