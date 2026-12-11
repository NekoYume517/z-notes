<script module lang="ts">
  /**
   * Close / note-switch guard primitives (N77).
   *
   * `flush()` reports whether content actually reached disk, but a close or a
   * note switch cannot assume it. When autosave is paused (`conflict` or
   * `error`) the shell must ask, not silently proceed. These are pure and
   * exported from the module context so the tests drive the exact decision the
   * component runs (same technique as `Editor.svelte`'s module exports).
   */
  import type { FlushResult } from '../editor/autosave';
  import type { CollabIdentityDto, SyncStatusDto } from '../../ipc/bindings';
  import type { CollabRole } from '../collab/collabModel';

  /** The collaboration room the open editor should join. */
  export interface CollabRoomChoice {
    docId: string;
    serverUrl: string;
    token: string;
    role: CollabRole;
    displayName: string;
  }

  /**
   * How often the shell re-resolves the collaboration identity (N86).
   *
   * The host rotates the access token once it is within its refresh lead time
   * (180 s, see `REFRESH_LEEWAY_SECS` in `commands/collab.rs`), so checking at
   * least once a minute means a rotation always happens on a check *before* the
   * deadline. The previous five-minute timer could leave a socket on an
   * already-expired token for minutes.
   */
  export const COLLAB_IDENTITY_CHECK_MS = 45_000;

  /**
   * Decide which collaboration room the open note joins (N86).
   *
   * The identity is resolved by the host bridge, never invented here. A room
   * only exists when all three hold:
   *
   * * the host resolved an identity (a signed-in account with a usable token);
   * * the sync server is connected — an offline server carries no live room, so
   *   its identity is cleared instead of left pointing at a dead socket;
   * * a note is open (the room is per document).
   */
  export function collabRoomFor(
    identity: Pick<CollabIdentityDto, 'server_url' | 'token' | 'role' | 'display_name'> | null,
    status: Pick<SyncStatusDto, 'phase' | 'server_url'> | null,
    noteId: number | null,
  ): CollabRoomChoice | null {
    if (!identity || !identity.token || !identity.server_url) return null;
    if (noteId === null || !Number.isFinite(noteId)) return null;
    if (!status || !status.server_url) return null;
    if (status.phase === 'offline' || status.phase === 'error') return null;
    return {
      // Same rule as `docIdForNote`, spelled here so the module-context helper
      // does not depend on the instance script's imports.
      docId: `note-${Math.trunc(noteId)}`,
      serverUrl: identity.server_url,
      token: identity.token,
      role: identity.role === 'read' ? 'read' : 'write',
      displayName: identity.display_name,
    };
  }

  /** Whether the share entry can open its panel, and why it cannot. */
  export interface ShareEntryAvailability {
    available: boolean;
    /** Server address to prefill in the panel; empty when unknown. */
    serverUrl: string;
    /** One actionable sentence shown in the disabled entry. */
    reason: string;
  }

  /**
   * Decide whether "分享" may open the SharePanel (N85).
   *
   * A share is minted on the same self-hosted server the shell syncs with, so
   * the entry is only usable once that connection exists. Before the first
   * `sync_status` answer (or when the server URL is unknown), the entry stays
   * visible but explains what to do instead of opening an empty panel.
   */
  export function shareEntryAvailability(
    status: Pick<SyncStatusDto, 'phase' | 'server_url'> | null,
  ): ShareEntryAvailability {
    if (!status || !status.server_url) {
      return {
        available: false,
        serverUrl: '',
        reason: '先连接同步服务器才能分享：在侧边栏点「连接同步…」。',
      };
    }
    if (status.phase === 'offline') {
      return {
        available: false,
        serverUrl: status.server_url,
        reason: '同步服务器当前离线，恢复连接后再分享。',
      };
    }
    return { available: true, serverUrl: status.server_url, reason: '' };
  }

  /** Explanation shown by the in-app close/switch dialog while paused. */
  export const CLOSE_PAUSED_PROMPT =
    '有未保存的更改处于冲突或保存失败状态，直接关闭会丢失最近的编辑。请选择如何处理：';

  /** The three ways out of a paused close/switch. */
  export type CloseChoice = 'keep-local' | 'discard-local' | 'cancel';

  /** Each choice plus its action-verb label, in the order the dialog renders. */
  export const CLOSE_PAUSED_ACTIONS: ReadonlyArray<{ choice: CloseChoice; label: string }> = [
    { choice: 'keep-local', label: '保留本地并保存' },
    { choice: 'discard-local', label: '放弃本地更改' },
    { choice: 'cancel', label: '取消关闭' },
  ];

  /** What the guard needs from an autosave controller (kept structural). */
  export interface CloseChoiceHandlers {
    /** Keep the local edits: overwrite (conflict) or retry (error). */
    keepAndSave(): Promise<void>;
    /** Abandon the local edits without writing. */
    discard(): Promise<void>;
    /** Flush again to confirm a keep-and-save actually landed. */
    flush(): Promise<FlushResult>;
  }

  /**
   * Apply the user's choice and answer "may the window close / note switch?".
   *
   * * `cancel` → `false` (stay put); nothing is written.
   * * `discard-local` → `false` local edits are dropped, then `true` (proceed);
   *   the discard path never writes the local content.
   * * `keep-local` → keep-and-save, then flush; proceed only when the retry
   *   actually saved. A retry that is still paused keeps the window open.
   */
  export async function resolveCloseChoice(
    choice: CloseChoice,
    handlers: CloseChoiceHandlers,
  ): Promise<boolean> {
    if (choice === 'cancel') return false;
    if (choice === 'discard-local') {
      await handlers.discard();
      return true;
    }
    await handlers.keepAndSave();
    const result = await handlers.flush();
    return result.saved === true;
  }

  /* ---------------------------------------------------------------------- */
  /* Permanent save failure exit (N64)                                      */
  /* ---------------------------------------------------------------------- */

  /**
   * How a save failure behaves.
   *
   * * `permanent` — retrying cannot help: the disk is full or the vault is not
   *   writable. The shell must offer a way out instead of retrying forever and
   *   locking the user in the note.
   * * `temporary` — a lock, a busy database, a timeout, or an unrecognised
   *   hiccup. The existing retry behaviour stays and no discard exit is shown:
   *   offering "throw your changes away" for a transient lock would push the
   *   user to lose work that a retry can still save.
   */
  export type SaveFailureKind = 'permanent' | 'temporary';

  /**
   * Signatures of a permanently failing write, from the OS and from SQLite.
   *
   * The command's `message` is deliberately coarse ("database error",
   * "database I/O error"); the cause arrives in `detail` (e.g. "os error 28",
   * "database or disk is full"). The shell records message **and** detail, so
   * these signatures are what tell a full disk / read-only vault apart from a
   * temporary lock. Anything unrecognised stays temporary.
   */
  const PERMANENT_SAVE_FAILURE_PATTERNS: readonly RegExp[] = [
    /no space left on device/i,
    /not enough space/i,
    /disk (?:is )?full/i,
    /database or disk is full/i,
    /disk quota/i,
    /os error 28\b/i, // ENOSPC
    /os error 30\b/i, // EROFS
    /read[- ]?only (?:file system|database)/i,
    /attempt to write a readonly database/i,
    /readonly database/i,
    /unable to open database file/i,
    /sqlite_cantopen/i,
    /permission denied/i,
    /access is denied/i,
    /os error (?:5|13)\b/i, // ERROR_ACCESS_DENIED / EACCES
    /磁盘(?:空间)?已满/,
    /空间不足/,
    /只读/,
    /没有(?:写入)?权限|权限不足|拒绝访问/,
  ];

  /** Classify a save failure message (message + backend detail) as permanent or temporary. */
  export function saveFailureKind(message: string | null | undefined): SaveFailureKind {
    const text = (message ?? '').trim();
    if (!text) return 'temporary';
    return PERMANENT_SAVE_FAILURE_PATTERNS.some((pattern) => pattern.test(text))
      ? 'permanent'
      : 'temporary';
  }

  /**
   * The readable failure text recorded in the autosave state.
   *
   * The stock adapter throws only the coarse `message`; the shell's write path
   * keeps `detail` too because that is where the disk-full / permission cause
   * lives. The two are joined once, so neither the banner nor the classifier
   * has to guess.
   */
  export function saveFailureMessage(message: string, detail?: string | null): string {
    const base = message.trim();
    const extra = (detail ?? '').trim();
    if (!extra || extra === base || base.includes(extra)) return base;
    return `${base}：${extra}`;
  }

  /** Banner explanation while a save failure cannot be fixed by retrying. */
  export const PERMANENT_SAVE_PROMPT =
    '保存无法完成：磁盘已满或没有写入权限，继续编辑也不会写入磁盘。可以先释放空间或修复权限后重试，或放弃这次更改并离开这篇笔记。';

  /** Close-dialog prompt when a permanent failure makes saving impossible. */
  export const PERMANENT_CLOSE_PROMPT =
    '保存无法完成（磁盘已满或没有写入权限）。关闭窗口会丢弃自上次成功保存以来的更改，且无法恢复。';

  /** The two actions of the discard-and-leave confirmation. */
  export const ABANDON_SAVE_ACTIONS = {
    abandon: '放弃更改并离开',
    cancel: '继续编辑',
  } as const;

  /** Second confirmation for the discard exit; says exactly what is lost. */
  export const ABANDON_SAVE_CONFIRM_PROMPT =
    '放弃后，自上次成功保存以来的更改会被丢弃，不会写入这篇笔记，也无法恢复。确定放弃并离开吗？';

  /** What the discard exit needs from the shell (kept structural, like above). */
  export interface AbandonSaveHandlers {
    /** Stop retrying and leave the note without writing the local content. */
    abandon(): Promise<void>;
  }

  /**
   * Apply the discard exit's second confirmation.
   *
   * `false` (cancelled) changes nothing; `true` runs the abandon path exactly
   * once. The copy never writes the local content — the point of the exit is
   * that writing it is impossible.
   */
  export async function confirmAbandonSave(
    confirmed: boolean,
    handlers: AbandonSaveHandlers,
  ): Promise<boolean> {
    if (!confirmed) return false;
    await handlers.abandon();
    return true;
  }
</script>

