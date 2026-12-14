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

import WorkspaceNav from './WorkspaceNav';
import AvatarStack from '../../components/AvatarStack';
import { MenuButton, Splitter } from './PaneControls';
function motionDuration() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 220;
}
import { WorkspaceNavigation } from './navigation';
import WorkspaceHome from './WorkspaceHome';
import {
  LIST_MAX_WIDTH,
  LIST_MIN_WIDTH,
  LayoutStore,
  SIDEBAR_COMPACT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from '../../stores/layout';
import { NotesStore } from '../../stores/notes';
import ExplorerTree from '../explorer/ExplorerTree';
import NoteList from '../notelist/NoteList';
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
// N35 rework: install the whiteboard's IPC backend once at app init. The
// component itself is a lazy chunk; only the light seam module is imported
// statically (it pulls in no editor/graph code).
import { createWhiteboardApi, setWhiteboardApi } from '../whiteboard/whiteboardApi';
// N84: the note-type badge / switch menu and its IPC seam. The menu is a
// small token-only component; the seam module only imports the generated
// bindings, so neither pulls the editor or graph chunks into first paint.
import NoteTypeMenu from '../notetypes/NoteTypeMenu';
import { createNoteTypeApi } from '../notetypes/api';
import { INITIAL_MARKDOWN, type NoteType } from '../notetypes/types';
import CreateNote from '../notetypes/CreateNote';
import type { SwitchWarning } from '../notetypes/switchPlan';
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

type ViewMode = 'home' | 'library' | 'note' | 'trash' | 'graph' | 'whiteboard' | 'settings';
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
  // N84: note sub-type IPC (read the stored type, switch with migration).
  const noteTypeApi = createNoteTypeApi();
  const navigationId = `${shellId}-navigation`;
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
  let viewMode: ViewMode = 'home',
    previousPage: ViewMode = 'home';
  let notice: string | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let sourceDraftMissingWarned = false;
  let editorHost: EditorHostModule | null = null;
  let EditorComponent: EditorHostModule['Editor'] | null = null;
  let SourceModeComponent: typeof import('../editor/source/SourceMode').default | null = null;
  let OutlinePanelComponent: typeof import('../editor/outline/OutlinePanel').default | null = null;
  let WordCountComponent: typeof import('../editor/outline/WordCount').default | null = null;
  let GraphViewComponent: typeof import('../graph/GraphView').default | null = null;
  let WhiteboardComponent: typeof import('../whiteboard/Whiteboard').default | null = null;
  let SearchPanelComponent: typeof import('../search/SearchPanel').default | null = null;
  let BacklinksPanelComponent: typeof import('../links/BacklinksPanel').default | null = null;
  let TagsPanelComponent: typeof import('../tags/TagsPanel').default | null = null;
  let MindMapComponent: typeof import('../mindmap/MindMap').default | null = null;
  let editorRef: EditorHandle | null = null;
  const bindEditor = (ref: EditorHandle | null) => {
    editorRef = ref;
  };
  let sourceModeRef: import('../editor/source/SourceMode').SourceHandle | null = null;
  const bindSource = (ref: typeof sourceModeRef) => {
    sourceModeRef = ref;
  };
  let searchOpen = false;
  let searchReturnFocus: HTMLElement | null = null;
  let detailCollapsed = readDetailPreference()?.collapsed ?? true;
  let detailTab: DetailTab = 'outline';
  // N97: reading column width (px) and full-width mode, plus the note id whose
  // controlled share dialog is open in the editor header menu.
  let readingWidth = readingPreferences.width;
  let readingFullWidth = readingPreferences.fullWidth;
  let shareOpenNoteId: number | null = null;
  let tagFilterIds: number[] | null = null;
  let mindmapOpen = false,
    mindmapMarkdown = '',
    mindmapReadonly = false;
  let currentDoc: PMNode | null = null,
    showedNoteId: number | null = null,
    noteDir: string | null = null;
  let noteDirReady = false;
  let noteType: NoteType = 'text',
    noteTypeBusy = false;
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
  function boardMarkdown() {
    const activeNote = notes.activeNote;
    if (largeDocLevel === 'huge') return largeDocMarkdown;
    if (editorHost && currentDoc) {
      try {
        return editorHost.editorDocToMarkdown(currentDoc).markdown;
      } catch {
        // Fall through to the stored body below.
      }
    }
    if (activeNote) return markdownFromBlocks(activeNote.blocks);
    return '';
  }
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
      // Return to the note that was open when the app was last closed.
      await restoreLastNote();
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

  async function ensureGraphView(): Promise<void> {
    if (GraphViewComponent) return;
    try {
      const module = await import('../graph/GraphView');
      GraphViewComponent = module.default;
    } catch (error) {
      lazyError = `关系图加载失败：${errorMessage(error)}`;
    }
    publish();
  }

  /** N35 rework: the whiteboard canvas is its own lazy chunk. */
  async function ensureWhiteboard(): Promise<void> {
    if (WhiteboardComponent) return;
    try {
      const module = await import('../whiteboard/Whiteboard');
      WhiteboardComponent = module.default;
    } catch (error) {
      lazyError = `白板加载失败：${errorMessage(error)}`;
    }
    publish();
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

  async function ensureMindMap(): Promise<void> {
    if (MindMapComponent) return;
    try {
      const module = await import('../mindmap/MindMap');
      MindMapComponent = module.default;
    } catch (error) {
      lazyError = `思维导图加载失败：${errorMessage(error)}`;
    }
    publish();
  }

  /* ---------------------------------------------------------------------- */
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
    if (next && viewMode === 'note') {
      if (navigation.narrow) navigation.mobilePane = 'list';
      else if (navigation.listHidden) navigation.toggleListPane();
    }
  }

  /**
   * Enter the mind-map view for the open note.
   *
   * A >5 MB note is refused: it holds the empty placeholder document until it
   * is parsed, and rendering/writing the map would bypass the N59 placeholder
   * protection. Notes with body content open read-only (the map only knows
   * headings/lists); pure-outline notes stay editable with write-back.
   */
  async function enterMindMap(): Promise<void> {
    if (!editorHost || !currentDoc) return;
    if (largeDocLevel === 'huge') {
      setNotice('笔记超过 5 MB，为避免破坏占位保护，无法打开思维导图。');
      return;
    }
    if (!(await exitSourceModeIfNeeded())) return;
    if (!MindMapComponent) await ensureMindMap();
    if (!MindMapComponent) {
      setNotice(lazyError ?? '思维导图尚不可用');
      return;
    }
    const markdown = editorHost.editorDocToMarkdown(currentDoc).markdown;
    // Detect body content lazily (never a static import: the mindmap chunk must
    // stay out of the first-paint bundle).
    try {
      const { hasBodyBeyondHeadings } = await import('../mindmap/fromNote');
      mindmapReadonly = hasBodyBeyondHeadings(markdown);
    } catch {
      // If the guard module cannot load, be conservative and keep it read-only.
      mindmapReadonly = true;
    }
    mindmapMarkdown = markdown;
    mindmapOpen = true;
    publish();
    ensureDetailPanel();
  }

  function exitMindMap(): void {
    mindmapOpen = false;
    publish();
    // Persist any pending map edit immediately instead of waiting for the
    // debounce; a read-only map has nothing pending, so this is a no-op there.
    void autosave?.flush();
  }

  async function toggleMindMap(): Promise<void> {
    if (mindmapOpen) {
      exitMindMap();
    } else {
      await enterMindMap();
    }
  }

  /**
   * Write a map edit back into the shared document and let the existing
   * autosave debounce persist it. The `mindmapMarkdown` prop is deliberately
   * not updated: the map already holds the edit, and echoing it back could
   * oscillate on Markdown normalization differences.
   */
  function handleMindMapChange(markdown: string): void {
    if (!editorHost) return;
    let doc: PMNode;
    try {
      doc = editorHost.markdownToEditorDoc(markdown).doc;
    } catch (error) {
      setNotice(`思维导图内容无法回写：${errorMessage(error)}`);
      return;
    }
    const same = currentDoc?.eq(doc) ?? false;
    currentDoc = doc;
    hugePlaceholderDoc = false;
    editorKey += 1;
    publish();
    if (!same) autosave?.change();
  }

  function closeMindMap(): void {
    mindmapOpen = false;
    mindmapReadonly = false;
    mindmapMarkdown = '';
    publish();
  }

  /** Drop the graph cache after a save or a tree mutation. */
  async function invalidateGraphCache(): Promise<void> {
    const path = notes.dbPath;
    if (!path) return;
    try {
      const graph = await import('../graph/graphApi');
      graph.clearGraphCache(path);
    } catch {
      // A static graph chunk is optional for the rest of the shell.
    }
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
      void invalidateGraphCache();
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
    closeMindMap();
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
    options: { recreateAutosave?: boolean; type?: NoteType } = {},
  ): Promise<void> {
    const { recreateAutosave = true, type } = options;
    const generation = (documentGeneration += 1);
    const noteId = note.node.id;
    showedNoteId = noteId;
    sourceView = false;
    // A share dialog belongs to the note that opened it; never carry it over.
    shareOpenNoteId = null;
    // A new document also ends the mind-map session (its snapshot is stale).
    closeMindMap();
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

    // N84: the sub-type is a `nodes` column, so it is fetched alongside the
    // body. A caller that just switched the type passes the committed value
    // instead, avoiding a second read. A failure degrades to text, matching
    // the backend's lenient read.
    if (type !== undefined) {
      noteType = type;
    } else if (path) {
      try {
        noteType = await noteTypeApi.getNoteType(path, noteId);
      } catch {
        noteType = 'text';
      }
      if (generation !== documentGeneration) return;
    }

    if (recreateAutosave) createAutosaveFor(note);
    // N84: a whiteboard-type note opens on the canvas, not in the prose editor.
    // The canvas is still a view (N35), so the body stays untouched.
    if (noteType === 'whiteboard') {
      navigation.focused = false;
      viewMode = 'whiteboard';
      void ensureWhiteboard();
    }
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

  /**
   * Drop a tag filter that cannot contain `noteId`.
   *
   * Graph, backlink, search and palette jumps can land on a note outside the
   * active allow-list; keeping the filter would leave the editor showing a note
   * the list can never highlight, which reads as "nothing selected".
   */
  async function browseFolder(id: number | null): Promise<void> {
    if (!notes.dbPath || !(await settleEditor())) return;
    notes.folderId = id;
    notes.selectNode(id);
    handleTagFilter([]);
    closeMindMap();
    navigation.focused = false;
    navigation.revealEditor();
    viewMode = 'library';
    publish();
  }

  function clearFilterExcludingNote(noteId: number): void {
    if (notes.folderNotes && !notes.folderNotes.some((row) => row.id === noteId)) {
      notes.folderId = null;
    }
    if (notes.filterNoteIds && !notes.filterNoteIds.has(noteId)) {
      tagFilterIds = null;
      notes.setFilterNoteIds(null);
      setNotice('当前笔记不在标签筛选结果中，已清除筛选。');
    }
  }

  async function openNoteById(noteId: number): Promise<void> {
    if (showedNoteId === noteId && currentDoc) {
      navigation.revealEditor();
      notes.selectNode(noteId);
      notes.selectNote(noteId);
      // Re-selecting the note already on screen still reconciles the filter:
      // it may have been applied after that note was opened.
      clearFilterExcludingNote(noteId);
      exitMindMap();
      viewMode = 'note';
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
    notes.selectNote(noteId);
    notes.selectNode(noteId);
    viewMode = 'note';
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
    navigation.revealEditor();
    await loadNoteDocument(note);
  }

  /** Re-open the note persisted by the previous session, if it still exists. */
  async function restoreLastNote(): Promise<void> {
    const last = layout.selectedNoteId;
    // The user may have picked a note while the vault was still bootstrapping.
    if (last === null || showedNoteId !== null) return;
    const request = documentGeneration;
    const note = await notes.openNote(last);
    if (request !== documentGeneration) return;
    if (!note) {
      // The note was deleted (or the vault changed) since last time.
      layout.selectNote(null);
      notes.selectNote(null);
      return;
    }
    notes.selectNode(last);
    notes.selectNote(last);
    viewMode = 'note';
    publish();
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
    navigation.mobilePane = null;
    // Remember what had focus so Esc can return it (N23 rework).
    searchReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await ensureSearchPanel();
    if (SearchPanelComponent) searchOpen = true;
    publish();
  }

  /**
   * Close the search panel and hand focus back to where it came from (N23
   * rework). Focus is only restored to a still-connected element, so a trigger
   * that was removed meanwhile does not throw; missing focus is a silent no-op.
   */
  function closeSearch(): void {
    searchOpen = false;
    publish();
    const target = searchReturnFocus;
    searchReturnFocus = null;
    if (target && target.isConnected) {
      target.focus();
    }
  }

  /** Open a search hit, then try to scroll the editor to the matched block. */
  async function handleSearchOpen(hit: SearchHitDto): Promise<void> {
    // Opening a note takes focus to the editor, so do not restore the trigger.
    searchReturnFocus = null;
    searchOpen = false;
    publish();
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
  function newNote(
    parent: number | null = viewMode === 'library'
      ? notes.folderId
      : viewMode === 'note'
        ? (notes.activeNote?.node.parent_id ?? null)
        : null,
  ): void {
    if (!notes.dbPath || creating || pendingCreate) return;
    const folder = notes.tree.find(({ node }) => node.id === parent)?.node;
    if (parent !== null && folder?.node_type !== 'folder') {
      setNotice('请选择一个文件夹。');
      return;
    }
    pendingCreate = { parent, folder: folder?.title || '根目录' };
    publish();
  }

  async function createSelectedNote(type: NoteType, title: string): Promise<void> {
    if (!pendingCreate || creating) return;
    const { parent } = pendingCreate;
    pendingCreate = null;
    creating = true;
    publish();
    try {
      if (!(await settleEditor())) return;
      const note = await notes.createNote(parent, title, {
        activate: false,
        type,
        content: INITIAL_MARKDOWN[type],
      });
      if (!note) {
        setNotice(notes.error ?? '新建笔记失败');
        return;
      }
      await openNoteById(note.node.id);
      await tick();
      if (showedNoteId === note.node.id && viewMode === 'note') {
        document.querySelector<HTMLElement>('.editor-body .ProseMirror')?.focus();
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

  async function enterPanel(mode: 'home' | 'trash' | 'graph'): Promise<void> {
    if (!notes.dbPath) {
      setNotice('尚未打开笔记库。');
      return;
    }
    if (!(await settleEditor())) return;
    navigation.focused = false;
    navigation.revealEditor();
    viewMode = mode;
    publish();
    closeMindMap();
    if (mode === 'graph') void ensureGraphView();
  }

  /**
   * Open the settings page (N71).
   *
   * Settings do not need an open vault, but a note being edited must still be
   * settled first: source mode is parsed back and the autosave controller is
   * flushed, so opening the page can never leave unsaved text behind. A paused
   * save keeps the user in the editor with the existing notice.
   */
  let settingsSection: 'appearance' | 'account' = 'appearance';
  async function enterSettings(section: 'appearance' | 'account' = 'appearance'): Promise<void> {
    if (!(await settleEditor())) return;
    navigation.focused = false;
    navigation.revealEditor();
    if (viewMode !== 'settings') previousPage = viewMode;
    settingsSection = section;
    viewMode = 'settings';
    closeMindMap();
  }

  /**
   * Show the open note on the whiteboard canvas (N35 rework).
   *
   * Autosave is flushed first so the persisted Markdown — which the board's
   * section anchors are derived from and the backend re-reads for orphan
   * detection — matches what the user currently sees. The canvas is a lazy
   * chunk, so it is loaded on demand.
   */
  async function enterWhiteboard(): Promise<void> {
    if (!notes.dbPath || !notes.activeNote) {
      setNotice('尚未打开笔记库或笔记。');
      return;
    }
    if (!(await settleEditor())) return;
    navigation.focused = false;
    viewMode = 'whiteboard';
    closeMindMap();
    void ensureWhiteboard();
  }

  function backToNote(): void {
    navigation.revealEditor();
    viewMode = notes.activeNote && currentDoc ? 'note' : 'home';
    publish();
    // Leaving the settings page is a likely moment for the account to have
    // changed (sign-in / sign-out), so re-resolve the room.
    void refreshCollabIdentity();
  }

  /**
   * Apply a note-type switch chosen in the menu (N84).
   *
   * Order matters: source mode must be exited and pending edits flushed first,
   * because the backend migrates the *stored* blocks and would otherwise leave
   * unsaved editor text describing the old shape. The command returns the
   * committed note, so the editor document is rebuilt from the migrated blocks
   * (turning list items into tasks, tasks into board columns, …) and the tree /
   * note list are reloaded so their `updated_at` ordering is fresh. A whiteboard
   * target opens the canvas; any other target returns to the prose editor.
   */
  async function handleNoteTypeChange(to: NoteType, warning: SwitchWarning | null): Promise<void> {
    const path = notes.dbPath;
    const noteId = showedNoteId;
    if (!path || noteId === null || noteTypeBusy || to === noteType) return;
    if (!(await exitSourceModeIfNeeded())) return;
    if (autosave) {
      await autosave.flush();
      if (saveState.status === 'conflict' || saveState.status === 'error') {
        setNotice('当前笔记尚未保存，请先处理保存提示，再切换类型。');
        return;
      }
    }
    noteTypeBusy = true;
    publish();
    try {
      const result = await noteTypeApi.setNoteType(path, noteId, to);
      noteType = result.to;
      // Adopt the committed body so the open note and its autosave baseline
      // describe the migrated content, then rebuild the editing surface.
      notes.activeNote = result.note;
      await loadNoteDocument(result.note, { type: result.to });
      if (result.to === 'whiteboard') {
        navigation.focused = false;
        viewMode = 'whiteboard';
        void ensureWhiteboard();
      } else {
        viewMode = 'note';
      }
      // The switch advances `updated_at`, so both panes refresh. The list order
      // and the explorer title stay in step with the stored row.
      await Promise.all([notes.refreshTree(), notes.reloadNotes()]);
      const message = result.warnings[0]?.message ?? warning?.message ?? null;
      if (message) setNotice(message);
    } catch (error) {
      setNotice(`切换笔记类型失败：${errorMessage(error)}`);
    } finally {
      noteTypeBusy = false;
      publish();
    }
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
      await openNoteById(node.id);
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
      run: () => void enterPanel('trash'),
    });
    registry.register({
      id: 'graph.open',
      title: '打开关系图',
      category: '视图',
      icon: 'graph',
      keywords: ['graph', 'links', 'guanxitu'],
      run: () => void enterPanel('graph'),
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
      !mindmapOpen &&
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
  let dragging = false;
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
  function toggleNoteBrowser() {
    if (viewMode === 'note') navigation.toggleListPane();
    else if (viewMode === 'library') backToNote();
    else void browseFolder(null);
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || pendingCreate) return;
    if (
      event.key === 'Escape' &&
      navigation.focused &&
      !navigation.mobilePane &&
      !searchOpen &&
      !document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')
    ) {
      navigation.focused = false;
      return;
    }
    if (event.key === 'Escape' && navigation.mobilePane) {
      navigation.mobilePane = null;
      return;
    }
    // N23: Ctrl+Shift+F opens full-text search.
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
    } else if (event.code === 'KeyE' && viewMode === 'note') {
      event.preventDefault();
      navigation.toggleEditorPane();
    }
  }

  function handleSidebarResize(width: number, commit: boolean): void {
    layout.setSidebarWidth(width, { persist: commit });
  }

  function handleListResize(width: number, commit: boolean): void {
    layout.setListWidth(width, { persist: commit });
  }

  function handleDragChange(next: boolean): void {
    dragging = next;
    publish();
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
      noteType = 'text';
      saveState = initialSaveState();
      editorSessionKey += 1;
      layout.selectNote(null);
      if (viewMode === 'note' || viewMode === 'whiteboard') viewMode = 'library';
      publish();
    }
    syncWatch();
  }
  let seenRevision = 0;
  function syncRevision() {
    const revision = notes.revision;
    if (revision === seenRevision) return;
    seenRevision = revision;
    void invalidateGraphCache();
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
    setWhiteboardApi(createWhiteboardApi());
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
    const compact = !narrow && layout.sidebarCompact;
    const [railCompact, setRailCompact] = useState(compact);
    const [railFading, setRailFading] = useState(false);
    useLayoutEffect(() => {
      if (narrow || !motionDuration()) {
        setRailCompact(compact);
        setRailFading(false);
        return;
      }
      if (compact === railCompact) {
        setRailFading(false);
        return;
      }
      setRailFading(true);
      if (!compact) setRailCompact(false);
      const timer = window.setTimeout(
        () => {
          setRailCompact(compact);
          setRailFading(false);
        },
        compact ? 110 : 210,
      );
      return () => window.clearTimeout(timer);
    }, [compact, narrow]);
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
    const sidebarWidth = !narrow && railCompact ? SIDEBAR_COMPACT_WIDTH : layout.sidebarWidth;
    const expandedListWidth = Math.min(layout.listWidth, layout.viewportWidth * 0.23);
    const listWidth = layout.listCollapsed ? 0 : expandedListWidth;
    const listHidden =
      viewMode !== 'library' &&
      (narrow ? navigation.mobilePane !== 'list' : viewMode !== 'note' || navigation.listHidden);
    const editorHidden = viewMode === 'note' && navigation.editorHidden;
    const writing = navigation.focused && viewMode === 'note' && !!currentDoc;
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
    const heading =
      viewMode === 'library'
        ? notes.folder?.title || '全部笔记'
        : viewMode === 'home'
          ? '首页'
          : viewMode === 'trash'
            ? '回收站'
            : viewMode === 'graph'
              ? '关系图'
              : viewMode === 'settings'
                ? '设置'
                : viewMode === 'whiteboard'
                  ? '白板'
                  : activeNote?.node.title || '笔记';
    const people = editorRef?.onlinePeople();
    const noteTypeControl = activeNote && (
      <NoteTypeMenu
        key={activeNote.node.id}
        type={noteType}
        blocks={activeNote.blocks}
        onchange={handleNoteTypeChange}
      />
    );
    const shareControl = activeNote && (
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
      />
    );
    // N97: in the editor the "…" menu owns the trigger, so ShareButton only
    // renders its dialog here. The whiteboard keeps the default entry above.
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
    const home = (
      <WorkspaceHome
        store={notes}
        create={() => newNote(null)}
        open={openNoteById}
        switchNote={() => void palette?.open('notes')}
        commands={() => void palette?.open('commands')}
      />
    );
    function splitter(sidebar: boolean) {
      return (
        <Splitter
          value={sidebar ? layout.sidebarWidth : layout.listWidth}
          min={sidebar ? SIDEBAR_MIN_WIDTH : LIST_MIN_WIDTH}
          max={sidebar ? SIDEBAR_MAX_WIDTH : LIST_MAX_WIDTH}
          label={sidebar ? '调整侧边栏宽度' : '调整笔记列表宽度'}
          resize={sidebar ? handleSidebarResize : handleListResize}
          onDragChange={handleDragChange}
        />
      );
    }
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
    function page() {
      if (initState === 'error')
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
      if (viewMode === 'settings')
        return (
          <SettingsPage
            initialSection={settingsSection}
            settings={settings}
            vaultPath={vaultPath}
            dbPath={dbPath}
            syncServerUrl={shareAvailability.serverUrl || null}
            onclose={() => {
              viewMode = previousPage;
              publish();
              void refreshCollabIdentity();
            }}
            onaccountchange={handleAccountChange}
            accountRevision={accountRevision}
            accountSyncError={accountSyncError}
          />
        );
      if (viewMode === 'trash')
        return dbPath && <TrashPanel dbPath={dbPath} api={trashApi} onrestore={restoreFromTrash} />;
      if (viewMode === 'graph')
        return dbPath && GraphViewComponent ? (
          <GraphViewComponent dbPath={dbPath} noteId={activeNote?.node.id ?? null} onopen={openNoteById} />
        ) : (
          <p className="editor-empty">{lazyError || '正在加载关系图…'}</p>
        );
      if (viewMode === 'whiteboard')
        return dbPath && activeNote && WhiteboardComponent ? (
          <div className="whiteboard-page">
            <div className="whiteboard-header" role="toolbar" aria-label="笔记类型">
              {noteTypeControl}
              <span className="editor-header-spacer" />
              {shareControl}
            </div>
            <div className="whiteboard-stage">
              <WhiteboardComponent
                dbPath={dbPath}
                noteId={activeNote.node.id}
                markdown={boardMarkdown()}
                onswitch={backToNote}
              />
            </div>
          </div>
        ) : (
          <p className="editor-empty">{lazyError || '正在加载白板…'}</p>
        );
      if (viewMode === 'home') return home;
      if (!activeNote || !currentDoc) {
        if (lazyError)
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
        return initState === 'loading' || activeNote ? <p className="editor-empty">正在加载…</p> : home;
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
            {/* N97: source / mind map / whiteboard / detail / share moved into
                the "…" menu. The left-hand note-type chip and save-status chip
                were removed at the product owner's request; the conflict
                banner below still surfaces anything that needs attention. */}
            <div className="editor-header" role="toolbar" aria-label="编辑器工具栏">
              <div
                className="editor-header-toolbar-slot"
                // The setter is stable; an inline arrow ref would detach and
                // reattach on every render and churn the portal target.
                ref={setToolbarSlot}
              />
              <EditorActionsMenu
                sourceView={sourceView}
                sourceDisabled={mindmapOpen}
                sourceTitle={
                  mindmapOpen
                    ? '请先返回编辑再查看源码'
                    : sourceView
                      ? '返回富文本编辑'
                      : '查看 Markdown 源码'
                }
                mindmapOpen={mindmapOpen}
                mindmapDisabled={!mindmapOpen && huge}
                mindmapTitle={
                  huge
                    ? '笔记超过 5 MB，无法打开思维导图'
                    : mindmapOpen
                      ? '返回编辑'
                      : '以思维导图查看当前笔记'
                }
                detailOpen={!detailCollapsed}
                shareDisabled={!shareAvailability.available}
                shareDisabledReason={shareAvailability.reason}
                fullWidth={readingFullWidth}
                onToggleSource={() => void toggleSourceView()}
                onToggleMindmap={() => void toggleMindMap()}
                onOpenWhiteboard={() => void enterWhiteboard()}
                onToggleDetail={toggleDetail}
                onOpenShare={() => {
                  shareOpenNoteId = activeNote.node.id;
                  publish();
                }}
                onToggleFullWidth={toggleReadingFullWidth}
              />
            </div>
            {/* Only the normal rich-text view gets width grips: source, mind
                map and whiteboard are separate layouts, and they are hidden
                below 900px / in full-width mode. */}
            {!sourceView && !mindmapOpen && !readingFullWidth && !narrow && (
              <ReadingWidthHandles
                width={readingWidth}
                column={editorColumnRef}
                onCommit={commitReadingWidth}
              />
            )}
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
              {!sourceView && !mindmapOpen && people && (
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
            <div className="editor-body" key={editorSessionKey}>
              {mindmapOpen ? (
                MindMapComponent && (
                  <div className="mindmap-host">
                    {mindmapReadonly && (
                      <div className="mindmap-readonly" role="status">
                        这篇笔记含正文，导图仅用于查看大纲，编辑请在正文中进行
                      </div>
                    )}
                    <div className="mindmap-host-body">
                      <MindMapComponent
                        markdown={mindmapMarkdown}
                        readonly={mindmapReadonly}
                        onchange={mindmapReadonly ? undefined : handleMindMapChange}
                      />
                    </div>
                  </div>
                )
              ) : (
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
              )}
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
      <div className={'app-shell' + (!narrow && railCompact ? ' compact' : '')}>
        <header className={'shell-toolbar' + (narrow ? ' narrow' : '')}>
          <div className="toolbar-left">
            {narrow && (
              <div className="mobile-nav">
                <button onClick={() => void enterPanel('home')}>首页</button>
                <button
                  aria-expanded={navigation.mobilePane === 'directory'}
                  onClick={() => navigation.toggleMobilePane('directory')}
                >
                  目录
                </button>
                {viewMode === 'note' ? (
                  <button
                    aria-expanded={navigation.mobilePane === 'list'}
                    onClick={() => navigation.toggleMobilePane('list')}
                  >
                    笔记
                  </button>
                ) : (
                  <button onClick={() => void browseFolder(null)}>笔记</button>
                )}
              </div>
            )}
            <div className="shell-brand">
              <MenuButton
                expanded={!layout.sidebarCompact}
                controls={navigationId}
                toggle={() => layout.toggleSidebar()}
              />
              <button
                className="brand-mark"
                aria-label="返回首页"
                title="首页"
                onClick={() => void enterPanel('home')}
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
              {viewMode === 'note' || viewMode === 'whiteboard' ? (
                <>
                  <button className="crumb crumb-root" onClick={() => void enterPanel('home')}>
                    首页
                  </button>
                  {breadcrumbs().map((folder) => (
                    <Fragment key={folder.id}>
                      <span className="crumb-sep" aria-hidden="true">/</span>
                      <button className="crumb" onClick={() => void browseFolder(folder.id)}>
                        {folder.title}
                      </button>
                    </Fragment>
                  ))}
                  {activeNote && (
                    <>
                      <span className="crumb-sep" aria-hidden="true">/</span>
                      <span className="crumb crumb-current" title={activeNote.node.title}>
                        {activeNote.node.title || '未命名'}
                      </span>
                    </>
                  )}
                </>
              ) : (
                <span className="crumb crumb-current">{heading}</span>
              )}
            </nav>
          </div>
          <button
            className="search-capsule"
            aria-label="搜索笔记"
            title="搜索笔记（Ctrl+Shift+F）"
            onClick={() => void openSearch()}
          >
            <Glyph name="search" size={16} />
            <span className="search-capsule-label">搜索笔记</span>
            <kbd className="search-capsule-key">Ctrl ⇧ F</kbd>
          </button>
          <div className="toolbar-actions">
            {!narrow && (
              <>
                {viewMode === 'note' && (
                  <button
                    className="tool"
                    title="笔记列表 (Ctrl+Alt+L)"
                    aria-label="切换笔记列表"
                    aria-pressed={!navigation.listHidden}
                    onClick={navigation.toggleListPane}
                  >
                    <Glyph name="columns" />
                  </button>
                )}
                <button
                  className="tool"
                  title="命令面板 (Ctrl+Shift+P)"
                  aria-label="命令面板"
                  onClick={() => palette?.open('commands')}
                >
                  <Glyph name="command" />
                </button>
              </>
            )}
            {activeNote && currentDoc && viewMode === 'note' && !editorHidden && (
              <button
                className="tool"
                title={navigation.focused ? '退出专注 (Esc)' : '专注写作'}
                aria-label="专注写作"
                aria-pressed={navigation.focused}
                onClick={() => {
                  navigation.mobilePane = null;
                  navigation.focused = !navigation.focused;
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
            {!!collaborators.length && viewMode === 'note' && <AvatarStack people={collaborators} />}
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
        {searchOpen && SearchPanelComponent && dbPath && (
          <SearchPanelComponent
            dbPath={dbPath}
            tree={notes.tree}
            onopen={handleSearchOpen}
            onclose={closeSearch}
          />
        )}
        <div
          className={[
            'panes',
            writing && 'writing',
            narrow && 'narrow',
            dragging && 'dragging',
            editorHidden && 'editor-collapsed',
          ]
            .filter(Boolean)
            .join(' ')}
          data-page={viewMode}
        >
          {narrow && navigation.mobilePane && (
            <button
              className="pane-scrim"
              aria-label="关闭导航"
              onClick={() => {
                navigation.mobilePane = null;
              }}
            />
          )}
          <aside
            id={navigationId}
            className={[
              'pane sidebar',
              navigation.mobilePane === 'directory' && 'mobile-open',
              !narrow && railCompact && 'compact',
              railFading && !narrow && 'rail-fading',
            ]
              .filter(Boolean)
              .join(' ')}
            inert={narrow ? navigation.mobilePane !== 'directory' : navigation.focused}
            style={{ width: sidebarWidth }}
            aria-label="侧边栏"
          >
            <div className="pane-inner sidebar-inner">
              <div
                className="sidebar-explorer"
                hidden={!narrow && railCompact}
                inert={!narrow && (railCompact || railFading)}
              >
                {dbPath ? (
                  <ExplorerTree
                    store={notes}
                    onfolder={browseFolder}
                    oncreate={newNote}
                    onselectnote={openNoteById}
                  />
                ) : (
                  <p className="sidebar-hint">
                    {initState === 'loading' ? '正在打开笔记库…' : '尚未打开笔记库'}
                  </p>
                )}
              </div>
              <nav className="navigation sidebar-tools" aria-label="工作区">
                <WorkspaceNav
                  compact={railCompact && !narrow}
                  viewMode={viewMode}
                  folder={notes.folderId}
                  resume={
                    activeNote && currentDoc && viewMode !== 'note'
                      ? activeNote.node.title || '未命名'
                      : undefined
                  }
                  searchOpen={searchOpen}
                  enterPanel={enterPanel}
                  browseAll={() => void browseFolder(null)}
                  backToNote={backToNote}
                  openSearch={openSearch}
                  enterSettings={() => void enterSettings()}
                />
              </nav>
            </div>
          </aside>
          {!navigation.focused && !narrow && !railCompact && splitter(true)}
          <section
            className={[
              'pane list',
              viewMode === 'library' && 'library',
              navigation.mobilePane === 'list' && 'mobile-open',
              viewMode !== 'library' && !narrow && navigation.listHidden && 'collapsed',
              navigation.editorHidden && !navigation.listHidden && 'fill',
            ]
              .filter(Boolean)
              .join(' ')}
            style={
              { width: listWidth, '--list-content-width': expandedListWidth + 'px' } as React.CSSProperties
            }
            aria-label="笔记列表"
            aria-keyshortcuts="Control+Alt+L"
            aria-hidden={listHidden}
            inert={listHidden}
          >
            <div className="pane-inner">
              {dbPath ? (
                <>
                  {tagFilterIds !== null && (
                    <button className="list-filter" onClick={() => handleTagFilter([])} title="清除筛选">
                      标签筛选 {tagFilterIds.length} <Glyph name="close" size={14} />
                    </button>
                  )}
                  <NoteList store={notes} onselect={openNoteById} />
                </>
              ) : (
                <p className="list-hint">{initState === 'loading' ? '正在加载…' : '暂无笔记'}</p>
              )}
            </div>
          </section>
          {viewMode === 'note' && !narrow && !navigation.listHidden && splitter(false)}
          {viewMode !== 'library' && (
            <main
              className={'pane editor' + (editorHidden ? ' collapsed' : '')}
              aria-label="编辑器"
              aria-keyshortcuts="Control+Alt+E"
              aria-hidden={editorHidden}
              inert={editorHidden}
            >
              <div className="pane-inner">{page()}</div>
            </main>
          )}
        </div>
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
