import { showToast, type ToastTone } from '../../components/toast';
import {
  lazy,
  Suspense,
  useId,
  useState,
  useLayoutEffect,
  useReducer,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKey,
} from 'react';
import { useStore } from '../../stores/externalStore';
import './AppShell.css';
import {
  readReadingPreferences,
  readingStorage,
  writeReadingFullWidth,
  writeReadingWidth,
} from './readingWidth';
import {
  COLLAB_IDENTITY_CHECK_MS,
  collabRoomFor,
  presenceRoomFor,
  shareEntryAvailability,
  tempShareEntryAvailability,
  vaultShareAvailability,
  type CloseChoice,
  CLOSE_PAUSED_ACTIONS,
  type CloseChoiceHandlers,
  resolveCloseChoice,
  type SaveFailureKind,
  saveFailureKind,
  saveFailureMessage,
  confirmAbandonSave,
} from './sessionGuards';
export * from './sessionGuards';
import type { EditorHandle } from '../editor/host';
import { clearNoteScroll, type EditorScrollControl } from './editorScrollMemory';
import { alignEditorElementInView, revealContainingEditorBlock } from '../editor/blockReveal';
import type { Node as PMNode } from 'prosemirror-model';

import WorkspaceNav, { type WorkspaceTab } from './WorkspaceNav';
import { readRailExpanded, writeRailExpanded } from './railMode';
import { Splitter } from './PaneControls';
function motionDuration() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 220;
}
import { WorkspaceNavigation } from './navigation';
import WorkspaceHome from './WorkspaceHome';
import { AI_MAX_WIDTH, AI_MIN_WIDTH, LayoutStore, LIST_MIN_WIDTH, RAIL_MIN_WIDTH, SIDEBAR_MAX_WIDTH } from '../../stores/layout';
import { NotesStore } from '../../stores/notes';
import ExplorerTree from '../explorer/ExplorerTree';
import { findDefaultFolder } from '../explorer/folders';
import { findReusableQuickNote, QUICK_NOTE_TITLE } from '../explorer/quickNew';
import TrashPanel from '../trash/TrashPanel';
import { createTrashApi } from '../trash/trashApi';
import { installCommandPalette, type PaletteController } from '../palette';
import type { TransferKind } from '../export/transfer';
import type { ImportPickKind } from '../export/ImportPickerDialog';
import {
  decodeLocalRef,
  localRefBasename,
  mimeFromFilename,
  type ExportFormat,
} from '../export/note/formats';
import { blankImportParent, destinationTitle, runExport, runImport, type ExportScope } from '../export/transferFlow';
import { openExternal, revealExternal } from './openExternal';
import { exportAttachmentFile } from './attachmentExport';
import { loadNoteAttachmentSizes } from './attachmentSizes';
import type { AttachmentSizeMap } from '../editor/attachment';
import { CommandRegistry, createDefaultCommands } from '../../commands/registry';
import {
  AutosaveConflictError,
  createAutosave,
  createTauriAutosaveBackend,
  draftDisplayTitle,
  draftNoteAvailable,
  initialSaveState,
  isSavePending,
  pendingRecoveryDrafts,
  saveStateUiKey,
  type Autosave,
  type AutosaveBackend,
  type SaveState,
} from '../editor/autosave';
import { getCurrentWindow, type CloseRequestedEvent } from '@tauri-apps/api/window';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { commands } from '../../ipc/bindings';
import type { FlushResult } from '../editor/autosave';
import type { DraftSummaryDto, NodeDto, NoteDto, PreferencesUpdateDto_Serialize, SearchHitDto, SearchTargetDto, SyncStatusDto } from '../../ipc/bindings';
// Account and background sync stay active independently of settings.
import { AccountSync } from '../sync/accountSync';
import { syncApi } from '../sync/syncApi';
import { vaultSyncApi, type VaultChangedPayload } from '../sync/vaultSync';
import { mergeNoteText } from '../sync/noteMerge';
import type { VaultLiveStatusDto } from '../../ipc/bindings';
// N85: the doc-id rule the share entry uses. The panel itself keeps all
// server I/O; the shell only decides whether the entry is usable.
import { docIdForNote } from '../share/shareModel';
import type { PublishNoteResult } from '../share/shareModel';
import { DEFAULT_SERVER_URL } from '../onboarding/defaultServer';
import {
  TempShareApiError,
  createTempShareApi,
  mappingFromCreated,
  normalizeTempShareMapping,
  toTempShareMappingDto,
  type TempShareCreateInput,
  type TempShareMapping,
} from '../share/tempShare';
import { createTempShareSyncer, type TempShareSyncer } from '../share/tempShareSync';
import { tempSharePresenceRoom } from '../share/sharePresence';
// N86: the editor joins a collaboration room for the open note. The shell
// resolves the host-supplied identity (server, access token, role, display
// name) and builds the room descriptor; the editor owns the socket and all
// cursor rendering.
import type { CollabRoomConfig } from '../collab/collabSession';
// Account-wide note-location presence: tells other devices of this account
// which note this device's editor is showing (explorer presence markers).
import { NotePresenceSession, type NotePresencePeer } from '../collab/notePresence';
import { fetchAttachmentServerInfo } from '../sync/attachmentAccess';
import { createAccountAssetResolver, type AttachmentServerInfo } from '../sync/attachmentUrl';
// N63: rebuild the block tree (parent_block_id + sort) before spelling the
// blocks as Markdown. The previous flat join emitted every top-level block
// first and pushed all children to the end of the note.
import { blocksToMarkdown as markdownFromBlocks } from '../editor/blocks';
import { classifyDoc, measureDoc, type DocSize, type LargeDocLevel } from '../editor/large-doc';
// N71: settings page (account, devices, storage, editing, about) and the
// persisted editor timings it controls.
import SettingsPage from '../settings/SettingsPage';
import { settingsApi } from '../settings/devicesApi';
import LoginGate from '../onboarding/LoginGate';
import { clearLoginGateOffline, readLoginGateOffline, shouldShowLoginGate } from '../onboarding/loginGateState';
import { SettingsStore } from '../../stores/settings';
import { readStoredTheme, setTheme, type ThemePreference } from '../../design/theme';
import {
  applyRemotePreferences,
  localPreferencesPayload,
  preferencesNeedInitialPush,
  samePreferencesPayload,
} from '../settings/preferencesSync';
import WorkspaceEditorPane, { VaultErrorPage } from './WorkspaceEditorPane';
import { AiPanelStore } from '../ai/aiPanelStore';
import AiDock from '../ai/AiDock';
import ShellTopBar from './ShellTopBar';
import ShellOverlays from './ShellOverlays';
import { UpdateStore } from '../update/updateService';
import { createUpdateScheduler, type UpdateScheduler } from '../update/updateScheduler';
import {
  DETAIL_TABS,
  EMPTY_COUNT,
  TAB_LABELS,
  isContentTab,
  tabSwitchDirection,
  homeToBrowseHandoff,
  readDetailPreference,
  remoteDocFastPayload,
  writeDetailPreference,
  type DetailTab,
  type EditorHostModule,
  type OutlineItem,
  type SyncDocUpdatePayload,
} from './workspaceModel';

// The prompt (with the Markdown release-notes renderer) loads on demand so it
// stays out of the first-paint bundle.
const UpdatePrompt = lazy(() => import('../update/UpdatePrompt'));

/** True inside the Tauri desktop window (the first-launch gate is desktop-only). */
function isTauriDesktop(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== undefined
  );
}