<script lang="ts">
  /**
   * Application shell (N43).
   *
   * Owns the vault bootstrap and is the single place that connects the feature
   * components to each other:
   *
   * * `openVault(null)` supplies the index database; `NotesStore` loads the tree
   *   and the first note page from it.
   * * The left pane is the explorer tree, the middle pane the virtualized note
   *   list, both over that one store. Choosing a row opens it in the editor.
   * * The editor itself (ProseMirror, markdown-it, the source view, the outline
   *   panels and the graph) is reached through `import()` only, so the
   *   first-paint bundle stays small.
   * * Autosave (N14) is wired with a 500 ms debounce and a visible state line;
   *   conflicts offer exactly the two documented actions.
   *
   * The heavy feature modules deliberately have no static import here: the
   * source/outline/graph chunks are resolved on demand.
   */
  import { onMount, tick } from 'svelte';
  import type { Component } from 'svelte';
  import type { Node as PMNode } from 'prosemirror-model';

  import IconLabel from '../../design/IconLabel.svelte';
  import MenuButton from './MenuButton.svelte';
  import Splitter from './Splitter.svelte';
  import {
    LIST_MAX_WIDTH,
    LIST_MIN_WIDTH,
    LayoutStore,
    SIDEBAR_MAX_WIDTH,
    SIDEBAR_MIN_WIDTH,
  } from '../../stores/layout.svelte';
  import { NotesStore } from '../../stores/notes.svelte';
  import ExplorerTree from '../explorer/ExplorerTree.svelte';
  import NoteList from '../notelist/NoteList.svelte';
  import TrashPanel from '../trash/TrashPanel.svelte';
  import { createTrashApi } from '../trash/trashApi';
  import { installCommandPalette, type PaletteController } from '../palette';
  import TransferDialog from '../export/TransferDialog.svelte';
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
    saveStatusLabel,
    type Autosave,
    type AutosaveBackend,
    type SaveState,
  } from '../editor/autosave';
  import { getCurrentWindow, type CloseRequestedEvent } from '@tauri-apps/api/window';
  import { listen, type UnlistenFn } from '@tauri-apps/api/event';
  import { commands } from '../../ipc/bindings';
  import type { NodeDto, NoteDto, SearchHitDto } from '../../ipc/bindings';
  // N83: sync status widget, connection dialog and the write-path seam.
  import SyncStatus from '../sync/SyncStatus.svelte';
  import { AccountSync } from '../sync/accountSync';
  import SyncConnectDialog from '../sync/SyncConnectDialog.svelte';
  import { syncApi } from '../sync/syncApi';
  // N35 rework: install the whiteboard's IPC backend once at app init. The
  // component itself is a lazy chunk; only the light seam module is imported
  // statically (it pulls in no editor/graph code).
  import { createWhiteboardApi, setWhiteboardApi } from '../whiteboard/whiteboardApi';
  // N84: the note-type badge / switch menu and its IPC seam. The menu is a
  // small token-only component; the seam module only imports the generated
  // bindings, so neither pulls the editor or graph chunks into first paint.
  import NoteTypeMenu from '../notetypes/NoteTypeMenu.svelte';
  import { createNoteTypeApi } from '../notetypes/api';
  import type { NoteType } from '../notetypes/types';
  import type { SwitchWarning } from '../notetypes/switchPlan';
  // N85: the share entry and the doc-id rule it needs. The panel itself keeps
  // all server I/O; the shell only decides whether the entry is usable.
  import ShareButton from '../share/ShareButton.svelte';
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
  import {
    classifyDoc,
    measureDoc,
    type DocSize,
    type LargeDocLevel,
  } from '../editor/large-doc';
  // N71: settings page (account, devices, storage, editing, about) and the
  // persisted editor timings it controls.
  import SettingsPage from '../settings/SettingsPage.svelte';
  import { SettingsStore } from '../../stores/settings.svelte';

  type ViewMode = 'note' | 'trash' | 'graph' | 'whiteboard' | 'settings';
  type EditorHostModule = typeof import('../editor/host');
  // Type-only derivations keep the shell free of static source/outline imports
  // (the lazy-entry tests treat even a type import as a coupling).
  type OutlineItem = ReturnType<EditorHostModule['outlineOf']>[number];
  type WordCount = ReturnType<EditorHostModule['countDocument']>;

  const layout = new LayoutStore();
  const notes = new NotesStore();
  const settings = new SettingsStore();
  const trashApi = createTrashApi(commands);
  // N84: note sub-type IPC (read the stored type, switch with migration).
  const noteTypeApi = createNoteTypeApi();
  const shellId = $props.id();
  const navigationId = `${shellId}-navigation`;
  const detailId = `${shellId}-detail`;

  /**
   * Right-hand detail drawer (N75): collapse state and the selected tab.
   *
   * The persisted shape follows the layout store's pattern (one namespaced
   * localStorage key, guarded read/write, defaults on corruption) without
   * adding fields to `LayoutState`: the drawer is editor chrome, not a column
   * of the three-pane grid. A narrow window starts collapsed unless the user
   * has already made an explicit choice (`detailExplicit`).
   */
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

  /* ---------------------------------------------------------------------- */
  /* Vault + store                                                          */
  /* ---------------------------------------------------------------------- */

  let initState = $state<'idle' | 'loading' | 'ready' | 'error'>('idle');
  let initError = $state('');
  let vaultPath = $state('');
  let notesDir = $state('');
  let vaultPathInput = $state('');
  let initGeneration = 0;

  /* ---------------------------------------------------------------------- */
  /* View state                                                             */
  /* ---------------------------------------------------------------------- */

  let viewMode = $state<ViewMode>('note');
  let notice = $state<string | null>(null);
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Whether the current note already warned that source mode has no draft yet
   * (N59). One notice per open note is enough; repeating it on every save
   * attempt would be noise.
   */
  let sourceDraftMissingWarned = false;

  /* ---------------------------------------------------------------------- */
  /* Editor document + autosave                                             */
  /* ---------------------------------------------------------------------- */

  let editorHost = $state<EditorHostModule | null>(null);
  let EditorComponent = $state<Component<any> | null>(null);
  let SourceModeComponent = $state<Component<any> | null>(null);
  let OutlinePanelComponent = $state<Component<any> | null>(null);
  let WordCountComponent = $state<Component<any> | null>(null);
  let GraphViewComponent = $state<Component<any> | null>(null);
  // N35 rework: the whiteboard canvas is a lazy chunk, loaded on first open.
  let WhiteboardComponent = $state<Component<any> | null>(null);
  // N23: full-text search panel, loaded on first open (never first paint).
  let SearchPanelComponent = $state<Component<any> | null>(null);
  let searchOpen = $state(false);
  // N23 rework: the element that had focus before the panel opened, restored on
  // close so Esc hands focus back to the editor/trigger instead of the body.
  let searchReturnFocus: HTMLElement | null = null;
  // N75 detail drawer panels and the mind-map view. Every one of them enters
  // through `import()`; none is part of the first-paint chunk.
  let BacklinksPanelComponent = $state<Component<any> | null>(null);
  let TagsPanelComponent = $state<Component<any> | null>(null);
  let MindMapComponent = $state<Component<any> | null>(null);
  let editorRef = $state<any>(null);
  let sourceModeRef = $state<any>(null);

  let detailCollapsed = $state(readDetailPreference()?.collapsed ?? true);
  let detailTab = $state<DetailTab>('outline');
  /**
   * Note ids returned by the tag panel's cross-filter. The middle list is a
   * shared virtualized store, so the shell surfaces the match count (in the
   * list heading and on the tab) rather than reordering another layer's rows.
   */
  let tagFilterIds = $state<number[] | null>(null);
  /** Whether the editor area currently shows the mind map instead of prose. */
  let mindmapOpen = $state(false);
  /** Markdown snapshot handed to the map when it opened (never re-synced). */
  let mindmapMarkdown = $state('');
  /**
   * Whether the open map is a read-only outline view.
   *
   * `fromNote` only captures headings/lists, so writing that tree back would
   * erase every paragraph, list, quote, code block and table in the body. When
   * the note has any block beyond its headings the map opens read-only with a
   * notice; only pure-outline notes keep the editable write-back path.
   */
  let mindmapReadonly = $state(false);

  let currentDoc = $state.raw<PMNode | null>(null);
  let showedNoteId = $state<number | null>(null);
  let noteDir = $state<string | null>(null);
  let noteDirReady = $state(false);
  /**
   * The open note's sub-type (N84), and whether a switch is in flight.
   *
   * Kept in the shell, not derived from `activeNote`: `NodeDto` does not carry
   * `note_type`. The type is read when a note opens and updated from the switch
   * response, which is the committed value.
   */
  let noteType = $state<NoteType>('text');
  let noteTypeBusy = $state(false);
  let editorSessionKey = $state(0);
  let editorKey = $state(0);
  let sourceView = $state(false);
  /**
   * Size of the open note's Markdown body and its guard level (N59).
   *
   * Measured once per open and passed down to the editor (banner) and the
   * source view (large-note banner + direct-source entry for >5 MiB).
   */
  let docSize = $state<DocSize>({ bytes: 0, lines: 0 });
  let largeDocLevel = $state<LargeDocLevel>('none');
  let largeDocMarkdown = $state('');
  /**
   * True while `currentDoc` is the empty placeholder built for a >5 MB note.
   *
   * The real body lives in the source session (and on disk) until the user
   * explicitly switches to rich text. Serializing this placeholder would
   * overwrite the note with an empty body (N59).
   */
  let hugePlaceholderDoc = false;
  /**
   * The exact Markdown the open document was parsed from, plus the document
   * object itself (N73). Both stay valid only while `currentDoc` is still that
   * object; {@link sourceOriginalMarkdown} then hands the stored bytes to the
   * source view, so the first entry shows the original spelling and an
   * untouched exit writes nothing.
   */
  let openedDoc = $state.raw<PMNode | null>(null);
  let openedMarkdown = $state('');
  let lazyError = $state<string | null>(null);
  let documentGeneration = 0;

  let autosave: Autosave | null = null;
  let saveState = $state<SaveState>(initialSaveState());

  /**
   * Open close/switch dialog (N77): present only while a paused close is waiting
   * for the user's choice. `reason` drives the message; `resolve` settles the
   * awaited choice so the close handler can continue or abort.
   */
  let closeDialog = $state<{
    reason: 'conflict' | 'error';
    resolve: (choice: CloseChoice) => void;
  } | null>(null);
  let closeDialogEl = $state<HTMLDivElement | null>(null);
  const closeDialogTitleId = `${shellId}-close-title`;

  /**
   * Classification of the last save failure (N64). Set by the shell's write
   * adapter, which sees the backend `detail` the stock adapter drops.
   */
  let lastSaveFailureKind = $state<SaveFailureKind | null>(null);
  /**
   * The discard-and-leave confirmation (N64). Only reachable while the failure
   * is permanent; the second step exists so a stray click cannot throw edits
   * away.
   */
  let abandonDialog = $state(false);
  let abandonDialogEl = $state<HTMLDivElement | null>(null);
  const abandonDialogTitleId = `${shellId}-abandon-title`;

  /** Whether the current error cannot be fixed by retrying. */
  const permanentSaveFailure = $derived(
    saveState.status === 'error' &&
      (lastSaveFailureKind ?? saveFailureKind(saveState.error)) === 'permanent',
  );

  // Move focus into the guard dialog when it opens, so Escape resolves it and
  // the choice is keyboard reachable straight away.
  $effect(() => {
    if (closeDialog) closeDialogEl?.focus();
  });

  // Same focus rule for the N64 discard confirmation.
  $effect(() => {
    if (abandonDialog) abandonDialogEl?.focus();
  });

  const outlineItems = $derived.by<OutlineItem[]>(() => {
    if (!editorHost || !currentDoc) return [];
    return editorHost.outlineOf(currentDoc);
  });
  const wordCount = $derived.by<WordCount>(() => {
    if (!editorHost || !currentDoc) return EMPTY_COUNT;
    return editorHost.countDocument(currentDoc);
  });

  const activeNote = $derived(notes.activeNote);
  const dbPath = $derived(notes.dbPath);

  /**
   * Stored Markdown for the source view's *first* entry (N73).
   *
   * Only valid while the editor still holds the document the note opened with;
   * any rich edit or source edit replaces that object, after which the source
   * bridge's own registered text is the exact spelling to show. Passing the
   * text here removes the old "second entry only" caveat: the first entry
   * already sees the original bytes, so an untouched exit is a no-op.
   */
  const sourceOriginalMarkdown = $derived(
    currentDoc !== null && openedDoc !== null && currentDoc === openedDoc
      ? openedMarkdown
      : undefined,
  );

  /**
   * The Markdown the whiteboard derives its sections from.
   *
   * Prefer the live editor document so the board reflects the current note; a
   * >5 MB note has an empty placeholder document, so fall back to its raw
   * source, and finally to the opened note's blocks. `enterWhiteboard` flushes
   * autosave first so the persisted body agrees with what the board shows.
   */
  const whiteboardMarkdown = $derived.by<string>(() => {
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
  });

  /* ---------------------------------------------------------------------- */
  /* Helpers                                                                */
  /* ---------------------------------------------------------------------- */

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function setNotice(message: string | null): void {
    if (noticeTimer !== undefined) {
      clearTimeout(noticeTimer);
      noticeTimer = undefined;
    }
    notice = message;
    if (message !== null) {
      noticeTimer = setTimeout(() => {
        notice = null;
        noticeTimer = undefined;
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
      notesDir = info.notes_dir;
      vaultPathInput = info.vault_path;
      await notes.setDbPath(info.db_path);
      if (generation !== initGeneration) return;
      initState = 'ready';
      await accountSync.signedIn();
      // Return to the note that was open when the app was last closed.
      await restoreLastNote();
    } catch (error) {
      if (generation !== initGeneration) return;
      initState = 'error';
      initError = errorMessage(error);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Lazy feature chunks                                                    */
  /* ---------------------------------------------------------------------- */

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
    }
  }

  /** Load the source view and the side panels (all behind `import()`). */
  async function ensureEditorPanels(): Promise<void> {
    if (!SourceModeComponent) {
      try {
        const sourceLazy = await import('../editor/source/lazy');
        SourceModeComponent = (await sourceLazy.loadSourceMode()).default;
      } catch (error) {
        lazyError = `源码模式加载失败：${errorMessage(error)}`;
      }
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
    }
  }

  async function ensureGraphView(): Promise<void> {
    if (GraphViewComponent) return;
    try {
      const module = await import('../graph/GraphView.svelte');
      GraphViewComponent = module.default;
    } catch (error) {
      lazyError = `关系图加载失败：${errorMessage(error)}`;
    }
  }

  /** N35 rework: the whiteboard canvas is its own lazy chunk. */
  async function ensureWhiteboard(): Promise<void> {
    if (WhiteboardComponent) return;
    try {
      const module = await import('../whiteboard/Whiteboard.svelte');
      WhiteboardComponent = module.default;
    } catch (error) {
      lazyError = `白板加载失败：${errorMessage(error)}`;
    }
  }

  /** N23: the search panel is its own lazy chunk. */
  async function ensureSearchPanel(): Promise<void> {
    if (SearchPanelComponent) return;
    try {
      const module = await import('../search/SearchPanel.svelte');
      SearchPanelComponent = module.default;
    } catch (error) {
      lazyError = `搜索面板加载失败：${errorMessage(error)}`;
    }
  }

  /* N75: the detail drawer's panels and the mind map are separate chunks. */

  async function ensureBacklinksPanel(): Promise<void> {
    if (BacklinksPanelComponent) return;
    try {
      const module = await import('../links/BacklinksPanel.svelte');
      BacklinksPanelComponent = module.default;
    } catch (error) {
      lazyError = `反向链接面板加载失败：${errorMessage(error)}`;
    }
  }

  async function ensureTagsPanel(): Promise<void> {
    if (TagsPanelComponent) return;
    try {
      const module = await import('../tags/TagsPanel.svelte');
      TagsPanelComponent = module.default;
    } catch (error) {
      lazyError = `标签面板加载失败：${errorMessage(error)}`;
    }
  }

  async function ensureMindMap(): Promise<void> {
    if (MindMapComponent) return;
    try {
      const module = await import('../mindmap/MindMap.svelte');
      MindMapComponent = module.default;
    } catch (error) {
      lazyError = `思维导图加载失败：${errorMessage(error)}`;
    }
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
  }

  function toggleDetail(): void {
    setDetailCollapsed(!detailCollapsed);
  }

  function selectDetailTab(tab: DetailTab): void {
    detailTab = tab;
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

  function handleTagFilter(ids: number[]): void {
    // The cross-filter returns every note in the vault for an empty selection,
    // so "cleared" is not simply `ids.length === 0`. Treat a result that covers
    // the whole note set (or an empty list) as "no filter": the badge
    // disappears and the list is no longer narrowed.
    const noteIds = notes.tree
      .filter((entry) => entry.node.node_type === 'note')
      .map((entry) => entry.node.id);
    const idSet = new Set(ids);
    const coversEverything =
      ids.length === noteIds.length && noteIds.every((id) => idSet.has(id));
    const next = ids.length === 0 || coversEverything ? null : ids;
    tagFilterIds = next;
    notes.setFilterNoteIds(next);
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
    ensureDetailPanel();
  }

  function exitMindMap(): void {
    mindmapOpen = false;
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
    if (!same) autosave?.change();
  }

  function closeMindMap(): void {
    mindmapOpen = false;
    mindmapReadonly = false;
    mindmapMarkdown = '';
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
    if (
      controller &&
      dirty !== false &&
      typeof draft === 'string' &&
      draft !== controller.lastSavedContent
    ) {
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
    });
  }

  /** Settle the open dialog (button press / Escape). */
  function settleCloseChoice(choice: CloseChoice): void {
    const pending = closeDialog;
    closeDialog = null;
    pending?.resolve(choice);
  }

  /** Adapt the live controller to the choice handler, keyed on the paused kind. */
  function closeChoiceHandlers(
    controller: Autosave,
    reason: 'conflict' | 'error',
  ): CloseChoiceHandlers {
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
   * Tauri window-close interception (N77).
   *
   * `beforeunload` cannot await an async in-app dialog, so the real guard lives
   * here: register on the window's `close-requested` event, ask the three-way
   * question, and let the framework destroy the window only when the choice
   * allowed it. `preventDefault()` is called *after* the dialog settles — the
   * Tauri handler destroys only when it was not called — which is exactly the
   * "block, ask, then close" flow the in-app dialog needs.
   */
  async function handleWindowCloseRequested(event: CloseRequestedEvent): Promise<void> {
    const controller = autosave;
    const result = await flushBeforeClose();
    if (result.saved) return; // clean: Tauri destroys the window
    if (!('paused' in result) || !controller) return; // disposed: nothing to do
    const reason = result.paused;
    const choice = await askCloseChoice(reason);
    const proceed = await resolveCloseChoice(choice, closeChoiceHandlers(controller, reason));
    if (!proceed) {
      event.preventDefault(); // stay open; the user can resolve and retry
      if (choice === 'keep-local') {
        setNotice('未能保存，窗口保持打开。请先处理保存冲突或重试。');
      }
    }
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
    if (!same) autosave?.change();
  }

  function handleSourceDocChange(doc: PMNode): void {
    currentDoc = doc;
    // From here on `currentDoc` is the real parsed body, not the placeholder.
    hugePlaceholderDoc = false;
    editorKey += 1;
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
    // A new document also ends the mind-map session (its snapshot is stale).
    closeMindMap();
    sourceDraftMissingWarned = false;
    lazyError = null;
    // A fresh document also means a fresh source session; the keyed block
    // remounts SourceMode in rich mode instead of leaving a stale session.
    editorSessionKey += 1;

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
      viewMode = 'whiteboard';
      void ensureWhiteboard();
    }
    void ensureEditorPanels();
    // N86: a note open is when the room is (re)resolved — this also picks up a
    // sign-out/sign-in that happened while the previous note was open.
    void refreshCollabIdentity();
  }

  function retryOpenNote(): void {
    const note = activeNote;
    if (note) void loadNoteDocument(note);
  }

  /**
   * Drop a tag filter that cannot contain `noteId`.
   *
   * Graph, backlink, search and palette jumps can land on a note outside the
   * active allow-list; keeping the filter would leave the editor showing a note
   * the list can never highlight, which reads as "nothing selected".
   */
  function clearFilterExcludingNote(noteId: number): void {
    if (notes.filterNoteIds && !notes.filterNoteIds.has(noteId)) {
      tagFilterIds = null;
      notes.setFilterNoteIds(null);
      setNotice('当前笔记不在标签筛选结果中，已清除筛选。');
    }
  }

  async function openNoteById(noteId: number): Promise<void> {
    if (showedNoteId === noteId && currentDoc) {
      mobilePane = null;
      // Re-selecting the note already on screen still reconciles the filter:
      // it may have been applied after that note was opened.
      clearFilterExcludingNote(noteId);
      exitMindMap();
      viewMode = 'note';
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

    const note = await notes.openNote(noteId);
    if (!note) {
      setNotice(notes.error ?? '无法打开这条笔记');
      return;
    }
    clearFilterExcludingNote(noteId);
    // Persist only after the note actually loaded, so a stale id never wins
    // over a valid previous selection on the next launch.
    layout.selectNote(noteId);
    mobilePane = null;
    await loadNoteDocument(note);
  }

  /** Re-open the note persisted by the previous session, if it still exists. */
  async function restoreLastNote(): Promise<void> {
    const last = layout.selectedNoteId;
    // The user may have picked a note while the vault was still bootstrapping.
    if (last === null || showedNoteId !== null) return;
    const note = await notes.openNote(last);
    if (!note) {
      // The note was deleted (or the vault changed) since last time.
      layout.selectNote(null);
      notes.selectNote(null);
      return;
    }
    notes.selectNode(last);
    notes.selectNote(last);
    viewMode = 'note';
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
    // Remember what had focus so Esc can return it (N23 rework).
    searchReturnFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await ensureSearchPanel();
    if (SearchPanelComponent) searchOpen = true;
  }

  /**
   * Close the search panel and hand focus back to where it came from (N23
   * rework). Focus is only restored to a still-connected element, so a trigger
   * that was removed meanwhile does not throw; missing focus is a silent no-op.
   */
  function closeSearch(): void {
    searchOpen = false;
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

  async function newNote(): Promise<void> {
    if (!notes.dbPath) {
      setNotice('尚未打开笔记库，无法新建笔记。');
      return;
    }
    const note = await notes.createNote(null, '未命名笔记');
    if (!note) {
      setNotice(notes.error ?? '新建笔记失败');
      return;
    }
    await openNoteById(note.node.id);
  }

  /* ---------------------------------------------------------------------- */
  /* Panel navigation                                                       */
  /* ---------------------------------------------------------------------- */

  async function enterPanel(mode: 'trash' | 'graph'): Promise<void> {
    if (!notes.dbPath) {
      setNotice('尚未打开笔记库。');
      return;
    }
    if (!(await exitSourceModeIfNeeded())) return;
    if (autosave) {
      await autosave.flush();
      if (saveState.status === 'conflict' || saveState.status === 'error') {
        setNotice('当前笔记尚未保存，请先处理保存提示。');
        return;
      }
    }
    viewMode = mode;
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
  async function enterSettings(): Promise<void> {
    if (!(await exitSourceModeIfNeeded())) return;
    if (autosave) {
      await autosave.flush();
      if (saveState.status === 'conflict' || saveState.status === 'error') {
        setNotice('当前笔记尚未保存，请先处理保存提示。');
        return;
      }
    }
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
    if (!notes.dbPath || !activeNote) {
      setNotice('尚未打开笔记库或笔记。');
      return;
    }
    if (!(await exitSourceModeIfNeeded())) return;
    if (autosave) {
      await autosave.flush();
      if (saveState.status === 'conflict' || saveState.status === 'error') {
        setNotice('当前笔记尚未保存，请先处理保存提示。');
        return;
      }
    }
    viewMode = 'whiteboard';
    closeMindMap();
    void ensureWhiteboard();
  }

  function backToNote(): void {
    viewMode = 'note';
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
  async function handleNoteTypeChange(
    to: NoteType,
    warning: SwitchWarning | null,
  ): Promise<void> {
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
    try {
      const result = await noteTypeApi.setNoteType(path, noteId, to);
      noteType = result.to;
      // Adopt the committed body so the open note and its autosave baseline
      // describe the migrated content, then rebuild the editing surface.
      notes.activeNote = result.note;
      await loadNoteDocument(result.note, { type: result.to });
      if (result.to === 'whiteboard') {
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
        void enterSettings();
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
        toggleNoteList: () => layout.toggleList(),
        toggleEditor: () => layout.toggleEditor(),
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
  let transferDialog = $state<{ kind: TransferKind; defaultPath: string } | null>(null);

  /* ---------------------------------------------------------------------- */
  /* Sync (N83)                                                             */
  /* ---------------------------------------------------------------------- */

  /** Whether the "connect sync server" dialog is open. */
  let syncDialogOpen = $state(false);
  /** Listener for remote document updates; removed on unmount. */
  let unlistenSyncDoc: UnlistenFn | null = null;
  /**
   * Latest sync phase + server address, used only to decide whether the share
   * entry may open (N85). `null` until the first `sync_status` answer.
   */
  let shareSyncStatus = $state<Pick<SyncStatusDto, 'phase' | 'server_url'> | null>(null);
  /** Listener for `sync:status`; keeps the share entry honest after connects. */
  let unlistenSyncStatus: UnlistenFn | null = null;
  const shareAvailability = $derived(shareEntryAvailability(shareSyncStatus));
  /**
   * Host-resolved collaboration identity (N86).
   *
   * The access token never renders and is never persisted by the shell: it is
   * fetched from the Rust bridge (which owns the vault's token store and renews
   * it before it lapses) and handed straight to the editor. It is cleared when
   * the account signs out or the sync server disconnects.
   */
  let collabIdentity = $state<{
    server_url: string;
    token: string;
    role: 'read' | 'write';
    display_name: string;
  } | null>(null);
  let collabIdentityTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * The collaboration room for the open note, or `null` when there is no host
   * identity or no connected server. Handed straight to the editor.
   */
  const collabConfig = $derived<CollabRoomConfig | null>(
    collabRoomFor(collabIdentity, shareSyncStatus, activeNote?.node.id ?? null),
  );

  /**
   * Ask the host for the current identity.
   *
   * Called on start, whenever the sync connection changes, and when a note
   * opens, so the editor only ever holds a token that was fresh a moment ago.
   * An out-of-order answer (an older request finishing last) is dropped.
   */
  let accountSyncError = $state<string | null>(null);
  let accountRevision = $state(0);
  let accountName = $state<string | null>(null);
  const accountSync = new AccountSync((identity, error) => {
    collabIdentity = identity;
    accountName = identity?.display_name ?? null;
    accountSyncError = error;
    if (error === '登录已失效，请重新登录') accountRevision += 1;
  }, syncApi, async () => {
    const result = await commands.collabIdentity();
    if (result.status === 'error') throw new Error(result.error.message);
    return result.data;
  });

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
  $effect(() => {
    const docId = showedNoteId === null ? null : docIdForNote(showedNoteId);
    const previous = watchedDocId;
    if (previous === docId) return;
    watchedDocId = docId;
    if (previous !== null) releaseDocumentInSyncHost(previous);
    if (docId !== null) watchDocumentInSyncHost(docId);
  });

  /** Payload of the `sync:doc-update` event emitted by the supervisor. */
  interface SyncDocUpdatePayload {
    doc_id: string;
    note_id: number | null;
  }

  function openSyncDialog(): void {
    syncDialogOpen = true;
  }

  function closeSyncDialog(): void {
    syncDialogOpen = false;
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
  }

  function closeTransferDialog(): void {
    transferDialog = null;
  }

  /** After an import, reload both panes and invalidate derived caches. */
  async function handleImported(): Promise<void> {
    await Promise.all([notes.refreshTree(), notes.reloadNotes()]);
    notes.revision += 1;
    setNotice('导入完成，已刷新目录树与笔记列表。');
  }

  /* ---------------------------------------------------------------------- */
  /* Layout                                                                 */
  /* ---------------------------------------------------------------------- */

  let dragging = $state(false);
  const narrow = $derived(layout.viewportWidth < 900);
  let mobilePane = $state<'directory' | 'list' | null>(null);
  const sidebarWidth = $derived(Math.min(layout.visibleSidebarWidth, layout.viewportWidth * 0.19));
  const listWidth = $derived(layout.listCollapsed ? 0 : Math.min(layout.listWidth, layout.viewportWidth * 0.23));

  function toggleMobilePane(pane: 'directory' | 'list'): void {
    mobilePane = mobilePane === pane ? null : pane;
  }
  const heading = $derived(
    viewMode === 'trash'
      ? '回收站'
      : viewMode === 'graph'
        ? '关系图'
        : viewMode === 'whiteboard'
          ? '白板'
          : viewMode === 'settings'
            ? '设置'
            : '编辑器',
  );

  function handleViewportResize(): void {
    layout.setViewportWidth(window.innerWidth);
  }

  // Keep both pane-collapse actions keyboard accessible without duplicate
  // toolbar controls; the sidebar has its own single entry (the MenuButton).
  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && mobilePane) {
      mobilePane = null;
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
      if (narrow) toggleMobilePane('list');
      else layout.toggleList();
    } else if (event.code === 'KeyE') {
      event.preventDefault();
      layout.toggleEditor();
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

  /* Reset the editing surface when the open note disappears (delete). */
  $effect(() => {
    if (activeNote === null && showedNoteId !== null) {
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
    }
  });

  /* Every store mutation invalidates the cached backlink graph. */
  let seenRevision = 0;
  $effect(() => {
    const revision = notes.revision;
    if (revision === seenRevision) return;
    seenRevision = revision;
    void invalidateGraphCache();
  });

  /*
   * N71: apply settings changes to the controller that is already running.
   * A note opened before the settings page uses the same values as a new one,
   * so moving the slider changes the next save interval immediately.
   */
  $effect(() => {
    const timing = {
      debounceMs: settings.autosaveDelayMs,
      snapshotMs: settings.snapshotIntervalMs,
    };
    autosave?.setTiming(timing);
  });

  onMount(() => {
    // N35 rework: install the whiteboard's Tauri-backed API before any view can
    // open it, so the canvas persists layout instead of opening read-only.
    setWhiteboardApi(createWhiteboardApi());
    layout.setViewportWidth(window.innerWidth);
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
  });

  /* The rich editing surface, shared by the direct view and SourceMode. */
</script>

{#snippet richEditor()}
  {#if EditorComponent && currentDoc && noteDirReady}
    {#key editorKey}
      <EditorComponent
        initialDoc={currentDoc}
        ariaLabel={`${activeNote?.node.title || '笔记'} 正文`}
        dbPath={dbPath ?? undefined}
        noteId={activeNote?.node.id}
        noteDir={noteDir ?? undefined}
        bodyBytes={docSize.bytes}
        bodyLines={docSize.lines}
        onswitchsource={() => void toggleSourceView()}
        openUrl={handleOpenUrl}
        onopenlink={(noteId: number) => void openNoteById(noteId)}
        onchange={handleEditorChange}
        collab={collabConfig}
        bind:this={editorRef}
      />
    {/key}
  {:else if !noteDirReady}
    <p class="editor-empty">正在准备笔记目录…</p>
  {:else}
    <p class="editor-empty">正在加载编辑器…</p>
  {/if}
{/snippet}

{#snippet noteTypeControl()}
  {#if activeNote}
    <NoteTypeMenu
      type={noteType}
      blocks={activeNote.blocks}
      onchange={(to, warning) => void handleNoteTypeChange(to, warning)}
    />
  {/if}
{/snippet}

{#snippet shareControl()}
  {#if activeNote}
    <ShareButton
      docId={docIdForNote(activeNote.node.id)}
      noteTitle={activeNote.node.title || ''}
      serverUrl={shareAvailability.serverUrl}
      accessToken={collabIdentity?.token ?? ''}
      ensurePublished={publishNoteBeforeShare}
      retrySync={retryShareSync}
      disabled={!shareAvailability.available}
      disabledReason={shareAvailability.reason}
    />
  {/if}
{/snippet}

<svelte:window onresize={handleViewportResize} onkeydown={handleKeydown} />

<div class="app-shell" class:compact={!narrow && layout.sidebarCompact}>
  <header class="shell-toolbar" class:narrow>
    {#if narrow}
      <div class="mobile-nav">
        <button type="button" aria-expanded={mobilePane === 'directory'} onclick={() => toggleMobilePane('directory')}>目录</button>
        <button type="button" aria-expanded={mobilePane === 'list'} onclick={() => toggleMobilePane('list')}>笔记</button>
        <span>Z-Notes</span>
      </div>
    {/if}
    <div class="shell-brand" style:width="{sidebarWidth}px">
      <MenuButton
        expanded={!layout.sidebarCompact}
        controls={navigationId}
        onclick={() => layout.toggleSidebar()}
      />
      {#if !layout.sidebarCompact}
        <span class="brand-name" title={vaultPath || 'Z-Notes'}>Z-Notes</span>
      {/if}
    </div>
    <div
      class="toolbar-panel list-heading"
      class:collapsed={layout.listCollapsed}
      class:fill={layout.editorCollapsed && !layout.listCollapsed}
      style:width="{listWidth}px"
      aria-hidden={layout.listCollapsed}
    >
      <span>笔记</span>
      {#if tagFilterIds !== null}
        <span class="list-filter" role="status" aria-live="polite">
          标签筛选 {tagFilterIds.length}
        </span>
      {/if}
    </div>
    <div
      class="toolbar-panel editor-heading"
      class:collapsed={layout.editorCollapsed}
      aria-hidden={layout.editorCollapsed}
    >
      <span>{heading}</span>
    </div>
  </header>

  {#if notice}
    <div class="shell-notice" role="status" aria-live="polite">
      <span class="shell-notice-text">{notice}</span>
      <button type="button" class="shell-notice-dismiss" aria-label="关闭提示" onclick={() => setNotice(null)}>
        ×
      </button>
    </div>
  {/if}

  {#if transferDialog}
    <TransferDialog
      kind={transferDialog.kind}
      dbPath={notes.dbPath ?? ''}
      defaultPath={transferDialog.defaultPath}
      onimported={handleImported}
      onclose={closeTransferDialog}
    />
  {/if}

  {#if closeDialog}
    <!-- N77: in-app close guard while autosave is paused (conflict / error).
         Reuses the N62 in-app dialog look (no window.confirm). The choice must
         be one of the three actions; Escape resolves as "cancel". -->
    <div class="close-dialog-layer" role="presentation">
      <div class="close-dialog-scrim" aria-hidden="true"></div>
      <div
        class="close-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={closeDialogTitleId}
        tabindex="-1"
        bind:this={closeDialogEl}
        onkeydown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            settleCloseChoice('cancel');
          }
        }}
      >
        <h2 class="close-dialog-title" id={closeDialogTitleId}>
          {closeDialog.reason === 'conflict' ? '笔记内容冲突' : '笔记保存失败'}
        </h2>
        <p class="close-dialog-prompt">
          {closeDialog.reason === 'error' && permanentSaveFailure
            ? PERMANENT_CLOSE_PROMPT
            : CLOSE_PAUSED_PROMPT}
        </p>
        <div class="close-dialog-actions">
          {#each CLOSE_PAUSED_ACTIONS as action (action.choice)}
            <button
              type="button"
              class="close-dialog-button"
              data-choice={action.choice}
              onclick={() => settleCloseChoice(action.choice)}
            >
              {closeActionLabel(action.choice)}
            </button>
          {/each}
        </div>
      </div>
    </div>
  {/if}

  {#if abandonDialog}
    <!-- N64: second confirmation for the discard exit. A permanent save
         failure (disk full / read-only vault) cannot be fixed by retrying, so
         the user must be able to leave; this step spells out what is lost
         before the edits are dropped. Escape cancels. -->
    <div class="close-dialog-layer" role="presentation">
      <div class="close-dialog-scrim" aria-hidden="true"></div>
      <div
        class="close-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={abandonDialogTitleId}
        tabindex="-1"
        bind:this={abandonDialogEl}
        onkeydown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            abandonDialog = false;
          }
        }}
      >
        <h2 class="close-dialog-title" id={abandonDialogTitleId}>放弃未保存的更改</h2>
        <p class="close-dialog-prompt">{ABANDON_SAVE_CONFIRM_PROMPT}</p>
        <div class="close-dialog-actions">
          <button
            type="button"
            class="close-dialog-button"
            data-choice="abandon"
            onclick={handleAbandonSave}
          >{ABANDON_SAVE_ACTIONS.abandon}</button>
          <button
            type="button"
            class="close-dialog-button"
            data-choice="cancel"
            onclick={() => (abandonDialog = false)}
          >{ABANDON_SAVE_ACTIONS.cancel}</button>
        </div>
      </div>
    </div>
  {/if}

  {#if searchOpen && SearchPanelComponent && dbPath}
    <SearchPanelComponent
      dbPath={dbPath}
      tree={notes.tree}
      onopen={(hit: SearchHitDto) => void handleSearchOpen(hit)}
      onclose={closeSearch}
    />
  {/if}

  {#if syncDialogOpen}
    <SyncConnectDialog onclose={closeSyncDialog} />
  {/if}

  <div class="panes" class:narrow class:dragging class:editor-collapsed={layout.editorCollapsed}>
    {#if narrow && mobilePane}
      <button type="button" class="pane-scrim" aria-label="关闭导航" onclick={() => (mobilePane = null)}></button>
    {/if}
    <aside
      id={navigationId}
      class:mobile-open={mobilePane === 'directory'}
      inert={narrow && mobilePane !== 'directory'}
      class="pane sidebar"
      class:compact={!narrow && layout.sidebarCompact}
      style:width="{sidebarWidth}px"
      aria-label="侧边栏"
    >
      <div class="pane-inner sidebar-inner">
        {#if narrow || !layout.sidebarCompact}
          <div class="sidebar-explorer">
            {#if dbPath}
              <ExplorerTree store={notes} onselectnote={(noteId) => void openNoteById(noteId)} />
            {:else}
              <p class="sidebar-hint">
                {initState === 'loading' ? '正在打开笔记库…' : '尚未打开笔记库'}
              </p>
            {/if}
          </div>
        {/if}
        <nav class="navigation sidebar-tools" aria-label="工作区">
          <IconLabel
            icon="file"
            label="笔记"
            compact={!narrow && layout.sidebarCompact}
            active={viewMode === 'note'}
            onclick={backToNote}
          />
          <IconLabel
            icon="trash"
            label="回收站"
            compact={!narrow && layout.sidebarCompact}
            active={viewMode === 'trash'}
            onclick={() => void enterPanel('trash')}
          />
          <IconLabel
            icon="graph"
            label="关系图"
            compact={!narrow && layout.sidebarCompact}
            active={viewMode === 'graph'}
            onclick={() => void enterPanel('graph')}
          />
          <IconLabel
            icon="search"
            label="搜索"
            compact={!narrow && layout.sidebarCompact}
            active={searchOpen}
            onclick={() => void openSearch()}
          />
          <IconLabel
            icon="settings"
            label="设置"
            compact={!narrow && layout.sidebarCompact}
            active={viewMode === 'settings'}
            onclick={() => void enterSettings()}
          />
        </nav>
        {#if narrow || !layout.sidebarCompact}
          <div class="sidebar-sync">
            <SyncStatus {accountName} onopen={() => void enterSettings()} />
            {#if accountSyncError}
              <span role="alert">{accountSyncError}</span>
            {/if}
            <details>
              <summary>高级连接</summary>
              <button type="button" class="sidebar-sync-connect" onclick={openSyncDialog}>
                访问令牌连接…
              </button>
            </details>
          </div>
        {/if}
      </div>
    </aside>

    {#if !narrow && !layout.sidebarCompact}
      <Splitter
        value={layout.sidebarWidth}
        min={SIDEBAR_MIN_WIDTH}
        max={SIDEBAR_MAX_WIDTH}
        label="调整侧边栏宽度"
        onresize={handleSidebarResize}
        ondragchange={handleDragChange}
      />
    {/if}

    <section
      class="pane list"
      class:mobile-open={mobilePane === 'list'}
      class:collapsed={!narrow && layout.listCollapsed}
      class:fill={layout.editorCollapsed && !layout.listCollapsed}
      style:width="{listWidth}px"
      aria-label="笔记列表"
      aria-keyshortcuts="Control+Alt+L"
      aria-hidden={narrow ? mobilePane !== 'list' : layout.listCollapsed}
      inert={narrow ? mobilePane !== 'list' : layout.listCollapsed}
    >
      <div class="pane-inner">
        {#if dbPath}
          <NoteList store={notes} onselect={(noteId) => void openNoteById(noteId)} />
        {:else}
          <p class="list-hint">{initState === 'loading' ? '正在加载…' : '暂无笔记'}</p>
        {/if}
      </div>
    </section>

    {#if !narrow && !layout.listCollapsed}
      <Splitter
        value={layout.listWidth}
        min={LIST_MIN_WIDTH}
        max={LIST_MAX_WIDTH}
        label="调整笔记列表宽度"
        onresize={handleListResize}
        ondragchange={handleDragChange}
      />
    {/if}

    <main
      class="pane editor"
      class:collapsed={layout.editorCollapsed}
      aria-label="编辑器"
      aria-keyshortcuts="Control+Alt+E"
      aria-hidden={layout.editorCollapsed}
      inert={layout.editorCollapsed}
    >
      <div class="pane-inner">
        {#if initState === 'error'}
          <div class="vault-error" role="alert">
            <h2>无法打开笔记库</h2>
            <p>{initError}</p>
            <label class="vault-path-field">
              <span>笔记库路径</span>
              <input bind:value={vaultPathInput} placeholder="例如 D:\\Notes" />
            </label>
            <div class="vault-actions">
              <button type="button" onclick={() => void bootstrapVault(vaultPathInput.trim() || null)}>
                打开此路径
              </button>
              <button type="button" onclick={() => void bootstrapVault(null)}>重试</button>
            </div>
            <p class="vault-hint">也可以在 Tauri 启动参数中指定默认笔记库。</p>
          </div>
        {:else if viewMode === 'settings'}
          <SettingsPage
            {settings}
            vaultPath={vaultPath}
            dbPath={notes.dbPath}
            syncServerUrl={shareAvailability.serverUrl || null}
            onclose={backToNote}
            onaccountchange={handleAccountChange}
            {accountRevision}
          />
        {:else if viewMode === 'trash'}
          {#if dbPath}
            <TrashPanel
              dbPath={dbPath}
              api={trashApi}
              onrestore={(node) => void restoreFromTrash(node)}
            />
          {:else}
            <p class="editor-empty">正在打开笔记库…</p>
          {/if}
        {:else if viewMode === 'graph'}
          {#if dbPath && GraphViewComponent}
            <GraphViewComponent
              dbPath={dbPath}
              noteId={activeNote?.node.id ?? null}
              onopen={(noteId: number) => void openNoteById(noteId)}
            />
          {:else}
            <p class="editor-empty">
              {lazyError ?? '正在加载关系图…'}
            </p>
          {/if}
        {:else if viewMode === 'whiteboard'}
          {#if dbPath && activeNote && WhiteboardComponent}
            <div class="whiteboard-page">
              <div class="whiteboard-header" role="toolbar" aria-label="笔记类型">
                {@render noteTypeControl()}
                <span class="editor-header-spacer"></span>
                {@render shareControl()}
              </div>
              <div class="whiteboard-stage">
                <WhiteboardComponent
                  dbPath={dbPath}
                  noteId={activeNote.node.id}
                  markdown={whiteboardMarkdown}
                  onswitch={backToNote}
                />
              </div>
            </div>
          {:else if !WhiteboardComponent}
            <p class="editor-empty">{lazyError ?? '正在加载白板…'}</p>
          {:else}
            <p class="editor-empty">请先打开一篇笔记。</p>
          {/if}
        {:else if activeNote && currentDoc}
          <div class="editor-split">
            <div class="editor-column">
              <div class="editor-header" role="toolbar" aria-label="编辑器工具栏">
                {@render noteTypeControl()}
                <span class="save-status" data-status={saveState.status} aria-live="polite">
                  {saveStatusLabel(saveState)}
                </span>
                <span class="editor-header-spacer"></span>
                <button
                  type="button"
                  class="editor-action"
                  aria-pressed={sourceView}
                  disabled={mindmapOpen}
                  title={mindmapOpen
                    ? '请先返回编辑再查看源码'
                    : sourceView
                      ? '返回富文本编辑'
                      : '查看 Markdown 源码'}
                  onclick={() => void toggleSourceView()}
                >
                  源码
                </button>
                <button
                  type="button"
                  class="editor-action"
                  aria-pressed={mindmapOpen}
                  disabled={!mindmapOpen && largeDocLevel === 'huge'}
                  title={largeDocLevel === 'huge'
                    ? '笔记超过 5 MB，无法打开思维导图（会破坏占位保护）'
                    : mindmapOpen
                      ? '返回编辑'
                      : '以思维导图查看当前笔记'}
                  onclick={() => void toggleMindMap()}
                >
                  导图
                </button>
                <button
                  type="button"
                  class="editor-action"
                  title="以白板视图摆放本笔记的章节卡片"
                  onclick={() => void enterWhiteboard()}
                >
                  白板
                </button>
                <button
                  type="button"
                  class="editor-action"
                  aria-expanded={!detailCollapsed}
                  aria-controls={detailCollapsed ? undefined : detailId}
                  title={detailCollapsed ? '展开详情栏' : '收起详情栏'}
                  onclick={toggleDetail}
                >
                  详情
                </button>
                {@render shareControl()}
              </div>

              <div class="editor-title-row">
                <h1 class="editor-title" title={activeNote.node.title}>{activeNote.node.title || '未命名'}</h1>
                {#if !sourceView && !mindmapOpen && editorRef?.onlinePeople?.()}
                  {@const people = editorRef.onlinePeople()}
                  <span class="online-chip" role="status" title={people}>{people}</span>
                {/if}
              </div>

              {#if saveState.status === 'conflict'}
                <div class="save-banner conflict" role="alert">
                  <p>{CONFLICT_PROMPT}</p>
                  <div class="save-actions">
                    <button type="button" onclick={() => void autosave?.keepLocal()}>
                      {CONFLICT_ACTIONS.keepLocal}
                    </button>
                    <button type="button" onclick={() => void autosave?.discardLocal()}>
                      {CONFLICT_ACTIONS.discardLocal}
                    </button>
                  </div>
                </div>
              {:else if saveState.status === 'error'}
                <div class="save-banner error" role="alert">
                  <p>保存失败：{saveState.error ?? '未知错误'}</p>
                  {#if permanentSaveFailure}
                    <p class="save-outlet-hint">{PERMANENT_SAVE_PROMPT}</p>
                  {/if}
                  <div class="save-actions">
                    <button type="button" onclick={() => void autosave?.retry()}>重试</button>
                    {#if permanentSaveFailure}
                      <button
                        type="button"
                        class="save-abandon"
                        data-action="abandon-save"
                        onclick={() => (abandonDialog = true)}
                      >{ABANDON_SAVE_ACTIONS.abandon}</button>
                    {/if}
                  </div>
                </div>
              {/if}

              {#if lazyError}
                <p class="editor-warning" role="status">{lazyError}</p>
              {/if}

              <div class="editor-body">
                {#if mindmapOpen}
                  {#if MindMapComponent}
                    <div class="mindmap-host">
                      {#if mindmapReadonly}
                        <div class="mindmap-readonly" role="status">
                          这篇笔记含正文，导图仅用于查看大纲，编辑请在正文中进行
                        </div>
                      {/if}
                      <div class="mindmap-host-body">
                        <MindMapComponent
                          markdown={mindmapMarkdown}
                          readonly={mindmapReadonly}
                          onchange={mindmapReadonly ? undefined : handleMindMapChange}
                        />
                      </div>
                    </div>
                  {:else}
                    <p class="editor-empty" role="status">
                      {lazyError ?? '正在加载思维导图…'}
                    </p>
                  {/if}
                {:else}
                  {#if sourceView && !SourceModeComponent}
                    <!-- A >5 MB note opens in source mode before the lazy chunk
                         resolves. Never show the editable rich fallback here:
                         `currentDoc` is an empty placeholder and typing in it
                         could be mistaken for the note body (N59). -->
                    <p class="editor-empty" role="status">
                      {lazyError ?? '正在加载源码视图…'}
                    </p>
                  {:else if SourceModeComponent && currentDoc}
                    {#key editorSessionKey}
                      <SourceModeComponent
                        bind:this={sourceModeRef}
                        doc={currentDoc}
                        ariaLabel={activeNote.node.title || '笔记'}
                        initialSource={largeDocLevel === 'huge'}
                        initialMarkdown={largeDocLevel === 'huge' ? largeDocMarkdown : undefined}
                        originalMarkdown={largeDocLevel === 'huge'
                          ? undefined
                          : sourceOriginalMarkdown}
                        largeDoc={largeDocLevel === 'huge'
                          ? { noteId: activeNote.node.id, size: docSize }
                          : null}
                        onDocChange={handleSourceDocChange}
                        onDraftChange={handleSourceDraftChange}
                        onModeChange={handleSourceModeChange}
                        onBeforeExit={saveSourceDraftBeforeExit}
                        rich={richEditor}
                      />
                    {/key}
                  {:else}
                    {@render richEditor()}
                  {/if}
                {/if}
              </div>
            </div>

            {#if !detailCollapsed}
              <button type="button" class="detail-scrim pane-scrim" aria-label="关闭详情" onclick={toggleDetail}></button>
              <aside class="editor-aside" id={detailId} aria-label="详情栏">
                <div class="detail-tabs" role="tablist" aria-label="详情面板">
                  {#each DETAIL_TABS as tab (tab.id)}
                    <button
                      type="button"
                      role="tab"
                      class="detail-tab"
                      id={`${detailId}-tab-${tab.id}`}
                      aria-selected={detailTab === tab.id}
                      aria-controls={`${detailId}-panel`}
                      tabindex={detailTab === tab.id ? 0 : -1}
                      onclick={() => selectDetailTab(tab.id)}
                      onkeydown={handleDetailTabKeydown}
                    >
                      <span>{tab.label}</span>
                      {#if tab.id === 'tags' && tagFilterIds !== null}
                        <span class="tab-badge" aria-label={`${tagFilterIds.length} 条匹配`}>
                          {tagFilterIds.length}
                        </span>
                      {/if}
                    </button>
                  {/each}
                  <button type="button" class="detail-tab" aria-label="关闭详情" onclick={toggleDetail}>×</button>
                </div>
                <div
                  class="detail-body"
                  id={`${detailId}-panel`}
                  role="tabpanel"
                  aria-labelledby={`${detailId}-tab-${detailTab}`}
                  tabindex="0"
                >
                  {#if detailTab === 'outline'}
                    {#if OutlinePanelComponent}
                      <OutlinePanelComponent items={outlineItems} onselect={jumpToHeading} />
                    {:else}
                      <p class="aside-empty">正在加载大纲…</p>
                    {/if}
                  {:else if detailTab === 'backlinks'}
                    {#if dbPath && activeNote}
                      {#if BacklinksPanelComponent}
                        <BacklinksPanelComponent
                          {dbPath}
                          noteId={activeNote.node.id}
                          onopen={(noteId: number) => void openNoteById(noteId)}
                        />
                      {:else}
                        <p class="aside-empty">{lazyError ?? '正在加载反向链接…'}</p>
                      {/if}
                    {/if}
                  {:else if dbPath && activeNote}
                    {#if TagsPanelComponent}
                      <TagsPanelComponent
                        {dbPath}
                        noteId={activeNote.node.id}
                        onfilter={handleTagFilter}
                      />
                    {:else}
                      <p class="aside-empty">{lazyError ?? '正在加载标签…'}</p>
                    {/if}
                  {/if}
                </div>
                {#if WordCountComponent}
                  <div class="editor-count">
                    <WordCountComponent count={wordCount} />
                  </div>
                {/if}
              </aside>
            {/if}
          </div>
        {:else if initState === 'loading'}
          <p class="editor-empty">正在打开笔记库…</p>
        {:else}
          <div class="editor-placeholder">
            {#if lazyError}
              <p class="editor-error" role="alert">{lazyError}</p>
              {#if activeNote}
                <button type="button" class="editor-retry" onclick={retryOpenNote}>
                  重试打开
                </button>
              {/if}
            {:else}
              <p>选择笔记开始编辑</p>
            {/if}
            {#if vaultPath}
              <p class="editor-hint">笔记库：{vaultPath}</p>
              <p class="editor-hint">笔记目录：{notesDir || 'notes'}</p>
            {/if}
          </div>
        {/if}
      </div>
    </main>
  </div>
</div>

<style>
  .app-shell {
    --shell-inset: var(--space-4);
    display: flex;
    height: 100%;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    background: var(--color-bg);
    color: var(--color-text);
    font-family: var(--font-sans);
  }

  /* One shared 8px rhythm for the whole shell chrome. */
  .shell-toolbar {
    display: flex;
    flex: none;
    align-items: stretch;
    height: var(--space-8);
    min-width: 0;
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-surface);
  }

  .shell-brand {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    padding-inline: var(--shell-inset);
    box-sizing: border-box;
    background: var(--color-bg-sidebar);
  }

  .brand-name {
    overflow: hidden;
    font-size: var(--text-md);
    font-weight: var(--weight-semibold);
    white-space: nowrap;
  }

  .toolbar-panel {
    display: flex;
    flex: none;
    align-items: center;
    min-width: 0;
    box-sizing: border-box;
    padding-inline: var(--shell-inset);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
    overflow: hidden;
    white-space: nowrap;
  }

  /* The 6px reserved gutter matches Splitter without changing its hit target,
   * so each toolbar panel's left edge lines up with the pane below it. */
  .shell-brand,
  .list-heading:not(.collapsed) {
    margin-right: 6px;
  }

  .compact .shell-brand {
    margin-right: 0;
    border-right: var(--border-width) solid var(--color-border);
  }

  .editor-heading {
    flex: 1 1 0%;
    background: var(--color-bg);
  }

  .toolbar-panel.collapsed {
    width: 0;
    flex: 0 0 0%;
    padding-inline: 0;
  }

  .shell-notice {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--shell-inset);
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-accent-soft);
    color: var(--color-text);
    font-size: var(--text-sm);
  }

  .shell-notice-text {
    flex: 1 1 auto;
    min-width: 0;
  }

  .shell-notice-dismiss {
    flex: none;
    min-width: var(--control-height-sm);
    height: var(--control-height-sm);
    border-radius: var(--radius-control);
    color: var(--color-text-muted);
    font-size: var(--text-md);
    line-height: 1;
  }

  .shell-notice-dismiss:hover {
    background: var(--color-surface);
    color: var(--color-text);
  }

  .shell-notice-dismiss:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .panes {
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }

  .pane {
    flex: 0 0 auto;
    min-width: 0;
    height: 100%;
    overflow: hidden;
    transition:
      width var(--duration-base) var(--ease-standard),
      flex-grow var(--duration-base) var(--ease-standard),
      opacity var(--duration-base) var(--ease-standard);
  }

  .panes.dragging .pane {
    transition: none;
  }

  /* Reset legacy sidebar padding/border so its outer width stays exact. */
  .pane.sidebar {
    padding: 0;
    border: 0;
    background: var(--color-bg-sidebar);
    overflow: visible;
    z-index: var(--z-sticky);
  }

  .pane.sidebar.compact {
    width: 64px;
    min-width: 64px;
    box-sizing: border-box;
    border-right: var(--border-width) solid var(--color-border);
    opacity: 1;
  }

  .list {
    background: var(--color-bg);
  }

  .editor {
    flex: 1 1 0%;
    width: auto;
    padding: 0;
    background: var(--color-surface);
  }

  .panes.editor-collapsed .editor {
    flex-grow: 0;
    opacity: 0;
  }

  .list.fill,
  .list-heading.fill {
    flex-grow: 1;
  }

  .pane-inner {
    display: flex;
    height: 100%;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }

  .sidebar-inner {
    overflow: visible;
  }

  .sidebar-explorer {
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
  }

  .sidebar-explorer > :global(*) {
    flex: 1 1 auto;
    min-height: 0;
  }

  .sidebar-hint {
    margin: 0;
    padding: var(--space-3) var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
  }

  .list-hint {
    margin: 0;
    padding: var(--space-3) var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }

  .navigation {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-2);
  }

  /* Sidebar tools sit at the bottom of the explorer column. */
  .sidebar-tools {
    flex: none;
    border-top: var(--border-width) solid var(--color-border);
    padding: var(--space-2);
  }

  /* N83: sync status + connection entry pinned to the sidebar bottom. */
  .sidebar-sync {
    display: flex;
    flex: none;
    flex-direction: column;
    align-items: stretch;
    gap: var(--space-2);
    padding: var(--space-2);
    border-top: var(--border-width) solid var(--color-border);
  }

  .sidebar-sync-connect {
    min-height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text-muted);
    font-family: var(--font-sans);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .sidebar-sync-connect:hover {
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .sidebar-sync-connect:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .navigation :global(.icon-label) {
    min-height: var(--control-height-lg);
    width: 100%;
    box-sizing: border-box;
    justify-content: flex-start;
    padding-inline: var(--space-2);
    gap: var(--space-2);
    border: 0;
  }

  /* Center each 20px SVG in the same 32px column as the menu control. */
  .navigation :global(.icon-label__icon) {
    margin-inline: calc((var(--control-height-md) - 20px) / 2);
  }

  .compact .navigation :global(.icon-label__icon) {
    margin-inline: 0;
  }

  /* No horizontal inset: each nav item is a fixed 48px block horizontally
     centred in the 64px rail (via margin-inline: auto), so the active
     highlight is exactly 48px rather than stretching to fill the track. */
  .compact .navigation {
    align-items: center;
    padding-inline: 0;
  }

  /* Fixed 48px width, centred in the rail, 40px row height with a centred
   * icon — a comfortable 48×40 focusable target that still clears the
   * ≥48px acceptance floor. */
  .compact .navigation :global(.icon-label) {
    flex: none;
    width: 48px;
    margin-inline: auto;
    justify-content: center;
    padding: 0;
    gap: 0;
  }

  /* Open tooltips into the content pane, clear of the narrow rail's edges. */
  .compact .navigation :global(.icon-label__text) {
    left: calc(100% + var(--space-2));
    bottom: auto;
    top: 50%;
    transform: translateY(-50%);
  }

  .compact .navigation :global(.icon-label:hover .icon-label__text),
  .compact .navigation :global(.icon-label:focus-visible .icon-label__text) {
    transform: translateY(-50%);
  }

  /* N84: the whiteboard-type note keeps a slim header so the type menu (and a
   way back to another type) stays reachable while the canvas fills the pane. */
  .whiteboard-page {
    display: flex;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
  }

  .whiteboard-header {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-1);
    min-height: var(--control-height-lg);
    padding: 0 var(--space-2);
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-surface);
  }

  .whiteboard-stage {
    display: flex;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }

  .whiteboard-stage > :global(*) {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }

  .editor-split {
    position: relative;
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
  }

  .editor-column {
    display: flex;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
  }

  .editor-header {
    flex-wrap: wrap;
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-1);
    min-height: var(--control-height-lg);
    padding: 0 var(--space-2);
    /* N91: the mode row (note type + save state) starts on the same left line
       as the title, format bar and body, so the whole writing column is flush. */
    padding-inline-start: var(--writing-gutter);
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-surface);
  }

  .editor-title-row {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-5) var(--writing-gutter) var(--space-3);
  }

  .online-chip {
    flex: 0 0 auto;
    max-width: 45%;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-pill);
    color: var(--color-text-muted);
    background: var(--color-surface-muted);
    font-size: var(--text-sm);
  }

  .editor-title {
    line-height: var(--line-tight);
    margin: 0;
    min-width: 0;
    overflow: hidden;
    color: var(--color-text);
    font-size: var(--text-2xl);
    font-weight: var(--weight-semibold);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* N85: the share popover is anchored to the last action; on a narrow pane it
     must stay inside the viewport (width is capped in ShareButton). */
  .editor-header :global(.share-entry),
  .whiteboard-header :global(.share-entry) {
    flex: none;
  }

  .editor-header-spacer {
    min-width: var(--space-2);
    flex: 1 1 auto;
  }

  .save-status {
    flex: none;
    padding: 0 var(--space-2);
    border-radius: var(--radius-pill);
    background: var(--color-surface-muted);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    line-height: var(--control-height-sm);
    font-variant-numeric: tabular-nums;
  }

  .save-status[data-status='saved'] {
    color: var(--color-success);
  }

  .save-status[data-status='saving'] {
    color: var(--color-accent);
  }

  .save-status[data-status='conflict'],
  .save-status[data-status='error'] {
    background: var(--color-danger-soft, var(--color-surface-muted));
    color: var(--color-danger);
  }

  .editor-action {
    flex: none;
    flex: none;
    min-height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    cursor: pointer;
  }

  .editor-action:hover {
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .editor-action[aria-pressed='true'] {
    border-color: var(--color-accent);
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  .editor-action:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .editor-action:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .save-banner {
    flex: none;
    padding: var(--space-2);
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-surface-muted);
    font-size: var(--text-sm);
  }

  .save-banner p {
    margin: 0 0 var(--space-1);
  }

  .save-banner.conflict {
    border-left: 3px solid var(--color-warning);
  }

  .save-banner.error {
    border-left: 3px solid var(--color-danger);
    color: var(--color-danger);
  }

  /* N64: a permanent failure needs an explanation, not just the error text. */
  .save-outlet-hint {
    color: var(--color-text);
  }

  .save-actions {
    display: flex;
    gap: var(--space-2);
  }

  .save-actions button {
    min-height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-size: var(--text-sm);
  }

  .save-actions .save-abandon {
    border-color: var(--color-danger);
    color: var(--color-danger);
  }

  .save-actions button:hover {
    background: var(--color-surface-muted);
  }

  .save-actions button:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .editor-warning {
    flex: none;
    margin: 0;
    padding: var(--space-1) var(--space-2);
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-surface-muted);
    color: var(--color-danger);
    font-size: var(--text-xs);
  }

  .editor-body {
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
  }

  .editor-body > :global(*) {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }

  .mindmap-host {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }

  .mindmap-host-body {
    display: flex;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }

  .mindmap-readonly {
    flex: none;
    padding: var(--space-2) var(--space-3);
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-accent-soft);
    color: var(--color-text);
    font-size: var(--text-sm);
  }

  .editor-aside {
    display: flex;
    flex: 0 0 var(--detail-width);
    width: var(--detail-width);
    min-height: 0;
    flex-direction: column;
    border-left: var(--border-width) solid var(--color-border);
    background: var(--color-bg);
  }

  .detail-tabs {
    display: flex;
    flex: none;
    align-items: stretch;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-1) 0;
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-surface);
  }

  .detail-tab {
    display: flex;
    flex: 1 1 0%;
    align-items: center;
    justify-content: center;
    gap: var(--space-1);
    min-height: var(--control-height-md);
    padding: 0 var(--space-1);
    border: var(--border-width) solid transparent;
    border-radius: var(--radius-control) var(--radius-control) 0 0;
    background: transparent;
    color: var(--color-text-muted);
    font-family: var(--font-sans);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .detail-tab:hover {
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .detail-tab[aria-selected='true'] {
    border-color: var(--color-border);
    border-bottom-color: transparent;
    background: var(--color-bg);
    color: var(--color-accent);
    font-weight: var(--weight-semibold);
  }

  .detail-tab:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: calc(-1 * var(--focus-ring-offset));
  }

  .tab-badge {
    flex: none;
    min-width: 18px;
    padding: 0 var(--space-1);
    border-radius: var(--radius-pill);
    background: var(--color-accent-soft);
    color: var(--color-accent);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }

  .detail-body {
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
    flex-direction: column;
    overflow: hidden;
  }

  .detail-body > :global(*) {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }

  .detail-body:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: calc(-1 * var(--focus-ring-offset));
  }

  .list-filter {
    flex: none;
    margin-left: var(--space-2);
    padding: 0 var(--space-2);
    border-radius: var(--radius-pill);
    background: var(--color-accent-soft);
    color: var(--color-accent);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }

  .editor-count {
    flex: none;
    padding: var(--space-2);
    border-top: var(--border-width) solid var(--color-border);
  }

  .aside-empty {
    margin: 0;
    padding: var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }

  .editor-empty {
    padding: var(--space-4) var(--shell-inset);
    color: var(--color-text-muted);
    font-size: var(--text-md);
    line-height: var(--control-height-lg);
  }

  .editor-placeholder {
    display: flex;
    height: 100%;
    flex-direction: column;
    justify-content: center;
    gap: var(--space-1);
    padding: var(--space-4) var(--shell-inset);
    color: var(--color-text-muted);
    font-size: var(--text-md);
  }

  .editor-placeholder p {
    margin: 0;
  }

  .editor-placeholder .editor-error {
    color: var(--color-danger);
    font-size: var(--text-sm);
  }

  .editor-retry {
    align-self: flex-start;
    min-height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-size: var(--text-sm);
    cursor: pointer;
  }

  .editor-retry:hover {
    background: var(--color-surface-muted);
  }

  .editor-retry:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .editor-hint {
    color: var(--color-text-subtle);
    font-size: var(--text-xs);
    overflow-wrap: anywhere;
  }

  .vault-error {
    max-width: 560px;
    margin: var(--space-6) auto;
    padding: var(--space-4);
    border: var(--border-width) solid var(--color-border);
    border-left: 3px solid var(--color-danger);
    border-radius: var(--radius-card);
    background: var(--color-surface);
    color: var(--color-text);
  }

  .vault-error h2 {
    margin: 0 0 var(--space-2);
    font-size: var(--text-lg);
  }

  .vault-error p {
    margin: 0 0 var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    overflow-wrap: anywhere;
  }

  .vault-path-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    margin-bottom: var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }

  .vault-path-field input {
    min-height: var(--control-height-md);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-bg);
    color: var(--color-text);
    font-size: var(--text-sm);
  }

  .vault-path-field input:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .vault-actions {
    display: flex;
    gap: var(--space-2);
  }

  .vault-actions button {
    min-height: var(--control-height-md);
    padding: 0 var(--space-3);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface-raised);
    color: var(--color-text);
    font-size: var(--text-sm);
  }

  .vault-actions button:hover {
    background: var(--color-surface-muted);
  }

  .vault-actions button:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .vault-hint {
    margin-top: var(--space-2);
    color: var(--color-text-subtle);
    font-size: var(--text-xs);
  }

  /* N77: close/switch guard dialog. Mirrors the N62 dialog surface (tokens
     only, no native window.confirm) so it reads as the same system. */
  .close-dialog-layer {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal);
    display: grid;
    place-items: center;
    padding: var(--space-4);
  }

  .close-dialog-scrim {
    position: absolute;
    inset: 0;
    background: var(--glass-bg);
    -webkit-backdrop-filter: blur(var(--glass-blur));
    backdrop-filter: blur(var(--glass-blur));
  }

  .close-dialog {
    position: relative;
    width: min(420px, 100%);
    padding: var(--space-4);
    border: var(--border-width) solid var(--color-border-strong);
    border-radius: var(--radius-card);
    background: var(--color-surface);
    box-shadow: var(--shadow-md);
    color: var(--color-text);
    font-family: var(--font-sans);
  }

  .close-dialog-title {
    margin: 0 0 var(--space-2);
    font-size: var(--text-lg);
    font-weight: var(--weight-semibold);
    line-height: var(--line-tight);
  }

  .close-dialog-prompt {
    margin: 0 0 var(--space-3);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
  }

  .close-dialog-actions {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .close-dialog-button {
    min-height: var(--control-height-md);
    padding: 0 var(--space-3);
    border: var(--border-width) solid var(--color-border-strong);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-family: inherit;
    font-size: var(--text-sm);
    cursor: pointer;
  }

  .close-dialog-button:hover {
    background: var(--color-surface-muted);
  }

  .close-dialog-button[data-choice='keep-local'] {
    border-color: var(--color-accent);
    background: var(--color-accent);
    color: var(--color-accent-contrast);
    font-weight: var(--weight-medium);
  }

  .close-dialog-button[data-choice='keep-local']:hover {
    border-color: var(--color-accent-hover);
    background: var(--color-accent-hover);
  }

  /* N64: the destructive confirmation reads as destructive. */
  .close-dialog-button[data-choice='abandon'] {
    border-color: var(--color-danger);
    color: var(--color-danger);
  }

  .close-dialog-button:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }
  .mobile-nav {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding-inline: var(--space-3);
  }
  .mobile-nav button {
    min-height: var(--control-height-sm);
    border-radius: var(--radius-control);
    color: var(--color-accent);
  }
  .mobile-nav button:hover, .mobile-nav button[aria-expanded='true'] {
    background: var(--color-accent-soft);
  }
  .shell-toolbar.narrow .shell-brand,
  .shell-toolbar.narrow .toolbar-panel { display: none; }
  .panes { position: relative; }
  .pane-scrim {
    position: absolute;
    inset: 0;
    z-index: var(--z-overlay);
    background: var(--scrim);
  }
  .detail-scrim { display: none; }
  @keyframes reveal-panel { from { opacity: 0; } to { opacity: 1; } }
  .editor-aside, .panes.narrow .mobile-open {
    animation: reveal-panel var(--duration-base) var(--ease-standard);
  }
  @media (width < 1500px) {
    .detail-scrim { display: block; }
    .editor-aside {
      position: absolute;
      inset: 0 0 0 auto;
      z-index: calc(var(--z-overlay) + 1);
      max-width: 88%;
      box-shadow: var(--shadow-md);
    }
  }
  .panes.narrow .pane.sidebar, .panes.narrow .pane.list { display: none; }
  .panes.narrow .pane.sidebar.mobile-open, .panes.narrow .pane.list.mobile-open {
    display: block;
    position: absolute;
    inset: 0 auto 0 0;
    z-index: calc(var(--z-overlay) + 1);
    width: min(88%, 320px) !important;
    box-shadow: var(--shadow-md);
  }
</style>