function createWorkspace(shellId: string, publish: () => void) {
  const layout = new LayoutStore();
  const aiPanel = new AiPanelStore();
  const navigation = new WorkspaceNavigation(layout);
  const notes = new NotesStore();
  const settings = new SettingsStore();
  const updateStore = new UpdateStore();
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
  /** Direction of the last rail-tab switch, consumed by the panel CSS animation. */
  let tabMotion: 'forward' | 'backward' | null = null;
  /** Switch the active tab and remember which way the content should animate. */
  function setActiveTab(next: WorkspaceTab): void {
    const direction = tabSwitchDirection(activeTab, next);
    if (direction !== null) tabMotion = direction;
    activeTab = next;
  }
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
  let sourceDraftMissingWarned = false;
  let editorHost: EditorHostModule | null = null;
  let EditorComponent: EditorHostModule['Editor'] | null = null;
  let SourceModeComponent: typeof import('../editor/source/SourceMode').default | null = null;
  let OutlinePanelComponent: typeof import('../editor/outline/OutlinePanel').default | null = null;
  let WordCountComponent: typeof import('../editor/outline/WordCount').default | null = null;
  let SearchPanelComponent: typeof import('../search/SearchPanel').default | null = null;
  let BacklinksPanelComponent: typeof import('../links/BacklinksPanel').default | null = null;
  let TagsPanelComponent: typeof import('../tags/TagsPanel').default | null = null;
  let MetadataPanelComponent: typeof import('../metadata/MetadataPanel').default | null = null;
  let HistoryPanelComponent: typeof import('../history/HistoryPanel').default | null = null;
  // Synced preferences (theme, editor timings, AI config) live in the vault
  // preferences file; the shell keeps localStorage in step with it.
  let preferencesRevision = 0;
  let preferencesReady = false;
  let lastSyncedPreferences: PreferencesUpdateDto_Serialize | null = null;
  let themePreference: ThemePreference = readStoredTheme();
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
  /** Basename → byte size for the open note's attachments (Markdown omits size). */
  let attachmentSizes: AttachmentSizeMap = {};
  let editorSessionKey = 0,
    editorKey = 0,
    sourceView = false;
  /** Session key whose remembered scroll position must NOT be restored (explicit jump / new note). */
  let scrollRestoreSkipSessionKey: number | null = null;
  /** Hook into the editor pane's scroll-memory controller (mount/unmount lifecycle). */
  const editorScrollHolder: { current: EditorScrollControl | null } = {
    current: null,
  };
  function cancelEditorScrollRestore(): void {
    editorScrollHolder.current?.cancelRestore();
  }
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
  // Realtime note-text channel: a trailing 300ms debounce batches keystrokes
  // so the latest body of the open note travels over the live WebSocket once
  // typing pauses (autosave + `pushLocal` stay as the accuracy fallback).
  // The Markdown body is serialized lazily when the timer fires (not on every
  // keystroke) so a fast typist pays for one serialization per sent frame.
  const NOTE_TEXT_SEND_DEBOUNCE_MS = 300;
  let noteTextTimer: ReturnType<typeof setTimeout> | undefined;
  let noteTextQueued: { uid: string; markdown: string | (() => string) } | null = null;
  // Typing no longer publishes the whole shell per keystroke. The outline and
  // word-count panels are the only render values derived from `currentDoc`, so
  // when the detail panel is open they refresh on a short trailing throttle
  // instead of on every character; hidden details cost zero renders.
  const DOC_DERIVED_PUBLISH_MS = 120;
  let docDerivedTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleDocDerivedPublish(): void {
    if (detailCollapsed) return;
    if (docDerivedTimer !== undefined) return;
    docDerivedTimer = setTimeout(() => {
      docDerivedTimer = undefined;
      publish();
    }, DOC_DERIVED_PUBLISH_MS);
  }
  function cancelDocDerivedPublish(): void {
    if (docDerivedTimer !== undefined) {
      clearTimeout(docDerivedTimer);
      docDerivedTimer = undefined;
    }
  }
  let closeDialog: { reason: 'conflict' | 'error'; resolve: (choice: CloseChoice) => void } | null = null;
  let lastSaveFailureKind: SaveFailureKind | null = null;
  let abandonDialog = false;
  // Crash-draft recovery prompt (startup, list_drafts → pendingRecoveryDrafts).
  let recoveryDrafts: DraftSummaryDto[] = [];
  let recoveryPromptOpen = false;
  let recoveryBusyId: number | null = null;
  const recoveryDialogId = `${shellId}-recovery-title`;
  const abandonDialogControl = {
    get abandonDialog() {
      return abandonDialog;
    },
    set abandonDialog(open: boolean) {
      abandonDialog = open;
      publish();
    },
  };
  const closeDialogTitleId = `${shellId}-close-title`;
  const abandonDialogTitleId = `${shellId}-abandon-title`;
  function tick() {
    publish();
    return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function setNotice(message: string, tone: ToastTone): void {
    showToast(message, tone);
    publish();
  }

  /* ---------------------------------------------------------------------- */
  /* Synced preferences (theme / editor timings / AI config)                */
  /* ---------------------------------------------------------------------- */

  /** Push the local theme + editor timings into the vault preferences file. */
  async function pushLocalPreferences(force = false): Promise<void> {
    const payload = localPreferencesPayload(readStoredTheme(), settings);
    if (!force && samePreferencesPayload(payload, lastSyncedPreferences)) return;
    try {
      const envelope = await commands.preferencesUpdate(payload);
      if (envelope.status === 'ok') {
        const data = envelope.data;
        lastSyncedPreferences = {
          theme: data.theme,
          editor: {
            autosave_delay_ms: data.editor.autosave_delay_ms,
            snapshot_interval_ms: data.editor.snapshot_interval_ms,
            first_line_indent: data.editor.first_line_indent,
          },
        };
        preferencesRevision += 1;
      }
    } catch {
      /* browser build or no vault open: local settings still apply */
    }
  }

  /** Pull synced preferences from the vault file and apply them locally. */
  async function syncPreferencesFromBackend(): Promise<void> {
    try {
      const envelope = await commands.preferencesGet();
      if (envelope.status !== 'ok') {
        preferencesReady = true;
        return;
      }
      const prefs = envelope.data;
      if (preferencesNeedInitialPush(prefs)) {
        preferencesReady = true;
        await pushLocalPreferences(true);
        return;
      }
      const changed = applyRemotePreferences(prefs, {
        settings,
        applyTheme: (next) => {
          setTheme(next);
          themePreference = next;
        },
      });
      themePreference = readStoredTheme();
      lastSyncedPreferences = localPreferencesPayload(themePreference, settings);
      preferencesReady = true;
      // Only re-render the workspace when something actually changed: a
      // no-op sync check must not publish to the whole AppShell tree.
      if (changed) {
        preferencesRevision += 1;
        publish();
      }
    } catch {
      preferencesReady = true;
    }
  }

  function syncPreferencesToBackend(): void {
    if (!preferencesReady) return;
    void pushLocalPreferences();
  }

  /**
   * Tell the user that a save was skipped because the source view has not
   * produced its draft yet (N59). The placeholder document must never be
   * serialized: for a >5 MB note it is empty.
   */
  function warnSourceDraftMissing(): void {
    if (sourceDraftMissingWarned) return;
    sourceDraftMissingWarned = true;
    setNotice('源码视图尚未就绪，已暂停保存；笔记原文未被覆盖。', 'error');
  }

  /* ---------------------------------------------------------------------- */
  /* Vault bootstrap                                                        */
  /* ---------------------------------------------------------------------- */

  async function bootstrapVault(path: string | null): Promise<void> {
    const generation = (initGeneration += 1);
    // Preferences belong to the vault being opened: re-read them below.
    preferencesReady = false;
    lastSyncedPreferences = null;
    // A vault switch invalidates the tag cross-filter: its ids belong to the
    // previous index, so the badge and the narrowed list must not survive.
    tagFilterIds = null;
    notes.setFilterNoteIds(null);
    // Drafts belong to the vault being left; never show a stale recovery list.
    recoveryDrafts = [];
    recoveryPromptOpen = false;
    recoveryBusyId = null;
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
      await loadTempShares(info.db_path);
      if (generation !== initGeneration) return;
      // Browser build: learn the server origin/token before any note mounts so
      // images and attachment cards resolve against the server from frame one.
      await refreshWebAttachmentAccess();
      if (generation !== initGeneration) return;
      initState = 'ready';
      publish();
      // Pull synced preferences (or seed the file from local settings on a
      // vault that never saved them) before account/sync work starts.
      void syncPreferencesFromBackend();
      await accountSync.signedIn();
      await refreshRailAccount();
      // Reconnect the live whole-vault channel when this account already
      // completed its first sync on this machine.
      void startVaultLiveForAccount();
      // First launch of a brand-new vault: offer browser login (or offline).
      void checkLoginGate(generation);
      // Crash snapshots from the previous session are offered once startup
      // has settled (never blocks the shell; errors are silently ignored).
      void checkRecoveryDrafts(info.db_path, generation);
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

  /** Whether the first-launch login gate should cover the workspace. */
  async function checkLoginGate(generation: number): Promise<void> {
    if (readLoginGateOffline()) {
      loginGateOpen = false;
      return;
    }
    try {
      const info = await commands.accountInfo();
      if (generation !== initGeneration) return;
      loginGateOpen = shouldShowLoginGate(info, readLoginGateOffline());
      publish();
    } catch {
      /* no account info outside a Tauri webview */
    }
  }

  function closeLoginGate(): void {
    loginGateOpen = false;
    publish();
    void refreshRailAccount();
  }

  function reportLoadError(message: string): void {
    lazyError = message;
    showToast(message, 'error');
  }

  async function ensureEditorHost(): Promise<boolean> {
    if (editorHost) return true;
    try {
      const module = await import('../editor/host');
      editorHost = module;
      EditorComponent = module.Editor;
      return true;
    } catch (error) {
      reportLoadError(`编辑器加载失败：${errorMessage(error)}`);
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
        reportLoadError(`源码模式加载失败：${errorMessage(error)}`);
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
        reportLoadError(`大纲面板加载失败：${errorMessage(error)}`);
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
      reportLoadError(`搜索面板加载失败：${errorMessage(error)}`);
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
      reportLoadError(`反向链接面板加载失败：${errorMessage(error)}`);
    }
    publish();
  }

  async function ensureTagsPanel(): Promise<void> {
    if (TagsPanelComponent) return;
    try {
      const module = await import('../tags/TagsPanel');
      TagsPanelComponent = module.default;
    } catch (error) {
      reportLoadError(`标签面板加载失败：${errorMessage(error)}`);
    }
    publish();
  }

  async function ensureMetadataPanel(): Promise<void> {
    if (MetadataPanelComponent) return;
    try {
      const module = await import('../metadata/MetadataPanel');
      MetadataPanelComponent = module.default;
    } catch (error) {
      reportLoadError(`属性面板加载失败：${errorMessage(error)}`);
    }
    publish();
  }

  async function ensureHistoryPanel(): Promise<void> {
    if (HistoryPanelComponent) return;
    try {
      const module = await import('../history/HistoryPanel');
      HistoryPanelComponent = module.default;
    } catch (error) {
      reportLoadError(`历史版本面板加载失败：${errorMessage(error)}`);
    }
    publish();
  }

  function openAiSettings(): void {
    // The docked AI column is persistent across tabs/pages: navigating to
    // settings keeps it open instead of closing it.
    settingsSection = 'ai';
    if (activeTab === 'settings') {
      visitedTabs.settings = true;
      publish();
    } else {
      switchTab('settings');
    }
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
    } else if (detailTab === 'metadata') {
      void ensureMetadataPanel();
    } else if (detailTab === 'history') {
      void ensureHistoryPanel();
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
    else if (detailTab === 'metadata') void ensureMetadataPanel();
    else if (detailTab === 'history') void ensureHistoryPanel();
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
    const previousUiKey = saveStateUiKey(saveState);
    saveState = next;
    // `change()` dispatches on every keystroke and only bumps `revision`; the
    // save chip/banner read status + pending + error. Publishing the whole
    // shell for each of those edits made every key stroke render AppShell
    // twice (edit + autosave) without changing a single pixel.
    if (saveStateUiKey(next) !== previousUiKey) publish();
    if (next.status === 'saved' && !wasSaved) {
      // Keep the list summary (updated-at ordering) in step with the save;
      // `mtime` is the note's `updated_at` stamp.
      if (showedNoteId !== null && next.version) {
        notes.patchSavedNote(showedNoteId, next.version);
      }
      // Let live embed cards refresh content whose source note just changed.
      if (showedNoteId !== null && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent('znotes:note-saved', { detail: { noteId: showedNoteId } }),
        );
      }
      // N83 write path: a successful save is a local edit that must enter the
      // sync outbox. Fire-and-forget: a sync hiccup (no session configured, a
      // queue write error) must never turn a successful save into a failure.
      // Once whole-vault sync is active for this account, the legacy
      // single-document `/sync` path is bypassed (the backend ignores it too),
      // so do not queue there: the vault live channel carries the edit.
      if (
        showedNoteId !== null &&
        !wholeVaultSyncReady &&
        typeof autosave?.lastSavedContent === 'string'
      ) {
        void syncApi.enqueueLocal(showedNoteId, autosave.lastSavedContent).catch(() => {
          /* queueing is best-effort; the note is already durable on disk */
        });
      }
      // Whole-vault sync: tell the live channel a local edit landed so it can
      // push when connected. Fire-and-forget and a no-op before first sync.
      if (showedNoteId !== null) {
        void vaultSyncApi.pushLocal().catch(() => {
          /* the background channel re-checks the fingerprint anyway */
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
      // Collaborator conflicts: before surfacing the conflict banner, read the
      // remote body, merge it line by line with the local text (local typing
      // wins overlapping lines because its stamp is "now"), fold the merged
      // document into the open editor, send it back over the realtime channel
      // and retry the save against the remote version. Returning null keeps
      // the banner fallback when the editor cannot fold the result.
      autoMerge: async ({ content }) => {
        const live = autosave;
        if (!live || live !== controller) return null;
        const liveEditor = editorRef;
        if (
          !editorHost ||
          typeof liveEditor?.applyRemoteDocument !== 'function' ||
          sourceView ||
          largeDocLevel === 'huge'
        ) {
          return null;
        }
        const fresh = (await notes.readNote(noteId)) ?? (await notes.openNote(noteId));
        if (!fresh || fresh.node.id !== noteId || live !== autosave) return null;
        const remoteMarkdown = markdownFromBlocks(fresh.blocks);
        const remoteVersion = fresh.node.updated_at;
        const base = live.lastSavedContent ?? null;
        // `content` is what the refused save carried; while it waited, the
        // editor may already hold newer text or a fold-in of the remote body.
        // Merge with what the editor shows now so that a stale copy can never
        // overwrite merged or newer typing.
        let localText = content;
        try {
          if (currentDoc) {
            localText =
              currentDoc === openedDoc
                ? openedMarkdown
                : editorHost.editorDocToMarkdown(currentDoc).markdown;
          }
        } catch {
          localText = content;
        }
        const merged = mergeNoteText(base, localText, remoteMarkdown, new Date().toISOString(), remoteVersion);
        if (merged !== localText) {
          try {
            const doc = editorHost.markdownToEditorDoc(merged).doc;
            currentDoc = doc;
            openedDoc = doc;
            openedMarkdown = merged;
            hugePlaceholderDoc = false;
            publish();
            liveEditor.applyRemoteDocument(doc);
          } catch {
            return null;
          }
        }
        queueRealtimeNote(note.node.uid, merged);
        return { content: merged, version: remoteVersion };
      },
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
      setNotice('当前笔记尚未保存，请先处理保存冲突或重试，再离开源码模式。', 'warning');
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
    attachmentSizes = {};
    showedNoteId = null;
    lastSaveFailureKind = null;
    saveState = initialSaveState();
    editorSessionKey += 1;
    notes.selectNote(null);
    notes.selectNode(null);
    notes.activeNote = null;
    layout.selectNote(null);
    setNotice('已放弃未保存的更改，并从这篇笔记离开。', 'info');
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
    flushRealtimeNote();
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
        setNotice('未能保存，窗口保持打开。请先处理保存冲突或重试。', 'error');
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
        setNotice('当前笔记尚未保存，请稍后再试。', 'warning');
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

  /** Drop any queued realtime note edit (switching/closing a note, unmount). */
  function clearNoteTextSend(): void {
    if (noteTextTimer !== undefined) clearTimeout(noteTextTimer);
    noteTextTimer = undefined;
    noteTextQueued = null;
  }

  /**
   * Send the queued realtime note edit immediately (page hidden, window
   * blurred, note switch/close, source-mode switch, unload). Clears the
   * pending timer first so the same edit is never sent twice.
   */
  function flushRealtimeNote(): void {
    if (noteTextTimer !== undefined) clearTimeout(noteTextTimer);
    noteTextTimer = undefined;
    const queued = noteTextQueued;
    noteTextQueued = null;
    if (!queued) return;
    let body: string;
    try {
      body = typeof queued.markdown === 'function' ? queued.markdown() : queued.markdown;
    } catch {
      return;
    }
    void vaultSyncApi.sendNote?.(queued.uid, body).catch(() => {
      /* autosave + the periodic reconcile still converge the vault */
    });
  }

  /**
   * Queue the latest body of `noteUid` for the realtime `note-text` channel.
   *
   * Only active once whole-vault sync owns the account, for a real open note,
   * when this editor may edit (not a read-only collaborator) and not for the
   * >5 MB placeholder document. Fire-and-forget: a failed send is covered by
   * autosave's `pushLocal` and the periodic whole-vault reconcile.
   */
  function queueRealtimeNote(noteUid: string, markdown: string | (() => string)): void {
    if (!wholeVaultSyncReady) return;
    if (!noteUid) return;
    if (collabIdentity?.role === 'read') return;
    noteTextQueued = { uid: noteUid, markdown };
    if (noteTextTimer !== undefined) clearTimeout(noteTextTimer);
    noteTextTimer = setTimeout(() => {
      noteTextTimer = undefined;
      flushRealtimeNote();
    }, NOTE_TEXT_SEND_DEBOUNCE_MS);
  }

  function handleEditorChange(doc: PMNode): void {
    // `onchange` only fires for local transactions that changed the document,
    // and a changed ProseMirror document is always a new immutable node. A
    // reference check replaces the O(document) structural equality scan that
    // used to run on every keystroke.
    const same = currentDoc === doc;
    const wasEmpty = currentDoc === null;
    currentDoc = doc;
    // Do not publish the whole shell per keystroke: the only render values
    // derived from `currentDoc` are the outline/word-count panels (and the
    // "a note is open" switch, which only changes on the first document).
    if (wasEmpty && !same) publish();
    else if (!same) scheduleDocDerivedPublish();
    if (!same) autosave?.change();
    if (!same && notes.activeNote) scheduleTempSharePush(notes.activeNote.node.id);
    if (!same && wholeVaultSyncReady && notes.activeNote && largeDocLevel !== 'huge' && editorHost) {
      // Serialize when the debounce timer fires: repeated keystrokes inside
      // the window only keep the latest document, and the callback reads the
      // freshest `currentDoc` rather than the keystroke's snapshot.
      queueRealtimeNote(notes.activeNote.node.uid, () =>
        editorHost ? editorHost.editorDocToMarkdown(currentDoc ?? doc).markdown : '',
      );
    }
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
    // A fresh parse always yields a new immutable node; comparing by identity
    // avoids an O(document) structural equality scan on every source edit.
    if (currentDoc !== doc) currentDoc = doc;
    const draft = sourceModeRef?.currentMarkdown?.();
    if (typeof draft !== 'string') return;
    if (wholeVaultSyncReady && notes.activeNote && largeDocLevel !== 'huge') {
      queueRealtimeNote(notes.activeNote.node.uid, draft);
    }
    const controller = autosave;
    if (!controller) return;
    if (draft === controller.lastSavedContent) return;
    controller.change();
    if (notes.activeNote) scheduleTempSharePush(notes.activeNote.node.id);
  }

  function handleSourceModeChange(active: boolean): void {
    // SourceMode stays mounted and owns its session; the host only mirrors the
    // mode so the toolbar button reflects it (and never unmounts the view
    // while unsaved source text is inside the session).
    sourceView = active;
    // Entering/leaving source mode replaces the editable surface: send any
    // edit still waiting on the debounce now, while its source is current,
    // instead of letting it fire after the switch.
    flushRealtimeNote();
    publish();
  }

  /* ---------------------------------------------------------------------- */
  /* Note opening                                                           */
  /* ---------------------------------------------------------------------- */

  async function loadNoteDocument(
    note: NoteDto,
    options: {
      recreateAutosave?: boolean;
      overrideMarkdown?: string;
      skipScrollRestore?: boolean;
    } = {},
  ): Promise<void> {
    clearNoteTextSend();
    const { recreateAutosave = true, overrideMarkdown, skipScrollRestore = false } = options;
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
    scrollRestoreSkipSessionKey = skipScrollRestore ? editorSessionKey : null;
    publish();

    const ready = await ensureEditorHost();
    if (!ready || generation !== documentGeneration) return;

    // `overrideMarkdown` is the crashed-draft recovery path: the editor shows
    // the draft body while autosave keeps the on-disk body as its baseline and
    // the note's current version as `expected_mtime`, so restoring is a normal
    // versioned save. Every ordinary open uses the stored blocks.
    const markdown = overrideMarkdown ?? markdownFromBlocks(note.blocks);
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
      reportLoadError(`无法解析笔记内容：${errorMessage(error)}`);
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
    // Attachment sizes are not stored in Markdown, so recover them from the
    // vault database alongside the directory (failure degrades to an empty map).
    noteDir = null;
    noteDirReady = false;
    attachmentSizes = {};
    const path = notes.dbPath;
    if (path) {
      const [directoryResult, sizes] = await Promise.all([
        commands.noteDirectory(path, noteId).catch(() => null),
        loadNoteAttachmentSizes(path, noteId),
      ]);
      if (generation !== documentGeneration) return;
      noteDir = directoryResult && directoryResult.status === 'ok' ? directoryResult.data : null;
      attachmentSizes = sizes;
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
    const tempMapping = tempShareMappings.find((item) => item.note_id === noteId);
    if (tempMapping) void syncTempShareMapping(tempMapping).catch(() => undefined);
  }

  /* ---------------------------------------------------------------------- */
  /* Crash-draft recovery (startup)                                         */
  /* ---------------------------------------------------------------------- */

  /**
   * Ask the backend for crash snapshots newer than their notes and offer them.
   *
   * Runs after the vault is ready, never blocks startup, and ignores listing
   * failures (the recovery prompt is an enhancement, not a prerequisite).
   */
  async function checkRecoveryDrafts(dbPath: string, generation: number): Promise<void> {
    try {
      const envelope = await commands.listDrafts(dbPath);
      if (generation !== initGeneration) return;
      if (envelope.status === 'error') return;
      const pending = pendingRecoveryDrafts(envelope.data ?? []);
      if (pending.length === 0) return;
      recoveryDrafts = pending;
      recoveryPromptOpen = true;
      publish();
    } catch {
      // Listing drafts is advisory; a failed read must never block the app.
    }
  }

  function removeRecoveryDraft(noteId: number): void {
    recoveryDrafts = recoveryDrafts.filter((draft) => draft.note_id !== noteId);
    if (recoveryDrafts.length === 0) recoveryPromptOpen = false;
    publish();
  }

  /** "稍后处理": hide the prompt; the snapshots stay on disk for next launch. */
  function dismissRecoveryPrompt(): void {
    recoveryPromptOpen = false;
    publish();
  }

  /**
   * Load a crashed draft into its note and save it through the normal
   * versioned autosave path.
   *
   * The note is opened first (flushing any current note through the existing
   * leave gate), then re-loaded with the draft markdown in place of the stored
   * body. Autosave's baseline remains the on-disk body/version, so the
   * following `change()` + `flush()` writes the draft as an ordinary save and
   * its success deletes the snapshot file. A save conflict/failure leaves the
   * existing banner in charge; the recovered text stays in the editor.
   */
  async function restoreRecoveryDraft(draft: DraftSummaryDto): Promise<void> {
    if (recoveryBusyId !== null) return;
    const path = notes.dbPath;
    if (!path) return;
    const title = draftDisplayTitle(draft);
    if (!draftNoteAvailable(draft)) {
      setNotice(`《${title}》的原笔记已不存在，无法恢复草稿。`, 'error');
      return;
    }
    recoveryBusyId = draft.note_id;
    publish();
    try {
      const envelope = await commands.readDraft(path, draft.note_id);
      if (envelope.status === 'error') {
        setNotice(`无法读取草稿：${envelope.error.message}`, 'error');
        return;
      }
      if (!envelope.data) {
        removeRecoveryDraft(draft.note_id);
        setNotice('该草稿已不存在。', 'warning');
        return;
      }
      const content = envelope.data.content;
      const alreadyOpen = showedNoteId === draft.note_id && currentDoc !== null;
      if (alreadyOpen) {
        // The target note is the one on screen: flush its pending edits (or
        // surface a conflict/error gate) before the draft replaces the view.
        if (!(await settleEditor())) {
          setNotice('当前笔记有未保存的更改，请先处理保存提示后再恢复草稿。', 'warning');
          return;
        }
      } else {
        await openNoteById(draft.note_id);
      }
      let active = notes.activeNote;
      if (!active || active.node.id !== draft.note_id || showedNoteId !== draft.note_id) {
        setNotice(`无法打开《${title}》，草稿仍保留。`, 'error');
        return;
      }
      // Re-read the stored note so the autosave baseline/version match disk
      // (especially after settling the already-open note just above).
      const fresh = await notes.readNote(draft.note_id);
      if (fresh) active = fresh;
      await loadNoteDocument(active, { overrideMarkdown: content });
      if (showedNoteId !== draft.note_id || !currentDoc) {
        setNotice(`无法载入《${title}》的草稿，草稿仍保留。`, 'error');
        return;
      }
      const controller = autosave;
      if (!controller) {
        setNotice('编辑器尚未就绪，草稿未恢复。', 'error');
        return;
      }
      if (sourceView) {
        // A >5 MiB note opens straight in source mode: the source session
        // carries the draft and reports the change itself, so do not flush the
        // placeholder baseline here.
        removeRecoveryDraft(draft.note_id);
        setNotice(`已恢复《${title}》的草稿，正在载入源码视图。`, 'success');
        return;
      }
      controller.change();
      const result = await controller.flush();
      removeRecoveryDraft(draft.note_id);
      if (result.saved) setNotice(`已恢复《${title}》的草稿并保存。`, 'success');
      else setNotice('草稿已载入，但尚未保存成功，请查看保存提示。', 'warning');
    } catch (error) {
      setNotice(`恢复草稿失败：${errorMessage(error)}`, 'error');
    } finally {
      recoveryBusyId = null;
      publish();
    }
  }

  /** Delete one snapshot from disk and drop it from the recovery prompt. */
  async function discardRecoveryDraft(draft: DraftSummaryDto): Promise<void> {
    if (recoveryBusyId !== null) return;
    const path = notes.dbPath;
    if (!path) return;
    recoveryBusyId = draft.note_id;
    publish();
    try {
      const envelope = await commands.discardDraft(path, draft.note_id);
      if (envelope.status === 'error') {
        setNotice(`无法丢弃草稿：${envelope.error.message}`, 'error');
        return;
      }
      removeRecoveryDraft(draft.note_id);
    } catch (error) {
      setNotice(`无法丢弃草稿：${errorMessage(error)}`, 'error');
    } finally {
      recoveryBusyId = null;
      publish();
    }
  }

  function retryOpenNote(): void {
    const note = notes.activeNote;
    if (note) void loadNoteDocument(note);
  }

  function clearFilterExcludingNote(noteId: number): void {
    if (notes.filterNoteIds && !notes.filterNoteIds.has(noteId)) {
      tagFilterIds = null;
      notes.setFilterNoteIds(null);
      setNotice('当前笔记不在标签筛选结果中，已清除筛选。', 'info');
    }
  }

  function markEditorOpen(): void {
    if (activeTab === 'trash' || activeTab === 'settings') setActiveTab('browse');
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
    flushRealtimeNote();
    editorScrollHolder.current?.flushSave();
    markEditorClosed();
    navigation.focused = false;
    publish();
  }

  async function openNoteById(
    noteId: number,
    options: { skipScrollRestore?: boolean } = {},
  ): Promise<void> {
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
    // Persist the outgoing note's scroll position before the scroller remounts.
    editorScrollHolder.current?.flushSave();
    // Send a debounced edit for the note being left while it is still current
    // (the lazy thunk reads `currentDoc` of the outgoing note).
    flushRealtimeNote();

    currentDoc = null;
    showedNoteId = null;
    noteDir = null;
    noteDirReady = false;
    attachmentSizes = {};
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
      setNotice(notes.error ?? '无法打开这条笔记', 'error');
      return;
    }
    clearFilterExcludingNote(noteId);
    // Persist only after the note actually loaded, so a stale id never wins
    // over a valid previous selection on the next launch.
    layout.selectNote(noteId);
    await loadNoteDocument(note, { skipScrollRestore: options.skipScrollRestore });
  }

  async function openNoteFromPalette(noteId: number): Promise<void> {
    await openNoteById(noteId);
  }

  /* ---------------------------------------------------------------------- */
  /* Full-text search (N23)                                                 */
  /* ---------------------------------------------------------------------- */

  async function openSearch(): Promise<void> {
    if (!notes.dbPath) {
      setNotice('尚未打开笔记库，无法搜索。', 'warning');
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

  /**
   * Open a search hit, then try to scroll the editor to the matched target.
   *
   * A body hit can carry several targets (`targets`, one per matching block);
   * the clicked target's snippet (falling back to `hit.snippet`) is passed to
   * {@link locateSearchHit} along with its index and `anchor` — the zero-based
   * highlighted span inside the snippet that this target stands for (a
   * window's leading context may hold other matches before it).
   */
  async function handleSearchOpen(
    hit: SearchHitDto,
    target?: SearchTargetDto,
    targetIndex?: number,
  ): Promise<void> {
    // The panel passes the clicked target's index explicitly so identical
    // snippets in sibling targets still resolve to distinct occurrences; a
    // legacy caller without an index falls back to the snippet lookup.
    const index =
      typeof targetIndex === 'number' && targetIndex >= 0
        ? targetIndex
        : target
          ? Math.max(0, (hit.targets ?? []).findIndex((item) => item.snippet === target.snippet))
          : 0;
    await openNoteById(hit.node_id, { skipScrollRestore: true });
    if (hit.matched === 'body') {
      await locateSearchHit(target?.snippet ?? hit.snippet, index, target?.anchor ?? 0);
    }
  }

  /**
   * Best-effort smooth scroll to the body text of a search target (N23 rework).
   *
   * The needle comes from the escaping-aware snippet parser — not a raw
   * `/\[([^\]]+)\]/`, which grabbed `link` from `see [link](url)` or `0` from
   * `array[0]`. The rendered body can split one phrase across several text
   * nodes (bold/links), so `indexOf` per node misses it; we concatenate the
   * editor text, pick the occurrence whose surrounding sentence best matches
   * the snippet (`locateSnippetMatch`), build a Range spanning whichever nodes
   * it covers, then smoothly scroll the editor's scroll container so the hit
   * sits near the middle of the viewport. If the needle is absent we scroll
   * nothing rather than jumping to the wrong place.
   */
  async function locateSearchHit(
    markedSnippet: string,
    targetIndex = 0,
    anchorIndex = 0,
  ): Promise<void> {
    cancelEditorScrollRestore();
    const { locateSnippetMatch, snippetNeedle, snippetNeedleAt } = await import('../search/searchLogic');
    // Anchor first: the target's own highlighted span. Fall back to the last
    // span for legacy snippets that carry no usable anchor index.
    const needle = snippetNeedleAt(markedSnippet, anchorIndex) ?? snippetNeedle(markedSnippet);
    if (!needle) return;
    const reduceMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let attempts = 0;
    const attempt = (): boolean => {
      const root = document.querySelector<HTMLElement>('.editor-body');
      const scroller = document.querySelector<HTMLElement>('.editor-sheet .editor-scroll');
      if (!root || root.closest('[hidden]')) return false;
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
        const index = locateSnippetMatch(full, markedSnippet, targetIndex, anchorIndex);
        if (index === null) return attempts > 60;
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
        if (!from || !to) return true;

        const range = document.createRange();
        range.setStart(from.node, from.offset);
        range.setEnd(to.node, to.offset);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        const anchor = (from.node.parentElement ?? root) as HTMLElement;
        revealContainingEditorBlock(anchor, 3200);
        if (scroller) {
          void alignEditorElementInView(scroller, anchor, {
            desiredOffset: Math.max(8, scroller.clientHeight / 2 - 40),
            maxPasses: 6,
          });
        } else {
          anchor.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' });
        }
        return true;
      } catch {
        // Locating the block is best-effort; opening the note is the contract.
        return true;
      }
    };
    const schedule = (): void => {
      if (attempt()) return;
      attempts += 1;
      if (attempts > 120) return;
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(schedule);
      else setTimeout(schedule, 16);
    };
    await tick();
    schedule();
  }

  /** Focus the editor body once the lazily loaded ProseMirror surface mounts. */
  function focusEditorBodyWhenReady(noteId: number): void {
    let attempts = 0;
    const attempt = (): void => {
      if (showedNoteId !== noteId) return;
      const target = document.querySelector<HTMLElement>('.editor-sheet .editor-body .ProseMirror');
      if (target) {
        target.focus();
        return;
      }
      attempts += 1;
      if (attempts > 30) return;
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(attempt);
      else setTimeout(attempt, 16);
    };
    attempt();
  }

  function defaultNewNoteParent(): number | null {
    const selected = notes.tree.find(({ node }) => node.id === notes.selectedNodeId)?.node;
    if (selected?.node_type === 'folder') return selected.id;
    if (selected?.parent_id != null) return selected.parent_id;
    // The root level holds folders only: new notes default to the 默认 folder.
    return findDefaultFolder(notes.tree)?.id ?? null;
  }

  /**
   * Create a blank note in `target` without asking for a title, open it in the
   * editor and focus the body. Every "new note" entry point and the rail's
   * 快速新建 share this path; a null target falls back to the 默认 folder and
   * the backend recreates that folder when it is missing.
   */
  async function createNoteQuickly(target: number | null, failureNotice: string): Promise<void> {
    if (!notes.dbPath || creating) return;
    if (!isContentTab(activeTab)) switchTab('browse');
    const folderId = target ?? findDefaultFolder(notes.tree)?.id ?? null;
    if (folderId !== null) {
      const folder = notes.tree.find(({ node }) => node.id === folderId)?.node;
      if (folder?.node_type !== 'folder') {
        setNotice('请选择一个文件夹。', 'warning');
        return;
      }
    }
    creating = true;
    publish();
    try {
      if (!(await settleEditor())) return;
      const note = await notes.createNote(folderId, '未命名笔记', { activate: false });
      if (!note) {
        setNotice(notes.error ?? failureNotice, 'error');
        return;
      }
      await openNoteById(note.node.id, { skipScrollRestore: true });
      focusEditorBodyWhenReady(note.node.id);
    } finally {
      creating = false;
      publish();
    }
  }

  function newNote(parent: number | null = defaultNewNoteParent()): void {
    void createNoteQuickly(parent, '新建笔记失败');
  }

  /**
   * Rail "快速新建": open the newest blank quick note in the 默认 folder when
   * one exists (so repeated clicks never pile up empty notes), otherwise
   * create one there. Ordinary new-note entry points always create.
   */
  async function quickNew(): Promise<void> {
    if (!notes.dbPath || creating) return;
    if (!isContentTab(activeTab)) switchTab('browse');
    creating = true;
    publish();
    try {
      if (!(await settleEditor())) return;
      const reusable = await findReusableQuickNote(notes.tree, (id) => notes.readNote(id));
      if (reusable) {
        notes.reveal(reusable.node.id);
        await openNoteById(reusable.node.id, { skipScrollRestore: true });
        focusEditorBodyWhenReady(reusable.node.id);
        return;
      }
      const folderId = findDefaultFolder(notes.tree)?.id ?? null;
      const note = await notes.createNote(folderId, QUICK_NOTE_TITLE, { activate: false });
      if (!note) {
        setNotice(notes.error ?? '快速新建失败', 'error');
        return;
      }
      await openNoteById(note.node.id, { skipScrollRestore: true });
      focusEditorBodyWhenReady(note.node.id);
    } finally {
      creating = false;
      publish();
    }
  }

  async function moveActiveNoteToFolder(folderId: number): Promise<boolean> {
    const note = notes.activeNote;
    if (!note) return false;
    const ok = await notes.moveNode(note.node.id, folderId);
    if (!ok) setNotice(notes.error ?? '移动失败', 'error');
    publish();
    return ok;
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
      setNotice('当前笔记尚未保存，请先处理保存提示。', 'warning');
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
    // A note opened from Home carries into Browse: keep the split editor open
    // and ask the explorer to reveal that note (expand ancestors in tree mode,
    // or switch the file-manager listing to its folder, then select + scroll).
    const browseHandoffNoteId = homeToBrowseHandoff(
      activeTab,
      next,
      editorOpenTabs.home,
      notes.activeNote?.node.id ?? null,
      showedNoteId,
    );
    if (fromContent && !toContent) lastEditorTab = activeTab;
    setActiveTab(next);
    if (browseHandoffNoteId !== null) {
      editorOpenTabs.browse = true;
      notes.reveal(browseHandoffNoteId);
    }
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

  let settingsSection: 'appearance' | 'ai' | 'account' = 'appearance';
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
      setNotice(`无法打开文件：${errorMessage(error)}`, 'error');
    }
  }

  async function handleRevealUrl(url: string, filename: string): Promise<void> {
    if (!url) return;
    try {
      await revealExternal(url, filename);
    } catch (error) {
      setNotice(`无法在文件夹中显示文件：${errorMessage(error)}`, 'error');
    }
  }

  async function handleExportAttachment(url: string, filename: string): Promise<void> {
    if (!url) return;
    try {
      const exported = await exportAttachmentFile(url, filename);
      if (exported) setNotice(`已导出附件：${filename}`, 'success');
    } catch (error) {
      setNotice(`无法导出附件：${errorMessage(error)}`, 'error');
    }
  }

  let noteExportBusy = false;

  /**
   * Export the open note (current, possibly unsaved editor content) from the
   * "…" menu's "导出为" submenu. Formats are rendered lazily on the shared
   * frontend; desktop uses a native save dialog + `write_export_file`, while
   * the browser build downloads a Blob.
   */
  async function handleExportNote(format: ExportFormat): Promise<void> {
    if (noteExportBusy) return;
    const note = notes.activeNote;
    if (!note) return;
    const noteId = note.node.id;
    const title = (note.node.title || '').trim() || '未命名';
    const markdown = currentNoteMarkdownForTemp(noteId) ?? '';
    noteExportBusy = true;
    try {
      const { exportNoteToFile, blobToDataUrl } = await import('../export/note/noteExportRun');
      const result = await exportNoteToFile(
        { format, title, markdown },
        {
          resolveImage: async (href) => {
            if (isTauriDesktop()) {
              const dbPath = notes.dbPath;
              if (!dbPath) return null;
              try {
                const response = await commands.readNoteAttachmentData(dbPath, noteId, href);
                if (response.status === 'error') return null;
                const { base64, mime, filename } = response.data;
                if (!base64) return null;
                const resolvedMime = mime || 'application/octet-stream';
                return {
                  dataUrl: `data:${resolvedMime};base64,${base64}`,
                  mime: resolvedMime,
                  filename,
                };
              } catch {
                return null;
              }
            }
            let access = webAttachmentAccess;
            if (!access) {
              const next = await fetchAttachmentServerInfo();
              if (next) {
                webAttachmentAccess = next;
                access = next;
              }
            }
            if (!access) return null;
            const url = createAccountAssetResolver(access.baseUrl, access.token)(href);
            if (!url) return null;
            try {
              const response = await fetch(url);
              if (!response.ok) return null;
              const blob = await response.blob();
              if (!blob.size) return null;
              const filename = localRefBasename(decodeLocalRef(href)) || undefined;
              return {
                dataUrl: await blobToDataUrl(blob),
                mime: blob.type || (filename ? mimeFromFilename(filename) : undefined),
                filename,
              };
            } catch {
              return null;
            }
          },
        },
      );
      if (result) setNotice(`已导出 ${result.formatName}：${result.filename}`, 'success');
    } catch (error) {
      setNotice(`导出失败：${errorMessage(error)}`, 'error');
    } finally {
      noteExportBusy = false;
    }
  }

  function jumpToHeading(item: OutlineItem): void {
    cancelEditorScrollRestore();
    editorRef?.scrollToPosition?.(item.pos);
  }

  /**
   * Scroll to a heading in the note that just opened from a `[[Title#Heading]]`
   * wiki link. The editor mounts asynchronously after `openNoteById`, so the
   * lookup retries per animation frame until the surface is ready; a missing
   * heading simply leaves the note at the top.
   */
  function scrollToWikiHeading(noteId: number, heading: string): void {
    const needle = heading.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!needle) return;
    cancelEditorScrollRestore();
    // Wait until React has committed the target note's session (the title
    // input shows the new note) and the matching heading element is rendered;
    // scrolling the scroll container directly avoids racing the keyed editor
    // remount, which resets scrollTop to 0.
    const targetTitle = notes.tree.find((entry) => entry.node.id === noteId)?.node.title ?? '';
    let attempts = 0;
    const attempt = (): void => {
      const titleInput = document.querySelector<HTMLInputElement>('.editor-title');
      const titleReady = targetTitle.length === 0 || titleInput?.value === targetTitle;
      if (showedNoteId === noteId && titleReady) {
        const surface = document.querySelector('.editor-sheet .znote-surface');
        const scroller = document.querySelector<HTMLElement>('.editor-sheet .editor-scroll');
        if (surface && scroller) {
          const headingEl = Array.from(
            surface.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6'),
          ).find(
            (el) =>
              (el.textContent ?? '').replace(/\s+/g, ' ').trim().toLowerCase() === needle,
          );
          if (headingEl) {
            revealContainingEditorBlock(headingEl, 3200);
            void alignEditorElementInView(scroller, headingEl, { desiredOffset: 8 });
            return;
          }
        }
      }
      attempts += 1;
      if (attempts > 120) return;
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(attempt);
      else setTimeout(attempt, 16);
    };
    attempt();
  }

  /**
   * Scroll to a block anchor in the note that just opened from a
   * `[[Title#^anchor]]` link. Uses the same `findBlockByAnchor` function the
   * editor used to compute the anchor when copying the block link; explicit
   * `^id` markers and hashed anchors are both resolved from the document.
   * Falls back to `onMissing` when the block is gone.
   */
  function scrollToWikiBlock(noteId: number, block: string, onMissing?: () => void): void {
    const anchor = block.trim().replace(/^\^/, '');
    if (!anchor) {
      onMissing?.();
      return;
    }
    cancelEditorScrollRestore();
    const targetTitle = notes.tree.find((entry) => entry.node.id === noteId)?.node.title ?? '';
    let attempts = 0;
    const attempt = (): void => {
      const titleInput = document.querySelector<HTMLInputElement>('.editor-title');
      const titleReady = targetTitle.length === 0 || titleInput?.value === targetTitle;
      if (showedNoteId === noteId && titleReady) {
        const editorId = editorRef?.editorNoteId?.();
        if (editorId === noteId || editorId === undefined || editorId === null) {
          if (editorRef?.scrollToBlockAnchor?.(anchor)) return;
        }
      }
      attempts += 1;
      if (attempts > 120) {
        onMissing?.();
        return;
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(attempt);
      else setTimeout(attempt, 16);
    };
    attempt();
  }

  /** Normalise a plain-text snippet for loose block matching in the DOM. */
  function normalizeSnippetForMatch(text: string): string {
    return text
      .replace(/[\[\]]/g, '')
      .replace(/…/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  /**
   * Fallback for backlink entries without a heading or `^block-id`: scroll to
   * the top-level block whose text contains the stored snippet.
   */
  function scrollToWikiSnippet(noteId: number, snippet: string): void {
    const needle = normalizeSnippetForMatch(snippet);
    if (needle.length < 2) return;
    const probe = needle.slice(0, 32).trim();
    if (probe.length < 2) return;
    cancelEditorScrollRestore();
    const targetTitle = notes.tree.find((entry) => entry.node.id === noteId)?.node.title ?? '';
    let attempts = 0;
    const attempt = (): void => {
      const titleInput = document.querySelector<HTMLInputElement>('.editor-title');
      const titleReady = targetTitle.length === 0 || titleInput?.value === targetTitle;
      if (showedNoteId === noteId && titleReady) {
        const surface = document.querySelector('.editor-sheet .znote-surface');
        const scroller = document.querySelector<HTMLElement>('.editor-sheet .editor-scroll');
        if (surface && scroller) {
          const blocks = Array.from(surface.children) as HTMLElement[];
          const match = blocks.find((el) =>
            normalizeSnippetForMatch(el.textContent ?? '').includes(probe),
          );
          if (match) {
            revealContainingEditorBlock(match, 3200);
            void alignEditorElementInView(scroller, match, { desiredOffset: 8 });
            return;
          }
        }
      }
      attempts += 1;
      if (attempts > 120) return;
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(attempt);
      else setTimeout(attempt, 16);
    };
    attempt();
  }

  /**
   * Open a note behind a clicked `[[wiki link]]` or backlink entry; when the
   * target carried a block anchor, heading or snippet, jump there once the
   * note is loaded. An explicit jump skips the remembered scroll restore.
   */
  async function openWikiLinkTarget(
    noteId: number,
    target?: { heading?: string | null; block?: string | null; snippet?: string | null },
  ): Promise<void> {
    const heading = target?.heading?.trim();
    const block = target?.block?.trim();
    const snippet = target?.snippet?.trim();
    const hasJump = !!(heading || block || snippet);
    cancelEditorScrollRestore();
    await openNoteById(noteId, { skipScrollRestore: hasJump });
    if (block) {
      scrollToWikiBlock(noteId, block, () => {
        if (heading) scrollToWikiHeading(noteId, heading);
        else if (snippet) scrollToWikiSnippet(noteId, snippet);
      });
    } else if (heading) {
      scrollToWikiHeading(noteId, heading);
    } else if (snippet) {
      scrollToWikiSnippet(noteId, snippet);
    }
  }

  async function restoreFromTrash(node: NodeDto): Promise<void> {
    await Promise.all([notes.refreshTree(), notes.reloadNotes()]);
    notes.revision += 1;
    if (node.node_type === 'note') {
      if (activeTab !== 'search' && activeTab !== 'home' && activeTab !== 'browse') setActiveTab('browse');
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
      title: '我的设置…',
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
      onError: (error) => setNotice(`命令面板出错：${errorMessage(error)}`, 'error'),
      commandContext: {
        newNote: () => void newNote(),
        toggleSidebar: () => layout.toggleSidebar(),
        toggleNoteList: toggleNoteBrowser,
        toggleEditor: navigation.toggleEditorPane,
        exportLibrary: () => void handleExportScope({ kind: 'library' }),
        importLibrary: () => importLibraryFromPalette(),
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
  /**
   * Pending "import into folder" chooser: set while the small in-app
   * folder/files dialog is open; resolved with the chosen native picker kind
   * (or null when cancelled).
   */
  let importPicker: { parentId: number | null; destination: string; resolve: (kind: ImportPickKind | null) => void } | null = null;
  /** Busy label while an import/export from a menu or the palette is running. */
  let transferBusy = '';
  let unlistenSyncDoc: UnlistenFn | null = null;
  let shareSyncStatus: Pick<SyncStatusDto, 'phase' | 'server_url'> | null = null;
  /** Local notes with an active anonymous temporary single-note share. */
  let tempShareMappings: TempShareMapping[] = [];
  const tempShareApi = createTempShareApi();
  let tempShareSyncer: TempShareSyncer | null = null;
  let tempSharePollTimer: ReturnType<typeof setInterval> | undefined;
  let tempSharePushTimer: ReturnType<typeof setTimeout> | undefined;
  let tempSharePushNoteId: number | null = null;
  const TEMP_SHARE_POLL_MS = 2000;
  const TEMP_SHARE_PUSH_DEBOUNCE_MS = 250;
  let unlistenSyncStatus: UnlistenFn | null = null;
  let unlistenVaultChanged: UnlistenFn | null = null;
  let unlistenVaultLive: UnlistenFn | null = null;
  let unlistenVaultConflict: UnlistenFn | null = null;
  /** Desktop-only GitHub release checker (startup + every 12h by default). */
  let updateScheduler: UpdateScheduler | null = null;
  let vaultLiveStatus: VaultLiveStatusDto | null = null;
  /** Server address of the signed-in account (whole-vault share fallback). */
  let accountServerUrl = '';
  /**
   * Whole-vault sharing: server `note-<id>` doc ids already resolved to their
   * note uid (the server assigns its own ids, which can differ from local ids).
   */
  const shareServerDocUids = new Map<string, string>();
  /** Browser build only: server origin + token used to resolve `assets/` URLs. */
  let webAttachmentAccess: AttachmentServerInfo | null = null;
  let webAttachmentRefresh: Promise<void> | null = null;
  /** True once whole-vault sync is the account's active channel (first sync done). */
  let wholeVaultSyncReady = false;
  let collabIdentity: {
    server_url: string;
    token: string;
    role: 'read' | 'write';
    display_name: string;
  } | null = null;
  let collabIdentityTimer: ReturnType<typeof setInterval> | undefined;
  let accountSyncError: string | null = null,
    accountRevision = 0;
  /** True while the first-launch login gate covers the workspace. */
  let loginGateOpen = false;
  /** Signed-in account summary shown at the foot of the functional rail. */
  let railAccount: { signedIn: boolean; email: string } = { signedIn: false, email: '' };
  let railLoggingOut = false;
  let collaborators: Array<{ id: number; name: string; color: string }> = [];
  function samePeople(
    a: Array<{ id: number; name: string; color: string }>,
    b: Array<{ id: number; name: string; color: string }>,
  ): boolean {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (a[index].id !== b[index].id || a[index].name !== b[index].name || a[index].color !== b[index].color) {
        return false;
      }
    }
    return true;
  }
  function onPresence(people: typeof collaborators) {
    // Remote cursor/selection frames arrive many times per second; the avatar
    // list only changes when the roster changes. Avoid a full AppShell
    // publish (editor + outline + explorer) for every cursor movement.
    if (samePeople(collaborators, people)) return;
    collaborators = people;
    publish();
  }
  const accountSync = new AccountSync(
    (identity, error) => {
      collabIdentity = identity;
      accountSyncError = error;
      if (error === '登录已失效，请重新登录') {
        accountRevision += 1;
        void refreshRailAccount();
      }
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

  /**
   * Browser build: refresh the server coordinates for attachment URLs. On the
   * desktop `fetchAttachmentServerInfo` returns null immediately (local
   * `asset:` URLs are used), so this is a no-op there.
   */
  async function refreshWebAttachmentAccess(): Promise<void> {
    if (webAttachmentRefresh) return webAttachmentRefresh;
    const task = (async () => {
      const next = await fetchAttachmentServerInfo();
      const changed =
        (next?.baseUrl ?? '') !== (webAttachmentAccess?.baseUrl ?? '') ||
        (next?.token ?? '') !== (webAttachmentAccess?.token ?? '');
      if (changed) {
        webAttachmentAccess = next;
        publish();
        // The browser loads attachments with the session access token in the
        // URL query. Once the token rotates (or the access info arrives for
        // the first time), previously failed images/players keep the old URL
        // until their node view re-resolves it. Let the shell commit first,
        // then ask media node views to retry against the fresh resolver.
        setTimeout(() => editorRef?.refreshAttachments?.(), 0);
      }
    })().finally(() => {
      if (webAttachmentRefresh === task) webAttachmentRefresh = null;
    });
    webAttachmentRefresh = task;
    return task;
  }

  /**
   * Stable resolver handed to the editor in the browser build. It reads the
   * latest access info on every call (so a rotated token is picked up) and
   * returns null until the info arrived — the bootstrap awaits it before the
   * workspace becomes ready, so notes mount with a working resolver.
   */
  function resolveWebAssetUrl(href: string | null | undefined): string | null {
    const access = webAttachmentAccess;
    if (!access) return null;
    return createAccountAssetResolver(access.baseUrl, access.token)(href);
  }

  /**
   * Account-wide note-location presence (`/api/web/vault`): reports which note
   * this device's editor is showing and receives the notes other devices of
   * the same account are viewing, for the explorer presence frames. One
   * watcher connection lives for the whole signed-in session (independent of
   * the open note and the active tab), re-created only when the account or
   * access token changes; signed-out users have no watcher.
   */
  let notePresenceSession: NotePresenceSession | null = null;
  let notePresenceKey = '';
  let notePresencePeers: NotePresencePeer[] = [];
  let notePresenceUnsubscribe: (() => void) | null = null;
  function sameNotePresencePeers(a: NotePresencePeer[], b: NotePresencePeer[]): boolean {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      const x = a[index];
      const y = b[index];
      if (
        x.clientId !== y.clientId ||
        x.noteUid !== y.noteUid ||
        x.name !== y.name ||
        x.color !== y.color ||
        (x.device ?? '') !== (y.device ?? '')
      ) {
        return false;
      }
    }
    return true;
  }
  function syncNotePresence(activeUid: string | null): void {
    const identity = collabIdentity;
    const serverUrl = (identity?.server_url ?? '').trim();
    const token = identity?.token ?? '';
    const key = serverUrl && token ? `${serverUrl}\u0001${token}` : '';
    if (key !== notePresenceKey) {
      const hadPeers = notePresencePeers.length > 0;
      notePresenceUnsubscribe?.();
      notePresenceUnsubscribe = null;
      notePresenceSession?.dispose();
      notePresenceSession = null;
      notePresenceKey = key;
      notePresencePeers = [];
      if (key) {
        const session = new NotePresenceSession({ serverUrl, token });
        notePresenceSession = session;
        notePresenceUnsubscribe = session.subscribe(() => {
          if (notePresenceSession !== session) return;
          const next = session.getPeers();
          if (sameNotePresencePeers(notePresencePeers, next)) return;
          notePresencePeers = session.getPeers();
          publish();
        });
        session.setActiveNote(activeUid);
        session.connect();
      }
      if (hadPeers) publish();
      return;
    }
    if (notePresenceSession) notePresenceSession.setActiveNote(activeUid);
  }

  /**
   * Whether whole-vault sync owns this account on this vault. Once it does,
   * the legacy single-note `/sync` channel is short-circuited by the backend,
   * so share availability, ensure-published and retry must use the live vault
   * channel instead of the stale legacy status.
   */
  function wholeVaultModeActive(): boolean {
    return (
      wholeVaultSyncReady ||
      (vaultLiveStatus !== null && vaultLiveStatus.phase !== 'offline') ||
      (vaultLiveStatus?.connected ?? false)
    );
  }

  /** Server address for sharing in whole-vault mode. */
  function vaultShareServerUrl(): string {
    return (vaultLiveStatus?.server_url || accountServerUrl || collabIdentity?.server_url || '').trim();
  }

  /** Find the note uid behind a local or server `note-<id>` doc id. */
  function shareNoteUidForDocId(docId: string): string | null {
    const cached = shareServerDocUids.get(docId);
    if (cached) return cached;
    const match = /^note-(\d+)$/.exec(docId);
    const numeric = match ? Number(match[1]) : NaN;
    if (Number.isSafeInteger(numeric)) {
      const entry = notes.tree.find((item) => item.node.id === numeric && item.node.node_type === 'note');
      if (entry?.node.uid) return entry.node.uid;
    }
    return notes.activeNote?.node.uid ?? null;
  }

  /**
   * Whole-vault mode: map a local `note-<id>` doc id to the server's
   * `note-<serverId>` document id through the note's stable uid.
   */
  async function resolveNoteDocIdForShare(docId: string): Promise<string | null> {
    if (!wholeVaultModeActive()) return docId;
    const uid = shareNoteUidForDocId(docId);
    if (!uid) return null;
    try {
      const resolved = await vaultSyncApi.noteDocId(uid);
      if (resolved) shareServerDocUids.set(resolved, uid);
      return resolved;
    } catch {
      return null;
    }
  }

  /** Read the local account snapshot for the rail footer row. */
  async function refreshRailAccount(): Promise<void> {
    try {
      const info = await commands.accountInfo();
      const signedIn = !!info?.signed_in;
      const email = signedIn ? (info?.email ?? '').trim() : '';
      if (signedIn === railAccount.signedIn && email === railAccount.email) return;
      railAccount = { signedIn, email };
      publish();
    } catch {
      /* no account info outside a Tauri webview */
    }
  }

  async function handleAccountChange(signedIn: boolean): Promise<void> {
    if (signedIn) {
      await accountSync.signedIn();
      await refreshRailAccount();
      // The backend only connects once this account's first sync completed;
      // before that this is a no-op and the settings dialog drives the sync.
      void startVaultLiveForAccount();
    } else {
      await accountSync.signOut();
      void vaultSyncApi.stop().catch(() => {});
      vaultLiveStatus = null;
      wholeVaultSyncReady = false;
      accountServerUrl = '';
      collabIdentity = null;
      webAttachmentAccess = null;
      railAccount = { signedIn: false, email: '' };
      publish();
    }
  }

  /**
   * Rail footer logout: same sign-out as "我的 → 退出登录" (stop sync + clear the
   * local session), then re-open the full-screen login gate so the user can
   * sign in again or explicitly continue offline. The offline choice at the
   * gate is remembered and the rail row reads 离线使用 afterwards.
   */
  async function handleRailLogout(): Promise<void> {
    if (railLoggingOut) return;
    railLoggingOut = true;
    try {
      try {
        await handleAccountChange(false);
      } finally {
        await settingsApi.logout();
      }
      railAccount = { signedIn: false, email: '' };
      if (isTauriDesktop()) {
        clearLoginGateOffline();
        loginGateOpen = true;
      }
      publish();
    } catch (error) {
      showToast(`退出登录失败：${errorMessage(error)}`, 'error');
    } finally {
      railLoggingOut = false;
    }
  }

  /** Offline rail entry: re-open the login gate (desktop) or account settings. */
  function handleRailOpenAccount(): void {
    if (isTauriDesktop()) {
      loginGateOpen = true;
      publish();
      return;
    }
    void enterSettings('account');
  }

  /**
   * Follow the sync phase: a disconnected server ends the room, a connected one
   * (re)resolves the identity. A signed-out account resolves to `null` on the
   * next call, which is why returning from the settings page also refreshes it.
   */
  function handleSyncStatus(next: SyncStatusDto): void {
    const previous = shareSyncStatus;
    shareSyncStatus = next;
    const statusChanged =
      !previous || previous.phase !== next.phase || previous.server_url !== next.server_url;
    const hadIdentity = collabIdentity !== null;
    if (statusChanged) publish();
    if (!next.server_url || next.phase === 'offline' || next.phase === 'error') {
      syncSessionOnline = false;
      // Whole-vault mode keeps the presence identity alive (the legacy /sync
      // session is a no-op there); only the legacy room depends on it.
      if (!wholeVaultSyncReady && !vaultLiveStatus?.connected) {
        collabIdentity = null;
        if (hadIdentity && !statusChanged) publish();
      }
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
    // Whole-vault mode: the note already lives in the server snapshot and is
    // projected onto its `note-<id>` document, so there is nothing to push
    // through the legacy (short-circuited) single-document `/sync` channel.
    // The server assigns its own note id (`vault_node_ids`), which may differ
    // from the local SQLite id: resolve the real `note-<serverId>` document id
    // from the note's stable uid so the share API finds the document.
    if (wholeVaultModeActive()) {
      const resolved = await resolveNoteDocIdForShare(docId);
      return { outcome: 'already_published', doc_id: resolved || docId, message: '' };
    }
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
    // Whole-vault mode: the live vault channel reconnects on its own (and the
    // legacy `/sync` session is a no-op once vault sync is initialized).
    if (wholeVaultModeActive()) return;
    try {
      await syncApi.now();
    } catch {
      /* the ensure call that follows reports the real state */
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Anonymous temporary single-note shares (signed-out / offline)          */
  /* ---------------------------------------------------------------------- */

  /** Current local body of `noteId` when it is the open note, else null. */
  function currentNoteMarkdownForTemp(noteId: number): string | null {
    if (showedNoteId !== noteId) return null;
    if (sourceView) {
      const draft = sourceModeRef?.currentMarkdown?.();
      if (typeof draft === 'string') return draft;
    }
    if (hugePlaceholderDoc) return autosave?.lastSavedContent ?? null;
    if (editorHost && currentDoc) {
      if (currentDoc === openedDoc) return openedMarkdown;
      try {
        return editorHost.editorDocToMarkdown(currentDoc).markdown;
      } catch {
        /* fall through to the saved body */
      }
    }
    return autosave?.lastSavedContent ?? null;
  }

  /** Stable provider for the AI panel: current editor Markdown (or null). */
  function currentNoteMarkdownForAi(): string | null {
    const id = notes.activeNote?.node.id;
    return id !== undefined ? currentNoteMarkdownForTemp(id) : null;
  }

  function tempShareSyncerInstance(): TempShareSyncer {
    if (!tempShareSyncer) {
      tempShareSyncer = createTempShareSyncer({
        api: tempShareApi,
        onRemoteMarkdown: (noteId, markdown) => applyTempShareRemote(noteId, markdown),
        onMappingGone: async (noteId, reason) => {
          await forgetTempShareMapping(noteId);
          showToast(
            reason === 'expired'
              ? '临时分享已过期，服务器上的临时内容已删除'
              : '临时分享已失效，请重新创建',
            'warning',
          );
          publish();
        },
      });
    }
    return tempShareSyncer;
  }

  async function forgetTempShareMapping(noteId: number): Promise<void> {
    tempShareMappings = tempShareMappings.filter((item) => item.note_id !== noteId);
    tempShareSyncer?.forget(noteId);
    const path = notes.dbPath;
    if (path) {
      try {
        const result = await commands.tempShareRemove(path, noteId);
        if (result.status === 'ok') {
          tempShareMappings = result.data.map(normalizeTempShareMapping);
        }
      } catch {
        /* keep the in-memory cleanup */
      }
    }
    publish();
  }

  async function loadTempShares(dbPath: string): Promise<void> {
    tempShareMappings = [];
    tempShareSyncer?.reset();
    try {
      const now = Math.floor(Date.now() / 1000);
      const listed = await commands.tempShareList(dbPath);
      if (listed.status === 'error') return;
      const normalized = listed.data.map(normalizeTempShareMapping);
      const active = normalized.filter((item) => item.expires_at > now);
      if (active.length !== normalized.length) {
        const pruned = await commands.tempSharePruneExpired(dbPath, now);
        tempShareMappings = pruned.status === 'ok' ? pruned.data.map(normalizeTempShareMapping) : active;
      } else {
        tempShareMappings = normalized;
      }
      if (tempShareMappings.length > 0) ensureTempSharePolling();
    } catch {
      /* no IPC bridge (plain browser dev) or unreadable metadata */
    }
    publish();
  }

  function ensureTempSharePolling(): void {
    if (tempSharePollTimer !== undefined) return;
    tempSharePollTimer = setInterval(() => {
      void pollTempShares();
    }, TEMP_SHARE_POLL_MS);
  }

  async function pollTempShares(): Promise<void> {
    if (!notes.dbPath) return;
    const now = Math.floor(Date.now() / 1000);
    for (const mapping of [...tempShareMappings]) {
      if (mapping.expires_at > 0 && mapping.expires_at <= now) {
        await forgetTempShareMapping(mapping.note_id);
        continue;
      }
      void syncTempShareMapping(mapping).catch(() => undefined);
    }
  }

  async function syncTempShareMapping(mapping: TempShareMapping): Promise<void> {
    if (!notes.dbPath) return;
    let local = currentNoteMarkdownForTemp(mapping.note_id);
    if (local === null) {
      const note = await notes.readNote(mapping.note_id);
      if (!note) return;
      local = markdownFromBlocks(note.blocks);
    }
    await tempShareSyncerInstance().sync(mapping, local);
  }

  function scheduleTempSharePush(noteId: number): void {
    if (!tempShareMappings.some((item) => item.note_id === noteId)) return;
    tempSharePushNoteId = noteId;
    if (tempSharePushTimer !== undefined) clearTimeout(tempSharePushTimer);
    tempSharePushTimer = setTimeout(() => {
      tempSharePushTimer = undefined;
      const id = tempSharePushNoteId;
      tempSharePushNoteId = null;
      if (id === null) return;
      const mapping = tempShareMappings.find((item) => item.note_id === id);
      if (mapping) void syncTempShareMapping(mapping).catch(() => undefined);
    }, TEMP_SHARE_PUSH_DEBOUNCE_MS);
  }

  /** Apply a merged server body to the local note (open editor or disk). */
  async function applyTempShareRemote(noteId: number, markdown: string): Promise<void> {
    const path = notes.dbPath;
    if (!path) return;
    if (showedNoteId === noteId && currentDoc && !sourceView && largeDocLevel !== 'huge') {
      if (foldMarkdownIntoEditor(markdown)) {
        autosave?.change();
        return;
      }
    }
    const note = await notes.readNote(noteId);
    if (!note) return;
    let envelope: Awaited<ReturnType<typeof commands.writeNote>>;
    try {
      envelope = await commands.writeNote(path, noteId, markdown, note.node.updated_at);
    } catch {
      return;
    }
    if (envelope.status === 'error') return;
    if (showedNoteId === noteId) {
      const reloaded = await notes.openNote(noteId);
      if (reloaded) await loadNoteDocument(reloaded);
    } else {
      await Promise.all([notes.refreshTree(), notes.reloadNotes()]);
      notes.revision += 1;
      publish();
    }
  }

  /** Create + persist a temporary share for one note (signed-out flow). */
  async function createTempShare(input: TempShareCreateInput): Promise<TempShareMapping> {
    const issued = await tempShareApi.create({
      serverUrl: input.serverUrl,
      title: input.title,
      markdown: input.markdown,
      permission: input.permission,
      expiresInSecs: input.expiresInSecs,
    });
    const mapping = mappingFromCreated({
      noteId: input.noteId,
      serverUrl: input.serverUrl,
      title: input.title,
      created: issued,
    });
    const path = notes.dbPath;
    let saved = false;
    if (path) {
      try {
        const result = await commands.tempShareSave(path, toTempShareMappingDto(mapping));
        if (result.status === 'ok') {
          tempShareMappings = result.data.map(normalizeTempShareMapping);
          saved = true;
        }
      } catch {
        /* fall back to the in-memory mapping */
      }
    }
    if (!saved) {
      tempShareMappings = [
        ...tempShareMappings.filter((item) => item.note_id !== mapping.note_id),
        mapping,
      ];
    }
    const syncer = tempShareSyncerInstance();
    syncer.seed(mapping.note_id, input.markdown);
    ensureTempSharePolling();
    publish();
    void syncTempShareMapping(mapping).catch(() => undefined);
    return mapping;
  }

  /** Revoke a temporary share: pull latest edits, delete on server, forget locally. */
  async function revokeTempShare(mapping: TempShareMapping): Promise<void> {
    try {
      await syncTempShareMapping(mapping);
    } catch {
      /* best effort: a failed pull must not block revoking the share */
    }
    try {
      await tempShareApi.revoke(mapping.server_url, mapping.doc_id, mapping.owner_token);
    } catch (error) {
      if (!(error instanceof TempShareApiError) || ![401, 404, 410].includes(error.status)) {
        throw error;
      }
    }
    await forgetTempShareMapping(mapping.note_id);
  }

  /**
   * Fold a merged/reloaded body into the open rich editor in place.
   *
   * Parsing the merged text and swapping `currentDoc` keeps the collaboration
   * session (and every remote caret in it) alive; the editor remaps cached
   * carets by text. Returns false when the body cannot be parsed, so the
   * caller can fall back.
   */
  function foldMarkdownIntoEditor(markdown: string): boolean {
    const liveEditor = editorRef;
    if (
      !editorHost ||
      typeof liveEditor?.applyRemoteDocument !== 'function' ||
      sourceView ||
      largeDocLevel === 'huge'
    ) {
      return false;
    }
    try {
      const previousDoc = currentDoc;
      const doc = editorHost.markdownToEditorDoc(markdown).doc;
      currentDoc = doc;
      // The folded-in document was parsed from this exact body (N73).
      openedDoc = doc;
      openedMarkdown = markdown;
      hugePlaceholderDoc = false;
      // A remote fold should not re-render the whole shell (that re-renders
      // the editor, explorer and settings on every collaborator keystroke).
      // Only the doc-derived detail panels need a refresh; the editor updates
      // its own ProseMirror state through `applyRemoteDocument` below.
      if (previousDoc === null) publish();
      else scheduleDocDerivedPublish();
      liveEditor.applyRemoteDocument(doc);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A remote update changed a note body (whole-vault live channel, `/sync` or
   * collaboration).
   *
   * Local edits in progress are never clobbered: when the autosave controller
   * holds pending changes the remote body is merged line by line with the
   * local text and the merge is folded into the editor, then adopted so the
   * next save writes against the remote version instead of popping a conflict
   * banner against a stale version. With nothing pending the remote body wins
   * and is folded in place. Both paths are silent (no per-keystroke toast).
   *
   * Without a live rich surface (source mode, the >5 MB placeholder, no
   * editor) a pending local edit is left alone and the automatic merge-on-save
   * (`autoMerge`) converges it; with nothing pending the note reloads.
   */
  let remoteDocBusy = false;
  let remoteDocQueued: SyncDocUpdatePayload | null = null;
  /**
   * Serialise and coalesce remote document folds. A burst of `vault:changed` /
   * `sync:doc-update` events for the same note collapses into one reload +
   * Markdown parse + ProseMirror fold (large documents must not be reparsed
   * once per peer keystroke).
   */
  function requestRemoteDocUpdate(payload: SyncDocUpdatePayload): void {
    if (payload.note_id === null) return;
    if (remoteDocBusy) {
      remoteDocQueued = payload;
      return;
    }
    remoteDocBusy = true;
    void handleRemoteDocUpdate(payload).finally(() => {
      remoteDocBusy = false;
      const next = remoteDocQueued;
      remoteDocQueued = null;
      if (next) requestRemoteDocUpdate(next);
    });
  }

  async function handleRemoteDocUpdate(payload: SyncDocUpdatePayload): Promise<void> {
    if (payload.note_id === null || payload.note_id !== showedNoteId) return;
    const controllerBefore = autosave;
    // Realtime note-text frames carry the new body and its server revision
    // directly: fold them without a `get_note` round trip (web RPC + IndexedDB
    // write, or desktop SQLite read + attachment materialization). Structural
    // updates without a body keep the reload path.
    const fast = remoteDocFastPayload(payload);
    let reloaded: NoteDto | null = null;
    let remoteMarkdown: string;
    let remoteVersion: string;
    if (fast) {
      remoteMarkdown = fast.markdown;
      remoteVersion = fast.updatedAt;
      // Keep the open note's revision stamp current so the next save compares
      // against the server revision instead of the stale pre-edit stamp.
      notes.applyRemoteMeta?.(payload.note_id, remoteVersion);
    } else {
      reloaded = await notes.openNote(payload.note_id);
      if (!reloaded) return;
      // The user switched/closed the note while the remote body was being read.
      if (showedNoteId !== payload.note_id || autosave !== controllerBefore) return;
      remoteMarkdown = markdownFromBlocks(reloaded.blocks);
      remoteVersion = reloaded.node.updated_at;
    }
    const controller = autosave;
    const pending =
      !!controller && (isSavePending(controller.state) || controller.state.status === 'saving');
    const canFold =
      !!editorHost &&
      typeof editorRef?.applyRemoteDocument === 'function' &&
      !sourceView &&
      largeDocLevel !== 'huge';
    if (pending) {
      // Source mode / huge document / no editor: keep the local editor as-is
      // and let the save-time merge resolve the collision.
      if (!canFold || !controller || !editorHost) return;
      // The editor shows `openedMarkdown` byte-for-byte until the first edit
      // (N73); after that `currentDoc` is authoritative.
      const localMarkdown = currentDoc
        ? currentDoc === openedDoc
          ? openedMarkdown
          : editorHost.editorDocToMarkdown(currentDoc).markdown
        : (controller.lastSavedContent ?? '');
      const merged = mergeNoteText(
        controller.lastSavedContent ?? null,
        localMarkdown,
        remoteMarkdown,
        new Date().toISOString(),
        remoteVersion,
      );
      if (merged !== localMarkdown) {
        if (!foldMarkdownIntoEditor(merged)) return;
        // The fold itself is a remote apply (no `onchange`), but the merged
        // body now in the editor is bytes that must reach disk. Mark a change
        // so the pending revision covers the merged text too: an in-flight
        // save of the older local text then leaves a newer pending revision
        // instead of settling as "saved" with the merge unsaved.
        const live = autosave ?? controller;
        live.change();
        live.adoptRemoteWhilePending(remoteMarkdown, remoteVersion);
      } else {
        controller.adoptRemoteWhilePending(remoteMarkdown, remoteVersion);
      }
      const uid = notes.activeNote?.node.uid ?? reloaded?.node.uid ?? null;
      if (uid) queueRealtimeNote(uid, merged);
      return;
    }
    if (canFold) {
      // If the editor already shows exactly this body (e.g. an echo after our
      // own save), just adopt the new revision instead of reparsing the whole
      // Markdown and replacing the ProseMirror document.
      const currentMarkdown = currentDoc
        ? currentDoc === openedDoc
          ? openedMarkdown
          : editorHost?.editorDocToMarkdown(currentDoc).markdown
        : null;
      if (currentMarkdown === remoteMarkdown) {
        autosave?.adoptRemote(remoteMarkdown, remoteVersion);
        return;
      }
      if (foldMarkdownIntoEditor(remoteMarkdown)) {
        autosave?.adoptRemote(remoteMarkdown, remoteVersion);
        return;
      }
    }
    // Cannot fold in place (source mode, huge document, no editor, or parse
    // failure): reload the note from the backend as the slow path did.
    if (!reloaded) {
      reloaded = await notes.openNote(payload.note_id);
      if (!reloaded) return;
      if (showedNoteId !== payload.note_id || autosave !== controllerBefore) return;
    }
    await loadNoteDocument(reloaded);
  }

  /* ---------------------------------------------------------------------- */
  /* Whole-vault sync (sign-in / live channel)                              */
  /* ---------------------------------------------------------------------- */

  /**
   * The live vault channel (or an explicit sync) changed the local vault.
   *
   * Refresh the tree and note list, invalidate derived caches, and reload the
   * open note when it was among the changed notes and has no unsaved local
   * edit (an in-progress edit is never clobbered; the user keeps typing and
   * the next save pushes local over the remote change). A changed note that
   * is no longer present locally (deleted on another device) closes the
   * editor through `syncNote` once the tree refreshes.
   */
  let vaultChangedBusy = false;
  let vaultChangedQueued: VaultChangedPayload | null = null;
  /** Serialise/coalesce structural vault changes so overlapping events do not
   *  each refetch the tree and note list. */
  function queueVaultChanged(payload: VaultChangedPayload): void {
    if (vaultChangedBusy) {
      const previous = vaultChangedQueued;
      vaultChangedQueued = previous
        ? {
            ...payload,
            note_uids: Array.from(new Set([...previous.note_uids, ...payload.note_uids])),
            changed_note_ids: Array.from(
              new Set([...(previous.changed_note_ids ?? []), ...(payload.changed_note_ids ?? [])]),
            ),
            removed_uids: Array.from(new Set([...previous.removed_uids, ...payload.removed_uids])),
            reason: previous.reason === 'note-text' ? payload.reason : previous.reason,
          }
        : payload;
      return;
    }
    vaultChangedBusy = true;
    void handleVaultChanged(payload).finally(() => {
      vaultChangedBusy = false;
      const next = vaultChangedQueued;
      vaultChangedQueued = null;
      if (next) queueVaultChanged(next);
    });
  }

  async function handleVaultChanged(payload: VaultChangedPayload): Promise<void> {
    const shown = showedNoteId;
    const changedIds = Array.isArray(payload.changed_note_ids) ? payload.changed_note_ids : [];
    const activeUid = notes.activeNote?.node.uid;
    if (payload.reason === 'note-text') {
      // Realtime note-text only changes one note body: the tree and note list
      // are unchanged, so never refresh them (a peer typing would otherwise
      // refetch the whole tree/list and re-render the shell per frame).
      if (shown === null) return;
      let touched = changedIds.includes(shown);
      if (!touched && activeUid && payload.note_uids.includes(activeUid)) touched = true;
      if (!touched && payload.note_uids.length > 0 && activeUid) {
        const map = await vaultSyncApi.noteIds([activeUid]).catch(() => ({} as Record<string, number>));
        touched = map[activeUid] === shown;
      }
      if (touched) {
        requestRemoteDocUpdate({
          doc_id: docIdForNote(shown),
          note_id: shown,
          ...(typeof payload.markdown === 'string' ? { markdown: payload.markdown } : {}),
          ...(typeof payload.updated_at === 'string' ? { updated_at: payload.updated_at } : {}),
        });
      }
      return;
    }
    if (payload.reason === 'attachments') {
      // Downloaded attachments do not change the Markdown: only refresh the
      // open note's attachment metadata and ask media node views to retry.
      if (shown === null) return;
      let touched = changedIds.includes(shown);
      if (!touched && activeUid && payload.note_uids.includes(activeUid)) touched = true;
      if (!touched && payload.note_uids.length > 0 && activeUid) {
        const map = await vaultSyncApi.noteIds([activeUid]).catch(() => ({} as Record<string, number>));
        touched = map[activeUid] === shown;
      }
      if (!touched) return;
      const path = notes.dbPath;
      if (path) {
        attachmentSizes = await loadNoteAttachmentSizes(path, shown);
      }
      publish();
      editorRef?.refreshAttachments?.();
      return;
    }
    void syncPreferencesFromBackend();
    await Promise.all([notes.refreshTree(), notes.reloadNotes()]);
    notes.revision += 1;
    publish();
    if (shown === null) return;
    const stillExists = notes.tree.some((entry) => entry.node.id === shown && entry.node.node_type === 'note');
    if (!stillExists) {
      // Deleted on another device: clear the open note (syncNote collapses the
      // editor tabs when `activeNote` becomes null).
      notes.activeNote = null;
      publish();
      return;
    }
    if (payload.reason === 'upload') return;
    // Which local notes did this change affect? The backend sends the local
    // numeric ids directly; fall back to the uid map when only uids are known.
    let touched = changedIds.includes(shown);
    if (!touched && activeUid && payload.note_uids.includes(activeUid)) touched = true;
    if (!touched && payload.note_uids.length > 0 && activeUid) {
      const map = await vaultSyncApi.noteIds([activeUid]).catch(() => ({} as Record<string, number>));
      touched = map[activeUid] === shown;
    }
    if (!touched && payload.reason === 'pull' && changedIds.length === 0 && payload.note_uids.length === 0) {
      // Empty change list (defensive): a pull replaced everything.
      touched = true;
    }
    if (!touched) return;
    requestRemoteDocUpdate({ doc_id: docIdForNote(shown), note_id: shown });
  }

  /**
   * Establish the live vault channel for the signed-in account: on startup
   * (only once a first sync completed on this machine — the backend refuses
   * before that) and after sign-in / explicit sync. Fire-and-forget.
   */
  function startVaultLive(serverUrl: string | null | undefined): void {
    const url = (serverUrl ?? '').trim();
    if (!url) return;
    accountServerUrl = url;
    void vaultSyncApi.start(url).then((status) => {
      vaultLiveStatus = status;
      wholeVaultSyncReady = wholeVaultSyncReady || status.connected;
      // The presence-only room needs the host identity (server/token/email).
      if (!collabIdentity) void refreshCollabIdentity();
      publish();
    }).catch(() => {
      /* not signed in or no server: the settings row shows the last phase */
    });
  }

  async function startVaultLiveForAccount(): Promise<void> {
    try {
      // Read the local record (no network): `initialized` tells us whether
      // whole-vault sync owns this vault + account, so the legacy single-doc
      // path is bypassed from the first save on.
      const record = await vaultSyncApi.record?.().catch(() => null);
      wholeVaultSyncReady = !!record?.initialized;
      if (wholeVaultSyncReady) publish();
      const info = await commands.accountInfo();
      if (info?.signed_in && info.server_url) {
        accountServerUrl = info.server_url.trim();
        publish();
        startVaultLive(info.server_url);
      }
    } catch {
      /* no account info outside a Tauri webview */
    }
  }

  /**
   * A sync dialog action replaced or merged the local vault. The backend's
   * `vault:changed` event covers the same refresh; this is the dialog's own
   * callback so the settings flow stays correct even before event delivery.
   */
  async function handleVaultSyncChanged(_reason: string): Promise<void> {
    void syncPreferencesFromBackend();
    await Promise.all([notes.refreshTree(), notes.reloadNotes()]);
    notes.revision += 1;
    publish();
    if (showedNoteId !== null) {
      const exists = notes.tree.some((entry) => entry.node.id === showedNoteId && entry.node.node_type === 'note');
      if (exists) await handleRemoteDocUpdate({ doc_id: docIdForNote(showedNoteId), note_id: showedNoteId });
      else {
        notes.activeNote = null;
        publish();
      }
    }
  }

  /** A version was restored from the history panel: refresh the open note. */
  function handleHistoryRolledBack(): void {
    void handleVaultSyncChanged('rollback');
  }

  /**
   * An AI tool created or modified notes. Refresh the tree/list; when the
   * open note was touched, go through the remote-update path so unsaved local
   * edits are merged instead of clobbered, then nudge the sync channel.
   */
  function explorerOnFolder(id: number): void {
    notes.selectNode(id);
    publish();
  }
  function explorerOnCreate(parent: number | null): void {
    newNote(parent);
  }
  function explorerOnSelectNote(id: number): void {
    void openNoteById(id);
  }
  function explorerOnImport(parentId: number | null): void {
    void handleImportInto(parentId);
  }
  function explorerOnExport(scope: ExportScope): void {
    void handleExportScope(scope);
  }

  async function handleAiNotesMutated(noteIds: number[]): Promise<void> {
    await Promise.all([notes.refreshTree(), notes.reloadNotes()]);
    notes.revision += 1;
    publish();
    const shown = showedNoteId;
    if (shown !== null && noteIds.includes(shown)) {
      await handleRemoteDocUpdate({ doc_id: docIdForNote(shown), note_id: shown });
    }
    if (wholeVaultSyncReady) {
      void vaultSyncApi.pushLocal?.().catch(() => {
        /* the live worker's periodic push still converges */
      });
    }
  }

  function closeTransferDialog(): void {
    transferDialog = null;
    publish();
  }

  /** After an import, reload both panes and invalidate derived caches. */
  async function handleImported(): Promise<void> {
    await Promise.all([notes.refreshTree(), notes.reloadNotes()]);
    notes.revision += 1;
    setNotice('导入完成，已刷新目录树与笔记列表。', 'success');
  }

  /* ---------------------------------------------------------------------- */
  /* Context-menu / palette import & export (native pickers)                */
  /* ---------------------------------------------------------------------- */

  /** The vault's 默认 folder id, or null so the backend adopts root notes into it. */
  function defaultImportParent(): number | null {
    return findDefaultFolder(notes.tree)?.id ?? null;
  }

  /** Open the small in-app chooser and resolve with the picked kind. */
  function chooseImportKind(parentId: number | null): Promise<ImportPickKind | null> {
    importPicker?.resolve(null);
    const destination = destinationTitle(notes, parentId);
    return new Promise<ImportPickKind | null>((resolve) => {
      importPicker = {
        parentId,
        destination,
        resolve: (kind) => {
          importPicker = null;
          resolve(kind);
          publish();
        },
      };
      publish();
    });
  }

  /** Refresh the tree/notes after an import, switch to Browse and reveal the first row. */
  async function finishImport(revealId: number | null, notice: string): Promise<void> {
    await Promise.all([notes.refreshTree(), notes.reloadNotes()]);
    notes.revision += 1;
    if (activeTab !== 'browse') switchTab('browse');
    if (revealId !== null) notes.reveal(revealId);
    setNotice(notice, 'success');
  }

  /** Ask for the picker kind, run the import, and reveal what landed. */
  async function handleImportInto(parentId: number | null): Promise<void> {
    if (!notes.dbPath) {
      setNotice('尚未打开笔记库，无法导入。', 'warning');
      return;
    }
    const target = parentId ?? blankImportParent(notes, 'tree', null);
    const choice = await chooseImportKind(target);
    if (choice === null) return;
    await runImportWith(target, choice);
  }

  /** Run the native picker + backend import for an already-chosen kind. */
  async function runImportWith(parentId: number | null, choice: ImportPickKind): Promise<void> {
    if (!notes.dbPath) return;
    transferBusy = '正在导入…';
    publish();
    try {
      const result = await runImport({
        dbPath: notes.dbPath,
        store: notes,
        parentId,
        choice,
      });
      transferBusy = '';
      if (result === null) {
        publish();
        return;
      }
      await finishImport(result.revealId, result.notice);
    } catch (error) {
      transferBusy = '';
      setNotice(`导入失败：${errorMessage(error)}`, 'error');
    }
  }

  /** Palette `library.import`: native picker flow into the 默认 folder. */
  function importLibraryFromPalette(): void {
    if (!notes.dbPath) {
      setNotice('尚未打开笔记库，无法导入。', 'warning');
      return;
    }
    void handleImportInto(defaultImportParent());
  }

  /** Run one export scope (folder / notes / note file / whole library). */
  async function handleExportScope(scope: ExportScope): Promise<void> {
    if (!notes.dbPath) {
      setNotice('尚未打开笔记库，无法导出。', 'warning');
      return;
    }
    transferBusy = '正在导出…';
    publish();
    try {
      const result = await runExport({ dbPath: notes.dbPath, scope });
      transferBusy = '';
      if (result === null) {
        publish();
        return;
      }
      setNotice(result.notice, 'success');
    } catch (error) {
      transferBusy = '';
      setNotice(`导出失败：${errorMessage(error)}`, 'error');
    }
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
  function setShareOpenNote(noteId: number | null): void {
    shareOpenNoteId = noteId;
    publish();
    // The share panel authenticates with the host identity's access token; make
    // sure one is (freshly) resolved whenever the panel opens, especially in
    // whole-vault mode where the identity is only used for presence/share.
    if (noteId !== null) void refreshCollabIdentity();
  }
  function handleTitleFocus(value: string): void {
    titleEditing = true;
    titleDraft = value;
  }
  function handleTitleChange(value: string): void {
    titleDraft = value;
    publish();
  }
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

  /** Rename the open note from the metadata panel; `false` keeps its inline error. */
  async function renameActiveNoteTitle(nextTitle: string): Promise<boolean> {
    const note = notes.activeNote;
    if (!note) return false;
    const id = note.node.id;
    const next = nextTitle.trim() || '未命名';
    if (next === note.node.title) return true;
    await notes.updateNoteTitle(id, next);
    const updated = notes.activeNote;
    const ok = !!updated && updated.node.id === id && updated.node.title === next;
    if (ok) {
      titleDraft = next;
      publish();
    }
    return ok;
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
  // The rail edge uses the same shared Splitter, so its handlers live at this
  // stable scope too: Splitter's cleanup effect calls onDragChange(false) when
  // that prop's identity changes, and a fresh closure on every layout-driven
  // re-render would end the drag mid-pointermove.
  let railDragging = false;
  function handleRailResize(width: number, commit: boolean): void {
    layout.setSidebarWidth(width, { persist: commit });
  }
  function handleRailDragChange(next: boolean): void {
    railDragging = next;
    publish();
  }
  function toggleNoteBrowser() {
    if (activeTab !== 'browse') switchTab('browse');
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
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
    flushRealtimeNote();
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
      setNotice(lazyError ?? '源码视图尚不可用', 'error');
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
      const removedNoteId = showedNoteId;
      if (removedNoteId !== null) clearNoteScroll(removedNoteId);
      const removedTemp = tempShareMappings.find((item) => item.note_id === removedNoteId);
      if (removedTemp) {
        void tempShareApi
          .revoke(removedTemp.server_url, removedTemp.doc_id, removedTemp.owner_token)
          .catch(() => undefined)
          .then(() => forgetTempShareMapping(removedNoteId));
      }
      clearNoteTextSend();
      navigation.focused = false;
      // Deleting the open note (or a folder containing it) clears notes.activeNote;
      // no tab may keep an empty editor sheet open after that.
      editorOpenTabs.home = false;
      editorOpenTabs.browse = false;
      editorOpenTabs.search = false;
      const controller = autosave;
      autosave = null;
      controller?.dispose();
      currentDoc = null;
      noteDir = null;
      noteDirReady = false;
      attachmentSizes = {};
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
  function handleUpdateVisibility() {
    if (typeof document === 'undefined') return;
    updateScheduler?.setActive(document.visibilityState !== 'hidden');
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
      requestRemoteDocUpdate(event.payload);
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
    void refreshWebAttachmentAccess();
    // Keep the collaboration token fresh across a long editing session: the
    // bridge renews the access token once it is inside its lead time, so this
    // only costs a file read most of the time. Checking well inside the leeway
    // is what keeps a live socket off an already-expired token.
    collabIdentityTimer = setInterval(() => {
      void refreshCollabIdentity();
      void refreshWebAttachmentAccess();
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
    // Whole-vault sync: another device (or an applied merge) changed the
    // vault; refresh the tree, list and the open note.
    void listen<VaultChangedPayload>('vault:changed', (event) => {
      if (event.payload.reason === 'note-text' || event.payload.reason === 'attachments') {
        void handleVaultChanged(event.payload);
      } else queueVaultChanged(event.payload);
    })
      .then((stop) => {
        unlistenVaultChanged = stop;
      })
      .catch(() => {
        /* no event bridge outside a Tauri webview */
      });
    // Same-block concurrent edits were merged (local content kept on an
    // unresolvable overlap). The document never rolls back; tell the user so
    // they can review the merged paragraph.
    void listen<{ note_uid?: string; count?: number }>('vault:conflict', (event) => {
      const count = Number(event.payload?.count ?? 0);
      if (count > 0) {
        showToast('同一段落同时被修改，已合并并保留本地内容，请检查后继续编辑', 'warning');
      }
    })
      .then((stop) => {
        unlistenVaultConflict = stop;
      })
      .catch(() => {
        /* no event bridge outside a Tauri webview */
      });
    void listen<VaultLiveStatusDto>('vault:sync-status', (event) => {
      const previous = vaultLiveStatus;
      vaultLiveStatus = event.payload;
      // A live channel that reported connecting/connected/syncing only runs
      // once the account finished its first sync here.
      if (event.payload.connected || event.payload.phase !== 'offline') wholeVaultSyncReady = true;
      // Whole-vault mode uses the host identity for the presence-only room;
      // resolve it as soon as the live channel comes up.
      if (event.payload.connected && !collabIdentity) void refreshCollabIdentity();
      // Acks update last_version/last_synced_at frequently; only publish when
      // a UI-relevant field changed so note-text traffic does not re-render
      // the whole shell.
      const changed =
        !previous ||
        previous.phase !== event.payload.phase ||
        previous.connected !== event.payload.connected ||
        (previous.server_url ?? null) !== (event.payload.server_url ?? null) ||
        (previous.last_error ?? null) !== (event.payload.last_error ?? null);
      if (changed) publish();
    })
      .then((stop) => {
        unlistenVaultLive = stop;
      })
      .catch(() => {
        /* no event bridge outside a Tauri webview */
      });
    window.addEventListener('beforeunload', handleBeforeUnload);
    // Leaving the page (hidden tab, lost window focus) should not wait out the
    // realtime note debounce: send the pending body now.
    const onRealtimeNoteBlur = () => flushRealtimeNote();
    const onRealtimeNoteVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        flushRealtimeNote();
      }
    };
    window.addEventListener('blur', onRealtimeNoteBlur);
    document.addEventListener('visibilitychange', onRealtimeNoteVisibility);
    const onAiConfigChanged = () => {
      preferencesRevision += 1;
      publish();
    };
    window.addEventListener('znotes:ai-config-changed', onAiConfigChanged);
    // N77: the real close guard. `beforeunload` cannot await the in-app dialog,
    // so intercept the Tauri window's close request instead.
    void registerCloseGuard();
    // Desktop updater: check GitHub on startup when due and re-check once per
    // interval (default 12h); pauses while the window is hidden.
    if (isTauriDesktop()) {
      updateScheduler = createUpdateScheduler({
        store: updateStore,
        getSettings: () => ({
          autoUpdateCheck: settings.autoUpdateCheck,
          updateIntervalHours: settings.updateIntervalHours,
        }),
      });
      updateScheduler.start();
      document.addEventListener('visibilitychange', handleUpdateVisibility);
    }
    void bootstrapVault(null);
    return () => {
      window.removeEventListener('keydown', handleKeydown);
      window.removeEventListener('resize', handleViewportResize);
      palette?.destroy();
      palette = null;
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('blur', onRealtimeNoteBlur);
      document.removeEventListener('visibilitychange', onRealtimeNoteVisibility);
      window.removeEventListener('znotes:ai-config-changed', onAiConfigChanged);
      if (updateScheduler) {
        updateScheduler.stop();
        updateScheduler = null;
        document.removeEventListener('visibilitychange', handleUpdateVisibility);
      }
      unlistenCloseRequested?.();
      unlistenCloseRequested = null;
      unlistenSyncDoc?.();
      unlistenSyncDoc = null;
      unlistenSyncStatus?.();
      unlistenSyncStatus = null;
      unlistenVaultChanged?.();
      unlistenVaultChanged = null;
      unlistenVaultLive?.();
      unlistenVaultLive = null;
      unlistenVaultConflict?.();
      unlistenVaultConflict = null;
      flushRealtimeNote();
      cancelDocDerivedPublish();
      if (tempSharePushTimer !== undefined) {
        clearTimeout(tempSharePushTimer);
        tempSharePushTimer = undefined;
      }
      if (tempSharePollTimer !== undefined) {
        clearInterval(tempSharePollTimer);
        tempSharePollTimer = undefined;
      }
      if (collabIdentityTimer !== undefined) {
        clearInterval(collabIdentityTimer);
        collabIdentityTimer = undefined;
      }
      collabIdentity = null;
      notePresenceUnsubscribe?.();
      notePresenceUnsubscribe = null;
      notePresenceSession?.dispose();
      notePresenceSession = null;
      notePresenceKey = '';
      notePresencePeers = [];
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
      flushRealtimeNote();
      const controller = autosave;
      autosave = null;
      if (controller) {
        void controller.flush().finally(() => controller.dispose());
      }
    };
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
    useLayoutEffect(syncPreferencesToBackend, [
      settings.autosaveDelayMs,
      settings.snapshotIntervalMs,
      settings.firstLineIndent,
    ]);
    const [detailVisible, setDetailVisible] = useState(!detailCollapsed);
    const [railExpanded, setRailExpanded] = useState<boolean>(() => readRailExpanded());
    function handleRailToggle(): void {
      const next = !railExpanded;
      writeRailExpanded(next);
      setRailExpanded(next);
    }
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
    const collapsedRailWidth = viewportWidth <= 640 ? 56 : viewportWidth <= 900 ? 72 : 88;
    const railMaxWidth = Math.max(
      RAIL_MIN_WIDTH,
      Math.min(SIDEBAR_MAX_WIDTH, viewportWidth - 6 - 360),
    );
    const railWidth = railExpanded
      ? Math.min(Math.max(layout.sidebarWidth, RAIL_MIN_WIDTH), railMaxWidth)
      : collapsedRailWidth;
    const workspaceStageWidth = Math.max(
      0,
      viewportWidth - railWidth - (railExpanded ? 6 : 0),
    );
    // Keep at least ~360px for the editor; the content pane can be dragged
    // between LIST_MIN_WIDTH and min(LIST_MAX_WIDTH, remaining stage width).
    const contentMaxWidth = Math.max(
      LIST_MIN_WIDTH,
      Math.min(480, workspaceStageWidth - 6 - 360),
    );
    const contentWidth = Math.min(layout.listWidth, contentMaxWidth);
    // Docked AI column max width: keep ~360px for the workspace stage.
    const aiMaxWidth = Math.max(
      AI_MIN_WIDTH,
      Math.min(AI_MAX_WIDTH, workspaceStageWidth - 6 - 360),
    );
    // Whole-vault mode: the legacy `/sync`/`/collab` channel is bypassed, so the
    // editor joins the presence-only room over the live vault socket (remote
    // cursors/selections). Uninitialised accounts keep the legacy collab room.
    const wholeVaultMode =
      wholeVaultSyncReady ||
      (vaultLiveStatus !== null && vaultLiveStatus.phase !== 'offline') ||
      (vaultLiveStatus?.connected ?? false);
    // Share availability: whole-vault mode follows the live vault channel
    // (the legacy `/sync` status is stale/offline there); otherwise the legacy
    // single-document status decides.
    const shareAvailability = wholeVaultMode
      ? vaultShareAvailability(vaultLiveStatus, vaultShareServerUrl())
      : shareEntryAvailability(shareSyncStatus);
    // Signed-out / offline fallback: anonymous temporary single-note share
    // against the configured (or built-in default) server.
    const shareEntry = shareAvailability.available
      ? shareAvailability
      : tempShareEntryAvailability(
          shareAvailability.serverUrl ||
            vaultShareServerUrl() ||
            shareSyncStatus?.server_url ||
            DEFAULT_SERVER_URL,
        );
    const shareMode: 'account' | 'temp' = shareAvailability.available ? 'account' : 'temp';
    const accountCollabConfig: CollabRoomConfig | null = wholeVaultMode
      ? presenceRoomFor(collabIdentity, vaultLiveStatus, activeNote)
      : collabRoomFor(collabIdentity, shareSyncStatus, activeNote?.node.id ?? null);
    // Anonymous temporary share: while the shared note is open in the desktop
    // editor, join the share's presence room so the owner's editing cursor
    // appears on every share page (read-only and editable) and visitors'
    // cursors appear here. An account room takes precedence when present.
    const tempSharePresenceNoteId =
      editorVisible && showedNoteId !== null && showedNoteId === activeNote?.node.id
        ? showedNoteId
        : null;
    const collabConfig: CollabRoomConfig | null =
      accountCollabConfig ??
      tempSharePresenceRoom(tempShareMappings, tempSharePresenceNoteId);
    // The note this device is currently viewing (the editor is visible on the
    // active tab); reported to the account-wide note-location channel so other
    // devices can frame the row in the explorer.
    const presenceNoteUid =
      editorVisible &&
      activeNote &&
      showedNoteId === activeNote.node.id &&
      activeNote.node.node_type === 'note'
        ? (activeNote.node.uid ?? '').trim() || null
        : null;
    useLayoutEffect(() => {
      syncNotePresence(presenceNoteUid);
    });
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
    // Browser build: resolve Markdown `assets/<name>` references against the
    // server attachment endpoint; the desktop keeps its local vault resolver.
    const resolveAssetUrl = webAttachmentAccess ? resolveWebAssetUrl : undefined;
    const sourceMode =
      activeNote && currentDoc ? (
        SourceModeComponent ? (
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
        )
      ) : null;
    function cancelDialog() {
      if (closeDialog) settleCloseChoice('cancel');
      else {
        abandonDialog = false;
        publish();
      }
    }
    const dialogId = closeDialog ? closeDialogTitleId : abandonDialogTitleId;
    return (
      <div className="app-shell" data-tab={activeTab}>
        <ShellTopBar
          narrow={narrow}
          heading={heading}
          vaultPath={vaultPath}
          editorVisible={editorVisible}
          activeNote={activeNote}
          currentDoc={currentDoc}
          navigation={navigation}
          breadcrumbs={breadcrumbs}
          creating={creating}
          collaborators={collaborators}
          switchTab={switchTab}
          openCommands={() => palette?.open('commands')}
          toggleFocus={() => {
            navigation.focused = !navigation.focused;
            publish();
          }}
          newNote={newNote}
          aiStore={aiPanel}
        />
        <ShellOverlays
          transferBusy={transferBusy}
          transferDialog={transferDialog}
          dbPath={dbPath}
          handleImported={handleImported}
          closeTransferDialog={closeTransferDialog}
          importPicker={importPicker}
          onImportPick={(kind) => importPicker?.resolve(kind)}
          closeDialog={closeDialog}
          abandonDialog={abandonDialog}
          permanentSaveFailure={permanentSaveFailure}
          dialogId={dialogId}
          closeActionLabel={closeActionLabel}
          settleCloseChoice={settleCloseChoice}
          cancelDialog={cancelDialog}
          handleAbandonSave={handleAbandonSave}
          recoveryDrafts={recoveryDrafts}
          recoveryOpen={recoveryPromptOpen}
          recoveryBusyId={recoveryBusyId}
          recoveryDialogId={recoveryDialogId}
          onRestoreRecoveryDraft={(draft) => void restoreRecoveryDraft(draft)}
          onDiscardRecoveryDraft={(draft) => void discardRecoveryDraft(draft)}
          onDismissRecovery={dismissRecoveryPrompt}
        />
        <Suspense fallback={null}>
          <UpdatePrompt store={updateStore} />
        </Suspense>
        {initState === 'error' ? (
          <div className="workspace-main" data-tab="error">
            <VaultErrorPage
              initError={initError}
              vaultPathInput={vaultPathInput}
              onVaultPathInput={(value) => {
                vaultPathInput = value;
                publish();
              }}
              onOpenVault={() => void bootstrapVault(vaultPathInput.trim() || null)}
              onRetry={() => void bootstrapVault(null)}
            />
          </div>
        ) : (
          <div className="workspace-main" data-tab={activeTab}>
            <WorkspaceNav
              tab={activeTab}
              onselect={switchTab}
              onquicknew={() => void quickNew()}
              expanded={railExpanded}
              ontoggle={handleRailToggle}
              railwidth={railWidth}
              dragging={railDragging}
              accountsignedin={railAccount.signedIn}
              accountname={railAccount.email}
              onlogout={() => void handleRailLogout()}
              onopenaccount={handleRailOpenAccount}
            />
            {railExpanded && (
              <Splitter
                value={railWidth}
                min={RAIL_MIN_WIDTH}
                max={railMaxWidth}
                label="调整功能栏宽度"
                resize={handleRailResize}
                onDragChange={handleRailDragChange}
              />
            )}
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
                  data-tab-motion={tabMotion ?? undefined}
                  inert={middleHidden}
                  aria-hidden={middleHidden}
                >
                  <div className="workspace-tab-panel" hidden={activeTab !== 'home'}>
                    <WorkspaceHome
                      store={notes}
                      create={() => void quickNew()}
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
                          presence={notePresencePeers}
                          onfolder={explorerOnFolder}
                          oncreate={explorerOnCreate}
                          onselectnote={explorerOnSelectNote}
                          onimport={explorerOnImport}
                          onexport={explorerOnExport}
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
                          onopen={(hit, target, targetIndex) => void handleSearchOpen(hit, target, targetIndex)}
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
                        active={activeTab === 'settings'}
                        preferencesRevision={preferencesRevision}
                        updateStore={updateStore}
                        desktop={isTauriDesktop()}
                        theme={themePreference}
                        onthemechange={(next) => {
                          themePreference = next;
                          void pushLocalPreferences();
                          publish();
                        }}
                        syncServerUrl={shareAvailability.serverUrl || null}
                        liveStatus={vaultLiveStatus}
                        onvaultchanged={(reason) => void handleVaultSyncChanged(reason)}
                        onaccountchange={handleAccountChange}
                        accountRevision={accountRevision}
                        accountSyncError={accountSyncError}
                        onexportlibrary={() => void handleExportScope({ kind: 'library' })}
                        onimportlibrary={() => void handleImportInto(defaultImportParent())}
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
                  <WorkspaceEditorPane
                    activeTab={activeTab}
                    activeNote={activeNote}
                    currentDoc={currentDoc}
                    dbPath={dbPath}
                    initState={initState}
                    lazyError={lazyError}
                    noteDir={noteDir}
                    attachmentSizes={attachmentSizes}
                    noteDirReady={noteDirReady}
                    resolveAssetUrl={resolveAssetUrl}
                    editorSessionKey={editorSessionKey}
                    editorKey={editorKey}
                    sourceView={sourceView}
                    readingWidth={readingWidth}
                    readingFullWidth={readingFullWidth}
                    firstLineIndent={settings.firstLineIndent}
                    narrow={narrow}
                    editorColumnRef={editorColumnRef}
                    toolbarSlot={toolbarSlot}
                    setToolbarSlot={setToolbarSlot}
                    detailCollapsed={detailCollapsed}
                    detailVisible={detailVisible}
                    detailId={detailId}
                    detailTab={detailTab}
                    tagFilterIds={tagFilterIds}
                    outlineItems={outlineItems}
                    wordCount={wordCount}
                    OutlinePanelComponent={OutlinePanelComponent}
                    BacklinksPanelComponent={BacklinksPanelComponent}
                    TagsPanelComponent={TagsPanelComponent}
                    MetadataPanelComponent={MetadataPanelComponent}
                    HistoryPanelComponent={HistoryPanelComponent}
                    onRenameTitle={renameActiveNoteTitle}
                    onHistoryRolledBack={handleHistoryRolledBack}
                    WordCountComponent={WordCountComponent}
                    EditorComponent={EditorComponent}
                    sourceMode={sourceMode}
                    notes={notes}
                    saveState={saveState}
                    permanentSaveFailure={permanentSaveFailure}
                    autosave={autosave}
                    abandonControl={abandonDialogControl}
                    titleDraft={titleDraft}
                    titleEditing={titleEditing}
                    commitTitle={commitTitle}
                    handleTitleKeydown={handleTitleKeydown}
                    handleTitleFocus={handleTitleFocus}
                    handleTitleChange={handleTitleChange}
                    people={people}
                    collabConfig={collabConfig}
                    onPresence={onPresence}
                    bindEditor={bindEditor}
                    handleEditorChange={handleEditorChange}
                    handleOpenUrl={handleOpenUrl}
                    handleRevealUrl={handleRevealUrl}
                    handleExportAttachment={handleExportAttachment}
                    onExportNote={(format) => void handleExportNote(format)}
                    openNoteById={openNoteById}
                    openWikiLink={(noteId, target) => void openWikiLinkTarget(noteId, target)}
                    skipScrollRestore={scrollRestoreSkipSessionKey === editorSessionKey}
                    scrollControlRef={editorScrollHolder}
                    toggleSourceView={toggleSourceView}
                    closeEditor={closeEditor}
                    commitReadingWidth={commitReadingWidth}
                    toggleReadingFullWidth={toggleReadingFullWidth}
                    toggleDetail={toggleDetail}
                    selectDetailTab={selectDetailTab}
                    handleDetailTabKeydown={handleDetailTabKeydown}
                    jumpToHeading={jumpToHeading}
                    handleTagFilter={handleTagFilter}
                    retryOpenNote={retryOpenNote}
                    newNote={newNote}
                    onMoveToFolder={moveActiveNoteToFolder}
                    docSize={docSize}
                    shareAvailability={shareEntry}
                    shareOpenNoteId={shareOpenNoteId}
                    setShareOpenNote={setShareOpenNote}
                    accessToken={collabIdentity?.token ?? ''}
                    publishNoteBeforeShare={publishNoteBeforeShare}
                    retryShareSync={retryShareSync}
                    resolveDocId={wholeVaultModeActive() ? resolveNoteDocIdForShare : undefined}
                    shareMode={shareMode}
                    tempShareMapping={
                      tempShareMappings.find((item) => item.note_id === activeNote?.node.id) ?? null
                    }
                    tempShareGetMarkdown={() => {
                      const id = activeNote?.node.id;
                      if (id === undefined) return '';
                      const live = currentNoteMarkdownForTemp(id);
                      if (live !== null) return live;
                      const note = notes.activeNote;
                      return note && note.node.id === id ? markdownFromBlocks(note.blocks) : '';
                    }}
                    tempShareCreate={createTempShare}
                    tempShareRevoke={revokeTempShare}
                    tempShareForget={(mapping) => forgetTempShareMapping(mapping.note_id)}
                  />
                </aside>
              </div>
            </div>
            <AiDock
              store={aiPanel}
              layout={layout}
              maxWidth={aiMaxWidth}
              activeNoteId={activeNote ? activeNote.node.id : null}
              activeNoteTitle={activeNote ? activeNote.node.title : ''}
              getNoteMarkdown={currentNoteMarkdownForAi}
              onOpenSettings={openAiSettings}
              onNotesMutated={handleAiNotesMutated}
              revision={preferencesRevision}
            />
          </div>
        )}
        {loginGateOpen && (
          <LoginGate
            onaccountchange={handleAccountChange}
            onvaultchanged={(reason: string) => void handleVaultSyncChanged(reason)}
            onclose={closeLoginGate}
          />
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
