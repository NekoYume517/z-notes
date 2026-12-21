import { useState, useLayoutEffect, useReducer, useImperativeHandle, type Ref, type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import Dialog from '../../components/Dialog';
import Glyph from '../../design/Glyph';
import './Editor.css';
import { filesOf, type AttachmentFile } from './attachment';

/**
 * Distance from a block's left edge to the block handle's left edge.
 * 22px handle + 4px gap + 16px left reading-width grip strip = 42px, so the
 * handle sits in its own lane to the left of the width grip without overlap.
 * Keep in sync with ReadingWidthHandles.css and the `.editor-split` left
 * padding in styles/responsive.css (which reserves 54px: 42px + 12px margin).
 */
export const BLOCK_HANDLE_LEFT_OFFSET = 42;

/**
 * How long a local edit waits before its caret is announced in the
 * lightweight online room (`presenceOnly`).
 *
 * In whole-vault sync the text itself travels over the vault socket with a
 * 300ms trailing debounce on the client, while presence is sent immediately.
 * Sending the new caret right away made peers see the cursor jump before the
 * typed text arrived. Holding the caret for a slightly longer trailing window
 * than the text debounce lets the text land first; pure caret moves (arrows,
 * clicks, drags) still go out immediately.
 */
export const PRESENCE_AFTER_TEXT_DELAY_MS = 330;

/** The parts of an `<input type="file">` this module reads. */
export interface FilePicker {
  files: ArrayLike<AttachmentFile> | null;
  value: string;
}

/** The clipboard payload subset the paste fallback reads. */
export interface ClipboardFileItem {
  kind?: string;
  getAsFile?: () => AttachmentFile | null;
}

export interface ClipboardCarrier {
  files?: ArrayLike<AttachmentFile> | null;
  items?: ArrayLike<ClipboardFileItem> | null;
}

/**
 * Snapshot the picked files and reset the input.
 *
 * Resetting `value` empties the *live* `FileList` in place in Chromium /
 * WebView2, so reading `input.files` after the reset always yields an empty
 * list. Copying first is the whole point of this helper.
 */
export function takePickedFiles(input: FilePicker): AttachmentFile[] {
  const files = Array.from(input.files ?? []);
  input.value = '';
  return files;
}

/** Handle a file-input change: keep the picked files, then import them. */
export function handleFileInput(
  input: FilePicker,
  importFiles: (files: readonly AttachmentFile[]) => void,
): void {
  const files = takePickedFiles(input);
  if (files.length > 0) importFiles(files);
}

/**
 * Files carried by a clipboard event.
 *
 * Some sources (screenshots, Office apps, …) populate only
 * `clipboardData.items`; `files` is the fast path and the fallback reads the
 * file items.
 */
export function clipboardFiles(carrier: ClipboardCarrier | null | undefined): AttachmentFile[] {
  const direct = filesOf(carrier);
  if (direct.length > 0) return direct;
  const items = carrier?.items;
  if (!items) return [];
  const files: AttachmentFile[] = [];
  for (const item of Array.from(items)) {
    if (!item || item.kind !== 'file') continue;
    const file = item.getAsFile?.();
    if (file) files.push(file);
  }
  return files;
}
import { AllSelection, EditorState, TextSelection, type Command, type Selection as PMSelection, type Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import { baseKeymap } from 'prosemirror-commands';
import type { Node as PMNode } from 'prosemirror-model';

import type { LinksApi } from '../links/linksApi';
import type { LinkCompletionController, LinkSuggestionState, WikiLinkHit } from './linkPlugin';
import type { TagsApi } from '../tags/tagsApi';
import type { TagCompletionController, TagSuggestionState } from './tagPlugin';

import {
  resolvePromptConfig,
  type PromptDialogConfig,
  type ResolvedPromptConfig,
} from '../../components/promptDialog';
import { createEmptyDoc, editorSchema } from './schema';
import { clipboardText, createClipboardParser } from './clipboard';
import { codeHighlightKey, codeHighlightPlugin } from './codeHighlight';
import { revealTableSelection } from './nodeviews/table';
import { lazyBlocksKey, lazyBlocksPlugin } from './lazyBlocks';
import { longTextChunksPlugin } from './longTextChunks';
import { codeEditingPlugin } from './codeEditingPlugin';
import { detailsBehaviorPlugin } from './nodeviews/details';
import { revealBlockAtPos, topLevelBlockElementAtPos } from './blockReveal';
import { mathOpenPlugin } from './mathEditorOpen';
import { attachmentIsolationPlugin, normalizeAttachmentDoc } from './attachmentLayout';
import {
  ensureTrailingEmptyParagraph,
  trailingParagraphPlugin,
} from './trailingParagraph';
import {
  createExternalLinkHrefTransaction,
  externalLinkAt,
  externalLinkRunAtRange,
  type ExternalLinkHit,
} from './externalLink';
import { buildKeymap } from './commands/keymap';
import { linkAtSelection, removeLink, isSelectionInLink } from './commands/marks';
import { findTableContext } from './commands/table';
import { createNodeViews } from './nodeviews';
import { blockquoteMergePlugin } from './blockquoteMerge';
import FindReplaceBar from './FindReplaceBar';
import {
  clearFindState,
  findReplacePlugin,
  findStateOf,
  replaceAllMatches,
  replaceCurrentMatch,
  stepFindMatch,
  updateFindState,
} from './findReplace';
import {
  createFindMotionController,
  measureCaretPoint,
  type FindMotionController,
} from './findMotion';
import {
  createTypeCaretController,
  type TypeCaretController,
} from './typeMotion';
import { showToast } from '../../components/toast';
import {
  blockDragPlugin,
  blockHandleTop,
  blockSelectionPlugin,
  blockSelectionTransaction,
  clearSelectedBlock,
  createBlockHandleController,
  selectedBlockPos,
  setSelectedBlock,
  type BlockHandleController,
  type BlockHandleSnapshot,
} from './blockHandle';
import {
  convertBlockAt,
  deleteBlockAt,
  duplicateBlockAt,
  insertParagraphAt,
  moveBlock,
  topBlockAt,
} from './blockOps';
import BlockHandleMenu, { type BlockMenuAction } from './BlockHandleMenu';
import { buildBlockEmbed, buildBlockLink, copyTextToClipboard } from './blockRef';
import { blockAnchorAt, findBlockByAnchor } from './blockAnchor';
import { copySelectionToClipboard, pasteFromSystemClipboard } from './clipboardActions';
import { insertMarkdownBlocks, markdownBlocksFromText } from './markdownPaste';
import type { WikiEmbedResolution } from './wikiEmbed';
// N95: Markdown-as-you-type input rules, the `/` slash menu and the selection
// floating toolbar. Input rules run through a `handleTextInput` prop; the
// slash menu is a plugin; the floating toolbar is driven by selection state.
import { markdownBeforeInput, markdownTextInput } from './inputRules';
import SlashCommandMenu from './SlashCommandMenu';
import { createSlashMenu, type SlashMenuController, type SlashSuggestionState } from './slashMenu';
import SelectionToolbar from './SelectionToolbar';
import EditorContextMenu from './EditorContextMenu';
import AlignGridPopover, { type AlignAnchor } from './AlignGridPopover';
import { setTableAlignmentCommand } from './commands/align';
import type { TableValign, TextAlign } from './alignment';
import {
  buildEditorContextMenu,
  contextMenuDisabledForSelection,
  type EditorContextMenuCommand,
  type EditorContextMenuGroup,
} from './contextMenu';
import { floatingToolbarAnchor, floatingToolbarVisible, type FloatingCommandId } from './floatingToolbar';
import {
  TOOLBAR_EDGE_MARGIN,
  TOOLBAR_MAX_WIDTH,
  TOOLBAR_MIN_HEIGHT,
  TOOLBAR_MIN_WIDTH,
  clampToolbarHeight,
  clampToolbarPosition,
  clampToolbarWidth,
  readToolbarHeight,
  readToolbarOrientation,
  readToolbarPosition,
  readToolbarWidth,
  writeToolbarHeight,
  writeToolbarOrientation,
  writeToolbarPosition,
  writeToolbarWidth,
  type ToolbarBounds,
  type ToolbarOrientation,
  type ToolbarPosition,
} from './toolbarPosition';
import { TOOLBAR_TOOL_SIZE } from './toolbarOverflow';
import ToolbarOverflowMenu from './ToolbarOverflowMenu';
import EditorToolbar from './EditorToolbar';
import {
  LargeDocBanner,
  LinkCompletionMenu,
  MissingNoteHoverCard,
  NoteHoverCard,
  TagCompletionMenu,
  UrlHoverOverlay,
} from './EditorOverlays';
import { computeActiveState } from './editorActive';
import { readStructuralMotion } from './motionMeta';
import { playStructuralMotion, prepareStructuralMotion } from './structuralMotion';
import { calloutTypeAtPosition, calloutTypeAtSelection } from './calloutModel';
import { floatingBarForSelection, runContextMenuCommand, runFloatingCommand } from './editorCommands';
import {
  blankClickBlock,
  createLocalSelectionOverlay,
  editorScrollbarHost,
  insertLinkIntoView,
  insertPlainText as insertPlainTextIntoView,
  placeUrlHoverCard,
  pointAtPosition,
  remoteCursorPosition,
  remoteGeometryFor,
  resolveRemoteHoverTarget,
  scrollToPosition as scrollToPositionInView,
  selectRange as selectRangeInView,
  topLevelBlockRects,
  type LocalSelectionOverlay,
  typeText as typeTextIntoView,
} from './editorViewOps';
import { createToolbarGroups, planEditorToolbar, toolbarAvailableLengthFor, type ToolbarGroup } from './toolbarConfig';
import { placeCaretAt, runAttachmentFiles, runAttachmentPaths } from './editorAttachments';
import { emitAttachmentsUpdated } from './attachmentEvents';
import { remoteDocumentDiff } from './remoteDocDiff';
import RemoteCursors from '../collab/RemoteCursors';
import CommentThreads from '../collab/CommentThreads';
import { CollabSession, type CollabRoomConfig, type CollabSnapshot } from '../collab/collabSession';
import { PresenceSession } from '../collab/presenceClient';
import { tauriCollabBridge, type CollabHostBridge } from '../collab/collabBridge';
import {
  decodePosition,
  docRemapper,
  encodeCursor,
  encodePosition,
  sectionForPos,
} from '../collab/cursorAnchor';
import {
  collabStateLabel,
  presenceSummary,
  type CollabState,
  type CommentThread,
  type Presence,
} from '../collab/collabModel';

import {
  createAssetResolver,
  dropIntent,
  isPointInsideRect,
  lookupAttachmentSize,
  pasteIntent,
  type AttachmentSizeMap,
  type AttachmentTarget,
  type ImportNotice,
} from './attachment';
import { tauriEvents, commands } from '../../ipc/bindings';
import {
  classifyDoc,
  dismissLargeDocNotice,
  isLargeDocNoticeDismissed,
  type DocSize,
} from './large-doc';

interface Props {
  /** Optional starting document; the editor defaults to one empty paragraph. */
  initialDoc?: PMNode;
  /** Display-only first-line indent for body paragraphs (never saved to Markdown). */
  firstLineIndent?: boolean;
  /** Accessible label for the editing surface. */
  ariaLabel?: string;
  /** Path of the vault's index database; enables attachment import. */
  dbPath?: string;
  /** Numeric id of the open note; enables attachment import and the N59 prompt. */
  noteId?: number;
  /** Vault-relative directory of the open note (attachment hrefs are relative to it). */
  noteDir?: string;
  /** UTF-8 byte size of the note body Markdown (N59 large-note guard). */
  bodyBytes?: number;
  /** Line count of the note body Markdown (N59 large-note guard). */
  bodyLines?: number;
  /** Ask the host to switch the surface to Markdown source mode (N59). */
  onswitchsource?: () => void;
  /** Override asset URL resolution (tests, previews). */
  resolveAssetUrl?: (href: string | null | undefined) => string | null;
  /** Called after every transaction that changed the document (autosave, outline). */
  onchange?: (doc: PMNode) => void;
  /** Custom "open" handler for attachment cards and external-link hover cards. */
  openUrl?: (url: string) => void;
  /** Reveal an attachment file in the system file manager. */
  revealUrl?: (url: string, filename: string) => void;
  /** Export an attachment to a user-chosen path. */
  exportAttachment?: (url: string, filename: string) => void | Promise<void>;
  /** Basename → byte size recovered from the vault database on note open. */
  attachmentSizes?: AttachmentSizeMap;
  /** Open the note behind a `[[wiki link]]` (click or hover card); wired by the shell. */
  onopenlink?: (
    noteId: number,
    target?: { heading?: string | null; block?: string | null; snippet?: string | null },
  ) => void;
  /** Title of the open note (used when copying block links / embeds). */
  noteTitle?: string;
  /** Override the embed resolver (tests, previews). */
  resolveWikiEmbed?: (raw: string) => Promise<WikiEmbedResolution>;
  /** Override the links backend (tests, previews). */
  linkApi?: LinksApi;
  /** Override the tags backend used by `#tag` completion (tests, previews). */
  tagApi?: Pick<TagsApi, 'listTags'>;
  /** Collaboration room to join for this note; omit for a solo editor. */
  collab?: CollabRoomConfig | null;
  /** Host bridge for peer document updates (tests, previews). */
  collabBridge?: CollabHostBridge;
  /** Mirrors the live presence list so the shell can show collaborator avatars. */
  onpresence?: (people: Array<{ id: number; name: string; color: string }>) => void;
  /**
   * Host element for the format toolbar (the shell's editor header slot).
   * When omitted the toolbar stays inline above the surface, which keeps the
   * component self-contained for tests and standalone mounts.
   */
  toolbarSlot?: HTMLElement | null;
}

export type EditorHandle = ReturnType<typeof createEditorSession>['commands'];

function createEditorSession(props: Props, invalidate: () => void) {
  const {
    initialDoc,
    dbPath,
    noteId,
    noteDir,
    resolveAssetUrl,
    linkApi,
    tagApi,
    collabBridge = tauriCollabBridge,
  } = props;
  let { onchange, onopenlink, openUrl, revealUrl, exportAttachment, onpresence, collab } = props;
  let currentNoteTitle = props.noteTitle ?? '';
  let resolveWikiEmbedOverride = props.resolveWikiEmbed;
  let currentAttachmentSizes: AttachmentSizeMap = props.attachmentSizes ?? {};
  let currentNoteId = noteId;
  let mounted = false;
  const publish = () => {
    if (mounted) invalidate();
  };
  let largeNoticeDismissed = false;
  function ignoreLargeNotice(): void {
    largeNoticeDismissed = true;
    publish();
    dismissLargeDocNotice(noteId ?? -1);
  }

  let mountEl: HTMLElement | undefined;
  /** Scroll container: the shell's shared .editor-scroll, or the surface when mounted standalone. */
  let scrollTargetEl: HTMLElement | undefined;
  let fileInput: HTMLInputElement | undefined;
  let view: EditorView | null = null;
  /** Outer element; the collaboration overlay positions against it. */
  let rootEl: HTMLElement | undefined;
  /**
   * The open room: the `/collab` postcard session (comments + presence) or
   * the lightweight JSON presence session used by vault sync. Both expose the
   * same minimal surface the editor reads.
   */
  type CollabRoomSession = CollabSession | PresenceSession;
  let collabSession: CollabRoomSession | null = null;
  let collabPresence: Presence[] = [];
  let collabThreads: CommentThread[] = [];
  let collabStateValue: CollabState = 'idle';
  let collabTick = 0;
  let collabPanelOpen = false;
  let focusedThreadId: string | null = null;
  let collabUnsub: (() => void) | null = null;
  /** DOM listeners that broadcast a read-only reader's caret / selection. */
  let readonlyPresenceCleanup: (() => void) | null = null;
  let viewReady = false;
  let activeRoomKey: string | null = null;
  /**
   * True while a remote document is being folded in.
   *
   * That transaction must not be treated as a local edit (no autosave mark, no
   * local-edit cursor remap): the host reloads the note and passes the merged
   * document, and the cursors are remapped by text instead.
   */
  let remoteApplyInFlight = false;
  function canComment() {
    const enabled = !!collabSession && collabSession.supportsComments;
    return (
      enabled &&
      collabSession?.role === 'write' &&
      (collabStateValue === 'online' || collabStateValue === 'syncing')
    );
  }
  const HOVER_OPEN_DELAY = 300;
  const HOVER_CLOSE_DELAY = 200;
  /** Hit tests run at most once per this interval while the pointer moves. */
  const HOVER_MOVE_THROTTLE = 80;
  let lastHitTestAt = 0;
  let linkKit: typeof import('./linkPlugin') | null = null;
  let linkController: LinkCompletionController | null = null;
  let linkReady = false;
  let linkMenu: LinkSuggestionState = { open: false, items: [], active: 0, anchor: null };
  type HoverState =
    | {
        kind: 'note';
        noteId: number;
        heading?: string | null;
        block?: string | null;
        left: number;
        top: number;
        anchorTop?: number | null;
      }
    | {
        kind: 'note-missing';
        title: string;
        heading?: string | null;
        block?: string | null;
        left: number;
        top: number;
        anchorTop?: number | null;
      }
    | {
        kind: 'url';
        /** Stable per-card id so range/url resyncs do not remount the input. */
        id: number;
        url: string;
        from: number;
        to: number;
        left: number;
        top: number;
        /** Anchored by its bottom edge above the link (top = link top - gap). */
        above?: boolean;
      };
  /** A hover target waiting on the 300 ms dwell: wiki link or external URL. */
  type HoverHit =
    | { kind: 'note'; hit: WikiLinkHit; key: string }
    | { kind: 'url'; hit: ExternalLinkHit; key: string };
  let hover: HoverState | null = null;
  let HoverPreview: typeof import('../links/NoteHoverPreview').default | null = null;
  let hoverKey: string | null = null;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let hoverCloseTimer: ReturnType<typeof setTimeout> | undefined;
  /** Trailing hit test owed at the end of the current throttle window. */
  let hoverMoveTrailing: ReturnType<typeof setTimeout> | undefined;
  let hoverToken = 0;
  /** True while the URL card's inline URL editor is open. */
  let hoverEditing = false;
  /** True while the pointer is over the hover card itself. */
  let hoverCardHovered = false;
  /** Monotonic id so a URL card keeps its React instance across hover resyncs. */
  let hoverCardSeq = 0;
  /** True while saveHoverUrl dispatches its own href transaction. */
  let hoverSaveInFlight = false;
  /**
   * Hover link resolved for a remote document fold-in (undefined when the
   * remote apply is not resolving a URL card; null when it should close).
   */
  let remoteHoverTarget: ExternalLinkHit | null | undefined;
  let lastPointer = { x: 0, y: 0 };

  /** Inline `#tag` autocomplete (N79), loaded lazily after mount. */
  let tagController: TagCompletionController | null = null;
  let tagReady = false;
  let tagMenu: TagSuggestionState = { open: false, items: [], active: 0, anchor: null };
  let slashMenu: SlashSuggestionState = { open: false, query: '', items: [], active: 0, anchor: null };
  /** Snapshot kept briefly so the `/` menu plays its exit animation. */
  let slashMenuClosing: SlashSuggestionState | null = null;
  let slashMenuCloseTimer: ReturnType<typeof setTimeout> | undefined;
  const SLASH_MENU_EXIT_MS = 150;
  let slashController: SlashMenuController | null = null;
  let floatBar = {
    visible: false,
    left: 0,
    top: 0,
    active: {} as Record<string, boolean>,
    disabled: {} as Partial<Record<FloatingCommandId, string>>,
  };
  /** Custom right-click menu — the only entry point for table structure commands. */
  let ctxMenu: {
    x: number;
    y: number;
    token: number;
    groups: EditorContextMenuGroup[];
  } | null = null;
  let ctxMenuToken = 0;
  let active: Record<string, boolean> = {};

  /* Block gutter handle + its popover menu. */
  let blockHandleController: BlockHandleController | null = null;
  let blockHandleSnapshot: BlockHandleSnapshot = {
    visible: false,
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    blockPos: 0,
    dragging: false,
    dropTop: null,
    dropLeft: 0,
    dropWidth: 0,
  };
  let blockMenu: { blockPos: number; anchor: DOMRect } | null = null;

  /* Heading copy-link button (H1–H6): one floating overlay button positioned
     over the hovered heading or the heading holding the caret. */
  let headingHoverEl: HTMLElement | null = null;
  let headingHoverTimer: ReturnType<typeof setTimeout> | undefined;
  const HEADING_LINK_SIZE = 26;
  const HEADING_LINK_LABEL = '复制标题链接';

  /* In-editor find / replace bar. */
  let find: {
    open: boolean;
    mode: 'find' | 'replace';
    query: string;
    replacement: string;
    caseSensitive: boolean;
    activeIndex: number;
    total: number;
    focusSeq: number;
  } = {
    open: false,
    mode: 'find',
    query: '',
    replacement: '',
    caseSensitive: false,
    activeIndex: 0,
    total: 0,
    focusSeq: 0,
  };
  /** Flying find caret overlay; positioned by `findMotion`. */
  let findCaretEl: HTMLElement | undefined;
  let findMotion: FindMotionController | null = null;
  /** Smooth typing caret overlay (`.znote-caret`); positioned by `typeMotion`. */
  let typeCaretEl: HTMLElement | undefined;
  let typeMotion: TypeCaretController | null = null;
  /** Local reading caret (`.znote-readonly-caret`) for a read-only share visitor. */
  let readonlyCaretEl: HTMLElement | undefined;
  /** Re-measures the read-only caret after a remote fold-in while tracking. */
  let readonlyCaretRefresh: (() => void) | null = null;
  /** Tight local-selection highlight overlay (`.znote-local-selection`). */
  let localSelectionEl: HTMLElement | undefined;
  let localSelectionOverlay: LocalSelectionOverlay | null = null;
  /** True after a pointer-originated selection transaction until mouseup. */
  let deferredPointerSelection = false;
  /** True while a huge selection's native DOM range is intentionally not synced. */
  let hugeNativeSkipped = false;
  /** Restore the full native DOM selection (used before unsupported input). */
  let restoreHugeNativeSelection: () => void = () => {};
  /**
   * Pending caret announcement after a local edit in the presence-only room.
   * Trailing debounce: every further edit restarts the timer, so only the
   * final caret goes out once the typed text has reached peers.
   */
  let presenceAfterTextTimer: ReturnType<typeof setTimeout> | null = null;
  /** Stable ref callback: a new inline ref on every render would briefly
      clear and repaint the overlay mid-commit. */
  const bindLocalSelectionEl = (node: HTMLElement | null): void => {
    localSelectionEl = node ?? undefined;
    if (node) localSelectionOverlay?.refresh();
  };

  function clearPresenceAfterText(): void {
    if (presenceAfterTextTimer === null) return;
    clearTimeout(presenceAfterTextTimer);
    presenceAfterTextTimer = null;
  }

  /**
   * Announce the caret once the edit's text has had time to reach peers.
   *
   * Only the lightweight online room (`presenceOnly`) delays: its text travels
   * on the vault channel with its own debounce, so an immediate cursor frame
   * would outrun it. The legacy `/collab` room sends its own document commits
   * and keeps the immediate path.
   */
  function schedulePresenceAfterText(session: CollabRoomSession): void {
    clearPresenceAfterText();
    if (!session.presenceOnly) return;
    presenceAfterTextTimer = setTimeout(() => {
      presenceAfterTextTimer = null;
      // The room may have been replaced or closed while the edit settled.
      if (collabSession !== session || !view) return;
      if (session.presenceOnly !== true) return;
      const current = view.state.selection;
      // Section is derived from the document at send time so it describes the
      // text the caret now sits in, not the pre-edit snapshot.
      session.sendSelection(
        encodeCursor({ anchor: current.anchor, head: current.head }),
        sectionForPos(view.state.doc, current.head),
      );
    }, PRESENCE_AFTER_TEXT_DELAY_MS);
  }

  let toolbarObserver: ResizeObserver | undefined;
  /** External host the toolbar is portaled into (`toolbarSlot` prop). */
  let toolbarSlotEl: HTMLElement | null = props.toolbarSlot ?? null;
  let observedToolbarSlot: HTMLElement | null = null;

  /* ------------------------------------------------------------------------ *
   * Floating format toolbar.
   *
   * `toolbarPosition === null` means docked at the top of the editor header
   * (the default). Dragging the left handle lifts the bar into a viewport-
   * fixed position inside the editor column; the position is remembered in
   * localStorage so switching notes keeps it where it was dropped. Double-
   * clicking the handle clears the stored position and docks it back at top.
   * ------------------------------------------------------------------------ */
  function toolbarStorage(): Storage | null {
    try {
      return typeof window === 'undefined' ? null : window.localStorage;
    } catch {
      return null;
    }
  }
  let toolbarPosition: ToolbarPosition | null = readToolbarPosition(toolbarStorage());
  let toolbarDrag: {
    pointerId: number | undefined;
    startX: number;
    startY: number;
    originLeft: number;
    originTop: number;
    width: number;
    height: number;
    moved: boolean;
  } | null = null;
  let toolbarWrapEl: HTMLDivElement | undefined;
  let toolbarClampFrame: number | undefined;
  /** User-chosen toolbar width (px); null = auto/content width. */
  let toolbarWidth: number | null = readToolbarWidth(toolbarStorage());
  let toolbarHeight: number | null = readToolbarHeight(toolbarStorage());
  let toolbarOrientation: ToolbarOrientation = readToolbarOrientation(toolbarStorage());
  let toolbarResize: {
    pointerId: number | undefined;
    moved: boolean;
    /** Orientation of the current (possibly switched) phase. */
    phase: ToolbarOrientation;
    /** Pointer position where the current phase began. */
    phaseX: number;
    phaseY: number;
    /** Extremes reached in this phase, used to detect a direction reversal. */
    minY: number;
    maxY: number;
    minX: number;
  } | null = null;
  let toolbarOverflowOpen = false;
  let toolbarOverflowAnchor: DOMRect | null = null;
  /** Toolbar 3×3 table-alignment popover anchor (null when closed). */
  let alignPopoverAnchor: AlignAnchor | null = null;
  let alignPopoverTrigger: HTMLElement | null = null;

  function openTableAlignPopover(anchor: HTMLElement): void {
    if (alignPopoverAnchor !== null && alignPopoverTrigger === anchor) {
      alignPopoverAnchor = null;
      alignPopoverTrigger = null;
      publish();
      return;
    }
    const rect = anchor.getBoundingClientRect();
    alignPopoverAnchor = {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
    };
    alignPopoverTrigger = anchor;
    closeToolbarOverflow();
    publish();
  }

  function toolbarHostBounds(): ToolbarBounds | null {
    const host = (rootEl?.closest('.editor-column') as HTMLElement | null) ?? rootEl;
    const rect = host?.getBoundingClientRect();
    if (!rect || rect.width < 1 || rect.height < 1) return null;
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  }
  function clampToolbarPoint(
    point: ToolbarPosition,
    width: number,
    height: number,
  ): ToolbarPosition {
    const bounds = toolbarHostBounds();
    if (!bounds) return { left: Math.round(point.left), top: Math.round(point.top) };
    return clampToolbarPosition(point, bounds, { width, height });
  }
  function persistToolbarPosition(next: ToolbarPosition | null): void {
    writeToolbarPosition(toolbarStorage(), next);
  }
  function persistToolbarWidth(next: number | null): void {
    writeToolbarWidth(toolbarStorage(), next);
  }
  /**
   * Width available to a docked toolbar: the header slot to the left of the
   * "…" menu. Docked width is capped here so the toolbar can never grow past
   * its single-line row; floating width is intentionally unbounded.
   */
  function measureDockedToolbarWidth(): number {
    const slot = toolbarSlotEl;
    if (slot) {
      if (slot.clientWidth > 0) return slot.clientWidth;
      const rect = slot.getBoundingClientRect();
      if (rect.width > 0) return rect.width;
    }
    if (rootEl && rootEl.clientWidth > 0) return rootEl.clientWidth;
    const bounds = toolbarHostBounds();
    if (bounds) return Math.max(0, bounds.right - bounds.left);
    return TOOLBAR_MAX_WIDTH;
  }
  /**
   * Last measured header-slot width. Render reads must not call
   * `clientWidth`/`getBoundingClientRect` on every pass: on a large document
   * that forces a synchronous layout of the whole ProseMirror DOM (opening
   * the AI column, shell re-renders, scroll publishes...). The ResizeObserver
   * refreshes this cache whenever the editor or slot changes size.
   */
  let cachedDockedToolbarWidth: number | null = null;
  function dockedToolbarWidth(): number {
    return measureDockedToolbarWidth();
  }
  function renderDockedToolbarWidth(): number {
    return cachedDockedToolbarWidth ?? measureDockedToolbarWidth();
  }
  function toolbarMaxWidthForResize(): number {
    // Docked: only up to the full available row width.
    if (!toolbarPosition) return Math.max(TOOLBAR_MIN_WIDTH, dockedToolbarWidth());
    // Floating: no artificial maximum; the pointer/window is the only limit.
    return Number.POSITIVE_INFINITY;
  }
  function clampFloatingToolbar(): void {
    if (!toolbarPosition || toolbarResize) return;
    const rect = toolbarWrapEl?.getBoundingClientRect();
    const next = clampToolbarPoint(toolbarPosition, rect?.width ?? 0, rect?.height ?? 0);
    if (next.left === toolbarPosition.left && next.top === toolbarPosition.top) return;
    toolbarPosition = next;
    persistToolbarPosition(next);
    publish();
  }
  /**
   * Clamp on the next frame, after the responsive compaction has rendered.
   * A freshly mounted editor briefly lays the toolbar out at its full-row width
   * before switching to the compact menus; clamping against that transient
   * wider box would needlessly pull a remembered position leftwards.
   */
  function scheduleFloatingClamp(): void {
    if (!toolbarPosition || toolbarClampFrame !== undefined) return;
    if (typeof requestAnimationFrame !== 'function') {
      clampFloatingToolbar();
      return;
    }
    toolbarClampFrame = requestAnimationFrame(() => {
      toolbarClampFrame = undefined;
      clampFloatingToolbar();
    });
  }
  function startToolbarDrag(event: ReactPointerEvent<HTMLButtonElement>): void {
    if (event.button !== 0) return;
    const wrap = toolbarWrapEl;
    if (!wrap) return;
    event.preventDefault();
    const rect = wrap.getBoundingClientRect();
    toolbarDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originLeft: toolbarPosition?.left ?? rect.left,
      originTop: toolbarPosition?.top ?? rect.top,
      width: rect.width,
      height: rect.height,
      moved: false,
    };
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is best-effort (synthetic events / unsupported host).
      }
    }
  }
  function moveToolbarDrag(event: ReactPointerEvent<HTMLButtonElement>): void {
    const drag = toolbarDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    drag.moved = true;
    const next = clampToolbarPoint(
      { left: drag.originLeft + dx, top: drag.originTop + dy },
      drag.width,
      drag.height,
    );
    if (
      toolbarPosition &&
      toolbarPosition.left === next.left &&
      toolbarPosition.top === next.top
    ) {
      return;
    }
    toolbarPosition = next;
    // Apply immediately instead of waiting for React's next render: pointermove
    // is a continuous event, so dragging must stay glued to the pointer even
    // when several moves arrive before a frame renders.
    const wrap = toolbarWrapEl;
    if (wrap) {
      wrap.classList.add('floating');
      wrap.style.left = `${next.left}px`;
      wrap.style.top = `${next.top}px`;
    }
  }
  function endToolbarDrag(event: ReactPointerEvent<HTMLButtonElement>): void {
    const drag = toolbarDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    toolbarDrag = null;
    if (typeof event.currentTarget.hasPointerCapture === 'function') {
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // The capture may already be gone after a cancelled pointer.
      }
    }
    if (drag.moved && toolbarPosition) {
      persistToolbarPosition(toolbarPosition);
      publish();
    }
  }
  function resetToolbarPosition(): void {
    toolbarDrag = null;
    toolbarPosition = null;
    persistToolbarPosition(null);
    publish();
  }
  function closeToolbarOverflow(): void {
    if (!toolbarOverflowOpen) return;
    toolbarOverflowOpen = false;
    toolbarOverflowAnchor = null;
    publish();
  }
  function scheduleToolbarLayout(): void {
    if (typeof requestAnimationFrame !== 'function') return;
    requestAnimationFrame(() => {
      clampVerticalToolbarHeight();
      clampFloatingToolbar();
      publish();
    });
  }
  /** Natural full height of the vertical bar with every tool visible. */
  function toolbarNaturalHeight(): number {
    const groups = currentToolbarGroups();
    const items = groups.reduce((sum, group) => sum + group.items.length, 0);
    const groupCount = groups.filter((group) => group.items.length > 0).length;
    return 20 + items * TOOLBAR_TOOL_SIZE + Math.max(0, groupCount - 1) * 8;
  }
  function toolbarMaxHeightForResize(top: number): number {
    const bounds = toolbarHostBounds();
    if (!bounds) return toolbarNaturalHeight();
    return Math.max(TOOLBAR_MIN_HEIGHT, bounds.bottom - TOOLBAR_EDGE_MARGIN - top);
  }
  function persistToolbarHeight(next: number | null): void {
    writeToolbarHeight(toolbarStorage(), next);
  }
  function clampVerticalToolbarHeight(): void {
    if (toolbarOrientation !== 'vertical' || toolbarHeight === null) return;
    const top = toolbarPosition?.top ?? toolbarWrapEl?.getBoundingClientRect().top ?? 0;
    const next = clampToolbarHeight(toolbarHeight, toolbarMaxHeightForResize(top));
    if (next === toolbarHeight) return;
    toolbarHeight = next;
    persistToolbarHeight(next);
    publish();
  }
  /**
   * Flip the orientation without ending an in-flight pointer drag. Pointer
   * capture stays on the same resize strip DOM node while CSS moves the strip
   * to the right/bottom edge, so the same held button keeps driving the size.
   */
  function applyToolbarOrientation(next: ToolbarOrientation): void {
    if (next === toolbarOrientation) return;
    toolbarOverflowOpen = false;
    toolbarOverflowAnchor = null;
    toolbarOrientation = next;
    writeToolbarOrientation(toolbarStorage(), next);
    if (next === 'vertical' && !toolbarPosition) {
      // A vertical bar overlays the editor instead of stretching the header.
      const rect = toolbarWrapEl?.getBoundingClientRect();
      if (rect) {
        toolbarPosition = clampToolbarPoint(
          { left: rect.left, top: rect.top },
          Math.min(rect.width, 48),
          rect.height,
        );
        persistToolbarPosition(toolbarPosition);
      }
    }
    publish();
    scheduleToolbarLayout();
  }
  function releaseToolbarPointer(event: ReactPointerEvent<HTMLElement>): void {
    delete event.currentTarget.dataset.dragging;
    if (typeof event.currentTarget.hasPointerCapture === 'function') {
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // The capture may already be gone after a cancelled pointer.
      }
    }
  }
  function startToolbarResize(event: ReactPointerEvent<HTMLElement>): void {
    if (event.button !== 0) return;
    const wrap = toolbarWrapEl;
    if (!wrap) return;
    event.preventDefault();
    toolbarResize = {
      pointerId: event.pointerId,
      moved: false,
      phase: toolbarOrientation,
      phaseX: event.clientX,
      phaseY: event.clientY,
      minY: event.clientY,
      maxY: event.clientY,
      minX: event.clientX,
    };
    event.currentTarget.dataset.dragging = 'true';
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is best-effort (synthetic events / unsupported host).
      }
    }
  }
  function moveToolbarResize(event: ReactPointerEvent<HTMLElement>): void {
    const resize = toolbarResize;
    if (!resize || resize.pointerId !== event.pointerId) return;
    const dx = event.clientX - resize.phaseX;
    const dy = event.clientY - resize.phaseY;
    const wrap = toolbarWrapEl;
    const toolbarNode = wrap?.querySelector<HTMLElement>('.znote-toolbar');
    const rect = wrap?.getBoundingClientRect();

    if (resize.phase === 'vertical') {
      resize.maxY = Math.max(resize.maxY, event.clientY);
      resize.minX = Math.min(resize.minX, event.clientX);
      const left = toolbarPosition?.left ?? rect?.left ?? 0;
      // Switch back to horizontal once the pointer has moved up from the
      // lowest point and there is room for the horizontal bar with its right
      // control edge exactly under the pointer.
      if (
        event.clientX - left >= TOOLBAR_MIN_WIDTH &&
        resize.maxY - event.clientY >= 18
      ) {
        const maxWidth = toolbarMaxWidthForResize();
        const width0 = clampToolbarWidth(event.clientX - left, maxWidth);
        toolbarWidth = width0;
        resize.moved = true;
        resize.phase = 'horizontal';
        resize.phaseX = event.clientX;
        resize.phaseY = event.clientY;
        resize.minY = event.clientY;
        resize.maxY = event.clientY;
        resize.minX = event.clientX;
        if (wrap) {
          wrap.classList.remove('vertical');
          wrap.classList.add('floating');
          wrap.style.height = '';
          wrap.style.width = `${width0}px`;
          toolbarNode?.classList.remove('vertical');
        }
        applyToolbarOrientation('horizontal');
        return;
      }
      if (!resize.moved && Math.abs(dy) < 3) return;
      resize.moved = true;
      const top = toolbarPosition?.top ?? rect?.top ?? 0;
      const height = clampToolbarHeight(event.clientY - top, toolbarMaxHeightForResize(top));
      if (height === toolbarHeight) return;
      toolbarHeight = height;
      toolbarOverflowOpen = false;
      toolbarOverflowAnchor = null;
      if (wrap) wrap.style.height = `${height}px`;
      publish();
      return;
    }

    // Horizontal phase: dragging down flips to the vertical icon bar. The
    // vertical bar is positioned so its bottom control edge sits exactly under
    // the pointer, and keeps tracking it as the drag continues.
    resize.minY = Math.min(resize.minY, event.clientY);
    if (event.clientY - resize.minY >= 28) {
      const pointerX = event.clientX;
      const pointerY = event.clientY;
      const host = toolbarHostBounds();
      const left = toolbarPosition?.left ?? rect?.left ?? 0;
      const currentTop = toolbarPosition?.top ?? rect?.top ?? 0;
      let top = Math.min(currentTop, pointerY - TOOLBAR_MIN_HEIGHT);
      if (host) top = Math.max(host.top + TOOLBAR_EDGE_MARGIN, top);
      let height0 = pointerY - top;
      const maxHeight = toolbarMaxHeightForResize(top);
      if (height0 > maxHeight) {
        height0 = maxHeight;
        top = pointerY - height0;
      }
      if (height0 < TOOLBAR_MIN_HEIGHT) {
        height0 = TOOLBAR_MIN_HEIGHT;
        top = pointerY - height0;
      }
      toolbarPosition = { left, top };
      persistToolbarPosition(toolbarPosition);
      toolbarHeight = height0;
      resize.moved = true;
      resize.phase = 'vertical';
      resize.phaseX = pointerX;
      resize.phaseY = pointerY;
      resize.minY = pointerY;
      resize.maxY = pointerY;
      resize.minX = pointerX;
      if (wrap) {
        wrap.classList.add('vertical', 'floating');
        wrap.style.left = `${left}px`;
        wrap.style.top = `${top}px`;
        wrap.style.width = '';
        wrap.style.height = `${height0}px`;
        toolbarNode?.classList.add('vertical');
      }
      applyToolbarOrientation('vertical');
      return;
    }
    if (!resize.moved && Math.abs(dx) < 3) return;
    resize.moved = true;
    const left = toolbarPosition?.left ?? rect?.left ?? 0;
    const width = clampToolbarWidth(
      event.clientX - left,
      toolbarMaxWidthForResize(),
    );
    if (width === toolbarWidth) return;
    toolbarWidth = width;
    toolbarOverflowOpen = false;
    toolbarOverflowAnchor = null;
    if (wrap) wrap.style.width = `${width}px`;
    publish();
  }
  function endToolbarResize(event: ReactPointerEvent<HTMLElement>): void {
    const resize = toolbarResize;
    if (!resize || resize.pointerId !== event.pointerId) return;
    toolbarResize = null;
    releaseToolbarPointer(event);
    if (!resize.moved) return;
    if (toolbarWidth !== null) persistToolbarWidth(toolbarWidth);
    if (toolbarHeight !== null) persistToolbarHeight(toolbarHeight);
    publish();
  }
  function resetToolbarWidth(): void {
    toolbarResize = null;
    toolbarWidth = null;
    toolbarOverflowOpen = false;
    toolbarOverflowAnchor = null;
    persistToolbarWidth(null);
    publish();
  }
  function resetToolbarHeight(): void {
    toolbarResize = null;
    toolbarHeight = null;
    toolbarOverflowOpen = false;
    toolbarOverflowAnchor = null;
    persistToolbarHeight(null);
    publish();
  }
  function handleToolbarReset(): void {
    if (toolbarOrientation === 'vertical') {
      resetToolbarHeight();
    } else {
      resetToolbarWidth();
    }
  }
  function handleToolbarResizeKeydown(event: ReactKeyboardEvent<HTMLElement>): void {
    const step = event.shiftKey ? 48 : 16;
    const wrap = toolbarWrapEl;
    if (!wrap) return;
    if (toolbarOrientation === 'vertical') {
      let delta = 0;
      if (event.key === 'ArrowUp') delta = -step;
      else if (event.key === 'ArrowDown') delta = step;
      else return;
      event.preventDefault();
      const rect = wrap.getBoundingClientRect();
      const top = toolbarPosition?.top ?? rect.top;
      const maxHeight = toolbarMaxHeightForResize(top);
      const height = clampToolbarHeight((toolbarHeight ?? rect.height) + delta, maxHeight);
      if (height === toolbarHeight) return;
      toolbarHeight = height;
      toolbarOverflowOpen = false;
      toolbarOverflowAnchor = null;
      persistToolbarHeight(height);
      publish();
      return;
    }
    let delta = 0;
    if (event.key === 'ArrowLeft') delta = -step;
    else if (event.key === 'ArrowRight') delta = step;
    else return;
    event.preventDefault();
    const rect = wrap.getBoundingClientRect();
    const maxWidth = toolbarMaxWidthForResize();
    const width = clampToolbarWidth((toolbarWidth ?? rect.width) + delta, maxWidth);
    if (width === toolbarWidth) return;
    toolbarWidth = width;
    toolbarOverflowOpen = false;
    toolbarOverflowAnchor = null;
    persistToolbarWidth(width);
    publish();
  }
  function handleToolbarHandleKeydown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
    const step = event.shiftKey ? 32 : 8;
    let dx = 0;
    let dy = 0;
    if (event.key === 'ArrowLeft') dx = -step;
    else if (event.key === 'ArrowRight') dx = step;
    else if (event.key === 'ArrowUp') dy = -step;
    else if (event.key === 'ArrowDown') dy = step;
    else return;
    const wrap = toolbarWrapEl;
    if (!wrap) return;
    event.preventDefault();
    const rect = wrap.getBoundingClientRect();
    const base = toolbarPosition ?? { left: rect.left, top: rect.top };
    const next = clampToolbarPoint(
      { left: base.left + dx, top: base.top + dy },
      rect.width,
      rect.height,
    );
    if (
      toolbarPosition &&
      toolbarPosition.left === next.left &&
      toolbarPosition.top === next.top
    ) {
      return;
    }
    toolbarPosition = next;
    persistToolbarPosition(next);
    publish();
  }

  function observeToolbarTargets(): void {
    if (!toolbarObserver) return;
    toolbarObserver.disconnect();
    if (rootEl) toolbarObserver.observe(rootEl);
    if (toolbarSlotEl) toolbarObserver.observe(toolbarSlotEl);
    observedToolbarSlot = toolbarSlotEl;
  }

  function toolbarAvailableLength(): number {
    return toolbarAvailableLengthFor({
      orientation: toolbarOrientation,
      height: toolbarHeight,
      position: toolbarPosition,
      width: toolbarWidth,
      hostBounds: toolbarHostBounds,
      dockedWidth: renderDockedToolbarWidth,
    });
  }
  let linkRequest: { config: ResolvedPromptConfig; resolve: (values: string[] | null) => void } | null = null;
  function askPrompt(config: PromptDialogConfig): Promise<string[] | null> {
    return new Promise((resolve) => {
      linkRequest = { config: resolvePromptConfig(config), resolve };
      publish();
    });
  }

  function settlePrompt(values: string[] | null): void {
    const request = linkRequest;
    linkRequest = null;
    request?.resolve(values);
    publish();
  }
  let currentResolveAssetUrl = resolveAssetUrl;
  const localAssetResolver = dbPath
    ? createAssetResolver(dbPath, noteDir)
    : (href: string | null | undefined) => href?.trim() || null;
  // Read the resolver from the latest props on every call: the browser shell
  // only supplies it once the attachment server info arrives, and media node
  // views re-resolve through this function when they retry.
  const assetResolver = (href: string | null | undefined): string | null =>
    currentResolveAssetUrl ? currentResolveAssetUrl(href) : localAssetResolver(href);
  function showNotice(next: ImportNotice | null): void {
    if (!next) return;
    showToast(next.message, next.severity === 'error' ? 'error' : 'success');
  }

  function attachmentTarget(): AttachmentTarget | null {
    const path = dbPath?.trim() ?? '';
    if (path.length === 0) return null;
    if (noteId === undefined || noteId === null || !Number.isFinite(noteId)) return null;
    return { dbPath: path, noteId };
  }

  async function runFiles(files: ArrayLike<AttachmentFile>): Promise<void> {
    await runAttachmentFiles(view, files, attachmentTarget, showNotice);
  }

  async function runPaths(paths: readonly string[]): Promise<void> {
    await runAttachmentPaths(view, paths, attachmentTarget, showNotice);
  }

  /** True when the selection sits inside a code block or inline code mark. */
  function selectionInCode(state: EditorState): boolean {
    const { $from } = state.selection;
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      if ($from.node(depth).type.name === 'code_block') return true;
    }
    return editorSchema.marks.code.isInSet($from.marks()) != null;
  }

  /** Single plain-text URL (http/https/mailto) -> link mark transaction. */
  function autoLinkPaste(editorView: EditorView, raw: string): boolean {
    const url = raw.trim();
    if (!/^(?:https?:\/\/|mailto:)[^\s]+$/i.test(url)) return false;
    const state = editorView.state;
    if (selectionInCode(state)) return false;
    const { from, to, empty } = state.selection;
    const tr = state.tr;
    let start = from;
    let end = to;
    if (empty) {
      tr.insertText(url, from, to);
      end = from + url.length;
    }
    tr.addMark(start, end, editorSchema.marks.link.create({ href: url }));
    tr.setSelection(TextSelection.create(tr.doc, end));
    editorView.dispatch(tr);
    return true;
  }

  function handlePaste(editorView: EditorView, event: ClipboardEvent): boolean {
    const intent = pasteIntent(event.clipboardData);
    // Some clipboard sources fill only `items`, not `files`; fall back to the
    // file items so a screenshot paste is still imported.
    const files = intent.handled ? intent.files : clipboardFiles(event.clipboardData);
    if (files.length > 0) {
      event.preventDefault();
      void runFiles(files);
      return true;
    }
    if (isReadonly()) return false;
    const plain = event.clipboardData?.getData('text/plain') ?? '';
    const html = event.clipboardData?.getData('text/html') ?? '';
    if (plain.length === 0 || selectionInCode(editorView.state)) return false;
    // A pasted bare URL becomes a real link (selected text gets the link mark,
    // a collapsed caret inserts the URL as linked text).
    if (html.trim().length === 0 && autoLinkPaste(editorView, plain)) {
      event.preventDefault();
      return true;
    }
    // Markdown source text converts into rich blocks; rich HTML keeps taking
    // the normal clipboard parser path.
    if (html.trim().length === 0) {
      const blocks = markdownBlocksFromText(plain);
      if (blocks) {
        const tr = insertMarkdownBlocks(editorView.state, blocks);
        if (tr) {
          event.preventDefault();
          editorView.dispatch(tr);
          return true;
        }
      }
    }
    return false;
  }

  function handleDrop(editorView: EditorView, event: DragEvent): boolean {
    // DOM drag events report CSS pixels, so no device-ratio conversion here.
    const intent = dropIntent(event.dataTransfer, { x: event.clientX, y: event.clientY });
    if (!intent.handled) return false;
    event.preventDefault();
    if (intent.point) placeCaretAt(editorView, intent.point.x, intent.point.y);
    void runFiles(intent.files);
    return true;
  }

  function pickAttachment(): void {
    fileInput?.click();
  }

  function exec(command: Command): void {
    const v = view;
    if (!v) return;
    command(v.state, (tr) => v.dispatch(tr), v);
    v.focus();
  }

  function refresh(state: EditorState): void {
    active = computeActiveState(state);
    refreshFloating();
    if (find.open) {
      const found = findStateOf(state);
      find.total = found.matches.length;
      find.activeIndex = found.activeIndex;
    }
    publish();
  }

  /**
   * Whether the smooth typing-caret overlay may show right now: the editor
   * has DOM focus (and the window/document is focused & visible), the
   * session is editable, no IME composition is active and the find bar is not
   * taking over the caret. Collapsed-selection checks live in `typeMotion`.
   */
  function typeCaretAllowed(): boolean {
    const v = view;
    if (!v || isReadonly()) return false;
    if (v.composing) return false;
    if (find.open) return false;
    if (typeof document !== 'undefined') {
      if (document.visibilityState === 'hidden') return false;
      if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false;
    }
    try {
      return v.hasFocus();
    } catch {
      return false;
    }
  }

  /** Re-measure the typing caret after any selection / focus change. */
  function syncTypeCaret(options: { animate?: boolean } = {}): void {
    typeMotion?.sync(options);
  }


  /* ------------------------------------------------------------------------ */
  /* Find / replace                                                             */
  /* ------------------------------------------------------------------------ */

  function syncFindFromView(): void {
    const v = view;
    if (!v) return;
    const state = findStateOf(v.state);
    find.total = state.matches.length;
    find.activeIndex = state.activeIndex;
  }

  /**
   * Drive the find feedback for the active match currently in the view:
   * eased scroll, flying caret and landing pulse all happen inside the
   * motion controller (WAAPI / rAF), never through React state.
   */
  function notifyFindMotion(options: { scroll?: boolean; pulse?: boolean } = {}): void {
    const v = view;
    if (!v || !findMotion) return;
    const state = findStateOf(v.state);
    const active = state.matches[state.activeIndex] ?? null;
    // The target block may be far outside the viewport and skipped by
    // content-visibility: force its real layout before measuring/scrolling.
    if (active) revealBlockAtPos(v, active.from, 1400);
    findMotion.notify({ active, scroll: options.scroll === true, pulse: options.pulse === true });
  }

  function openFind(mode: 'find' | 'replace'): void {
    const v = view;
    if (!v || isReadonly()) return;
    closeBlockMenu();
    closeContextMenu();
    find.open = true;
    find.mode = mode;
    find.focusSeq += 1;
    if (find.query.length > 0) {
      const state = updateFindState(v, {
        query: find.query,
        caseSensitive: find.caseSensitive,
      });
      find.total = state.matches.length;
      find.activeIndex = state.activeIndex;
      notifyFindMotion({ scroll: state.matches.length > 0, pulse: state.matches.length > 0 });
    } else {
      if (find.total !== 0 || find.activeIndex !== 0) {
        find.total = 0;
        find.activeIndex = 0;
        clearFindState(v);
      }
      notifyFindMotion();
    }
    syncTypeCaret();
    publish();
  }

  function closeFind(refocusEditor = true): void {
    if (!find.open) return;
    const v = view;
    find.open = false;
    find.query = '';
    find.replacement = '';
    find.activeIndex = 0;
    find.total = 0;
    findMotion?.clear();
    if (v) clearFindState(v);
    publish();
    if (refocusEditor) v?.focus();
    // The find caret is gone: hand the caret back to the editor.
    typeMotion?.reset();
    syncTypeCaret();
  }

  /** Expand / collapse the replace row from the visible toggle button. */
  function toggleFindReplace(): void {
    if (!find.open) return;
    find.mode = find.mode === 'replace' ? 'find' : 'replace';
    publish();
  }

  function setFindQuery(query: string): void {
    find.query = query;
    const v = view;
    if (v) {
      const state = updateFindState(v, { query, caseSensitive: find.caseSensitive });
      find.total = state.matches.length;
      find.activeIndex = state.activeIndex;
      const hasMatch = state.matches.length > 0;
      notifyFindMotion({ scroll: hasMatch, pulse: hasMatch });
    }
    publish();
  }

  function setFindReplacement(replacement: string): void {
    find.replacement = replacement;
    publish();
  }

  function toggleFindCase(): void {
    find.caseSensitive = !find.caseSensitive;
    const v = view;
    if (v) {
      const state = updateFindState(v, { caseSensitive: find.caseSensitive });
      find.total = state.matches.length;
      find.activeIndex = state.activeIndex;
      const hasMatch = state.matches.length > 0;
      notifyFindMotion({ scroll: hasMatch, pulse: hasMatch });
    }
    publish();
  }

  function stepFind(delta: 1 | -1): void {
    const v = view;
    if (!v) return;
    const state = stepFindMatch(v, delta);
    find.total = state.matches.length;
    find.activeIndex = state.activeIndex;
    notifyFindMotion({ scroll: true, pulse: true });
    publish();
  }

  function replaceFindOne(): void {
    const v = view;
    if (!v) return;
    replaceCurrentMatch(v, find.replacement);
    syncFindFromView();
    notifyFindMotion({ scroll: true, pulse: true });
    publish();
  }

  function replaceFindAll(): number {
    const v = view;
    if (!v) return 0;
    const count = replaceAllMatches(v, find.replacement);
    syncFindFromView();
    notifyFindMotion({ scroll: count > 0, pulse: false });
    if (count > 0) showToast(`已替换 ${count} 处`, 'success');
    publish();
    return count;
  }

  /* ------------------------------------------------------------------------ */
  /* Block gutter handle + menu                                                 */
  /* ------------------------------------------------------------------------ */

  function openBlockMenu(blockPos: number, anchor: DOMRect): void {
    closeContextMenu();
    closeToolbarOverflow();
    blockMenu = { blockPos, anchor };
    blockHandleController?.setMenuOpen(true);
    publish();
  }

  /** Left-click / Enter on the handle: select the whole block's content. */
  function selectBlockFromHandle(blockPos: number): void {
    const v = view;
    if (!v || isReadonly()) return;
    const tr = blockSelectionTransaction(v.state, blockPos);
    if (!tr) return;
    v.dispatch(tr);
    v.focus();
  }

  /** Right-click / context-menu key on the handle: highlight + open the block menu. */
  function openBlockMenuFromHandle(blockPos: number, anchor: DOMRect): void {
    const v = view;
    if (!v || isReadonly() || blockMenu !== null) return;
    v.dispatch(setSelectedBlock(v.state.tr, blockPos));
    openBlockMenu(blockPos, anchor);
  }

  function handleBlockHandleContextMenu(event: ReactMouseEvent<HTMLButtonElement>): void {
    event.preventDefault();
    event.stopPropagation();
    openBlockMenuFromHandle(
      blockHandleSnapshot.blockPos,
      event.currentTarget.getBoundingClientRect(),
    );
  }

  function handleBlockHandleKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
    const blockPos = blockHandleSnapshot.blockPos;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      selectBlockFromHandle(blockPos);
    } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      openBlockMenuFromHandle(blockPos, event.currentTarget.getBoundingClientRect());
    }
  }

  function closeBlockMenu(): void {
    if (blockMenu === null) return;
    blockMenu = null;
    blockHandleController?.setMenuOpen(false);
    const v = view;
    if (v && selectedBlockPos(v.state) !== null) {
      v.dispatch(clearSelectedBlock(v.state.tr));
    }
    publish();
  }

  function runBlockMenuAction(action: BlockMenuAction, blockPos: number): void {
    const v = view;
    blockMenu = null;
    blockHandleController?.setMenuOpen(false);
    if (!v || isReadonly()) {
      publish();
      return;
    }
    const state = v.state;
    let tr: Transaction | null = null;
    switch (action.kind) {
      case 'convert':
        tr = convertBlockAt(state, blockPos, action.target);
        break;
      case 'move':
        tr = moveBlock(state, blockPos, action.direction);
        break;
      case 'duplicate':
        tr = duplicateBlockAt(state, blockPos);
        break;
      case 'delete':
        tr = deleteBlockAt(state, blockPos);
        break;
      case 'insert':
        tr = insertParagraphAt(state, blockPos, action.where);
        break;
      case 'copy-link':
      case 'copy-embed': {
        const block = topBlockAt(state.doc, blockPos);
        const anchor = blockAnchorAt(state.doc, blockPos);
        const text =
          action.kind === 'copy-link'
            ? buildBlockLink(currentNoteTitle, block?.node, anchor)
            : buildBlockEmbed(currentNoteTitle, block?.node, anchor);
        void copyTextToClipboard(text).then((ok) => {
          if (ok) {
            showToast(
              action.kind === 'copy-link' ? `已复制块链接：${text}` : `已复制嵌入：${text}`,
              'success',
            );
          } else {
            showToast('复制失败，请检查剪贴板权限', 'error');
          }
        });
        break;
      }
    }
    if (tr) v.dispatch(tr);
    if (selectedBlockPos(v.state) !== null) v.dispatch(clearSelectedBlock(v.state.tr));
    v.focus();
    publish();
  }

  /* ------------------------------------------------------------------------ */
  /* Selection floating toolbar (N95)                                          */
  /* ------------------------------------------------------------------------ */

  function hideFloatBar(): void {
    if (!floatBar.visible) return;
    floatBar = { visible: false, left: 0, top: 0, active: {}, disabled: {} };
    publish();
  }

  /**
   * Recompute the floating toolbar from the current selection.
   *
   * Called after every transaction and scroll: the bar follows the selection,
   * shows the active inline marks, and disappears when there is no text
   * selection or no layout to anchor against. Cross-block selections keep the
   * bar for inline marks, but their link button is disabled: turning a
   * multi-paragraph selection into a single link would replace the whole range
   * with one text run and destroy the block structure.
   */
  function refreshFloating(): void {
    const v = view;
    if (!v) {
      hideFloatBar();
      return;
    }
    const state = v.state;
    if (ctxMenu !== null || !floatingToolbarVisible(state)) {
      hideFloatBar();
      return;
    }
    const anchor: { left: number; top: number } = floatingToolbarAnchor(
      v,
      state.selection.from,
      state.selection.to,
    ) ?? { left: 8, top: 0 };
    floatBar = floatingBarForSelection(state, anchor);
  }

  /** Run one floating-toolbar command against the current selection. */
  function floatCommand(id: FloatingCommandId): void {
    runFloatingCommand(id, { exec, runLink: () => void runLink() });
    refreshFloating();
  }

  /** Esc closes transient popups without disturbing the document. */
  function onWindowKeydown(event: KeyboardEvent): void {
    // The context menu owns every key while it is open (Escape closes it).
    if (ctxMenu !== null) return;
    if (find.open && event.key === 'Escape') {
      event.preventDefault();
      closeFind();
      return;
    }
    if (floatBar.visible && event.key === 'Escape') {
      hideFloatBar();
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Custom right-click menu                                                  */
  /* ------------------------------------------------------------------------ */

  /** Shared readonly predicate: a read-only collab share never edits. */
  function isReadonly(): boolean {
    return !!collabSession && collabSession.role === 'read';
  }

  /** Close the menu; optionally return focus to the editor and restore the floating bar. */
  function closeContextMenu(options: { focusEditor?: boolean } = {}): void {
    if (ctxMenu === null) return;
    ctxMenu = null;
    refreshFloating();
    publish();
    if (options.focusEditor) view?.focus();
  }

  /**
   * Right-click inside the rich-text surface: suppress the native menu and
   * open the custom editor menu at the pointer.
   *
   * Read-only shares keep the native browser menu (we do not take over right
   * clicks when the user cannot edit).
   */
  function handleContextMenu(editorView: EditorView, event: MouseEvent): boolean {
    if (isReadonly()) return false;
    event.preventDefault();
    const x = Number.isFinite(event.clientX) ? event.clientX : 0;
    const y = Number.isFinite(event.clientY) ? event.clientY : 0;

    // Opening the context menu dismisses the other transient popups/cards.
    if (toolbarOverflowOpen) {
      toolbarOverflowOpen = false;
      toolbarOverflowAnchor = null;
    }
    if (alignPopoverAnchor) {
      alignPopoverAnchor = null;
      alignPopoverTrigger = null;
      publish();
    }
    if (linkMenu.open) linkController?.close();
    if (tagMenu.open) tagController?.close();
    if (slashMenu.open) slashController?.close();
    cancelHoverOpen();
    cancelHoverMoveTrailing();
    if (hover !== null || hoverTimer !== undefined || hoverKey !== null) {
      cancelHoverClose();
      hover = null;
      hoverKey = null;
      hoverEditing = false;
      hoverCardHovered = false;
      hoverToken += 1;
    }

    // Resolve the right-click point: inside a non-empty selection keep the
    // selection (inline commands act on the selected range); otherwise move
    // the caret to the clicked position so block commands target that block.
    let coords: { pos: number; inside: number } | null = null;
    try {
      coords = editorView.posAtCoords({ left: x, top: y });
    } catch {
      coords = null;
    }
    const selection = editorView.state.selection;
    const insideSelection =
      !selection.empty &&
      coords !== null &&
      coords.pos >= selection.from &&
      coords.pos <= selection.to;
    if (!insideSelection && coords !== null && Number.isFinite(coords.pos)) {
      const limit = editorView.state.doc.content.size;
      const clamped = Math.max(0, Math.min(limit, Math.trunc(coords.pos)));
      try {
        const next = TextSelection.near(editorView.state.doc.resolve(clamped));
        editorView.dispatch(editorView.state.tr.setSelection(next));
      } catch {
        // Out-of-range coordinates: keep the selection and still open the menu.
      }
    }

    // A right-click in the empty padding of a tall cell can make posAtCoords
    // snap to a neighbouring cell's text line (or outside the table). When the
    // pointer is over a cell element, make sure the selection lands in THAT
    // cell so the table groups and commands target what the user pointed at.
    if (!insideSelection && event.target instanceof Element) {
      const cellEl = event.target.closest('td,th');
      if (cellEl && editorView.dom.contains(cellEl)) {
        try {
          const domPos = editorView.posAtDOM(cellEl, 0);
          const cellStartAt = (pos: number): number | null => {
            const limit = editorView.state.doc.content.size;
            const $p = editorView.state.doc.resolve(Math.max(0, Math.min(limit, pos)));
            for (let depth = $p.depth; depth >= 1; depth -= 1) {
              const name = $p.node(depth).type.name;
              if (name === 'table_cell' || name === 'table_header') return $p.before(depth);
            }
            return null;
          };
          const targetStart = cellStartAt(domPos);
          const currentStart = cellStartAt(editorView.state.selection.from);
          if (targetStart !== null && targetStart !== currentStart) {
            const next = TextSelection.near(editorView.state.doc.resolve(domPos));
            if (cellStartAt(next.from) === targetStart) {
              editorView.dispatch(editorView.state.tr.setSelection(next));
            }
          }
        } catch {
          // Keep the resolved selection when the DOM mapping is unavailable.
        }
      }
    }

    // The selection floating toolbar must not overlap the menu; the refresh
    // helper also keeps it hidden while `ctxMenu` is set.
    hideFloatBar();

    const state = editorView.state;
    const calloutType =
      calloutTypeAtSelection(state) ??
      (coords ? calloutTypeAtPosition(state, coords.pos) : null);
    ctxMenuToken += 1;
    ctxMenu = {
      x,
      y,
      token: ctxMenuToken,
      groups: buildEditorContextMenu(
        active,
        contextMenuDisabledForSelection(state),
        {
          inTable: findTableContext(state) !== null,
          calloutType,
          inLink: linkAtSelection(state, editorSchema) !== null,
        },
      ),
    };
    publish();
    return true;
  }

  /** Copy/cut the current selection from the context menu. */
  function runClipboardCommand(command: 'copy' | 'cut'): void {
    const v = view;
    if (!v) return;
    void copySelectionToClipboard(v, command).then((ok) => {
      if (ok) return;
      showToast(
        command === 'copy' ? '复制失败，请检查剪贴板权限' : '剪切失败，请检查剪贴板权限',
        'error',
      );
    });
  }

  /** Paste the system clipboard through the editor's normal paste pipeline. */
  function pasteClipboard(): void {
    const v = view;
    if (!v) return;
    void pasteFromSystemClipboard(v).then((outcome) => {
      if (outcome === 'unavailable') {
        showToast('无法读取剪贴板，请按 Ctrl+V 粘贴', 'error');
      }
    });
  }

  /** Run one command from the context menu, then close it and refocus. */
  function runContextCommand(id: EditorContextMenuCommand): void {
    const v = view;
    // Refocus the editor before the command runs: `exec` focuses anyway, and
    // for the link prompt this leaves the Dialog with the editor as its
    // previous-focus target so cancelling returns the caret there.
    closeContextMenu({ focusEditor: true });
    if (!v) return;
    runContextMenuCommand(id, {
      exec,
      runLink: () => void runLink(),
      editLink: () => void editLink(),
      pickAttachment,
      copy: () => runClipboardCommand('copy'),
      cut: () => runClipboardCommand('cut'),
      paste: pasteClipboard,
    });
  }

  async function runLink(): Promise<void> {
    const v = view;
    if (!v) return;
    // Guard the keyboard shortcut too: wrapping a multi-paragraph selection in
    // one link would replace its paragraphs with a single text run.
    if (!v.state.selection.empty && !v.state.selection.$from.sameParent(v.state.selection.$to)) {
      return;
    }
    if (isSelectionInLink(v.state, editorSchema)) {
      exec(removeLink(editorSchema));
      return;
    }
    const { from, to, empty } = v.state.selection;
    const selectedText = empty ? '' : v.state.doc.textBetween(from, to, ' ');
    const values = await askPrompt({
      title: '插入链接',
      label: '链接地址',
      initialValue: 'https://',
      placeholder: 'https://example.com',
      confirmLabel: '插入',
      fields: [
        {
          label: '显示文字',
          initialValue: selectedText,
          placeholder: '留空则使用链接地址',
          optional: true,
        },
      ],
    });
    if (values === null) return;
    const href = (values[0] ?? '').trim();
    if (href.length === 0) return;
    const text = (values[1] ?? '').trim() || href;
    insertLinkIntoView(view, href, text);
  }

  /** Edit the link under the caret/selection: address and display text. */
  async function editLink(): Promise<void> {
    const v = view;
    if (!v) return;
    const current = linkAtSelection(v.state, editorSchema);
    if (!current) return;
    const values = await askPrompt({
      title: '编辑链接',
      label: '链接地址',
      initialValue: current.href || 'https://',
      placeholder: 'https://example.com',
      confirmLabel: '保存',
      fields: [
        {
          label: '显示文字',
          initialValue: current.text,
          placeholder: '留空则使用链接地址',
          optional: true,
        },
      ],
    });
    if (values === null) return;
    const href = (values[0] ?? '').trim();
    if (href.length === 0) return;
    const target = view;
    if (!target) return;
    const text = (values[1] ?? '').trim() || current.text || href;
    const linkMark = editorSchema.marks.link.create({ href, title: current.title });
    const tr = target.state.tr;
    const textNode = editorSchema.text(text, [linkMark]);
    const limit = target.state.doc.content.size;
    const from = Math.max(0, Math.min(limit, current.from));
    const to = Math.max(from, Math.min(limit, current.to));
    tr.replaceWith(from, to, textNode);
    tr.setSelection(TextSelection.create(tr.doc, from, Math.min(tr.doc.content.size, from + text.length)));
    target.dispatch(tr);
    target.focus();
  }

  /* ------------------------------------------------------------------------ */
  /* Wiki-link hover preview (N76)                                            */
  /* ------------------------------------------------------------------------ */

  function cancelHoverOpen(): void {
    if (hoverTimer !== undefined) {
      clearTimeout(hoverTimer);
      hoverTimer = undefined;
    }
  }

  function cancelHoverClose(): void {
    if (hoverCloseTimer !== undefined) {
      clearTimeout(hoverCloseTimer);
      hoverCloseTimer = undefined;
    }
  }

  function cancelHoverMoveTrailing(): void {
    if (hoverMoveTrailing !== undefined) {
      clearTimeout(hoverMoveTrailing);
      hoverMoveTrailing = undefined;
    }
  }

  /**
   * Close the card after a grace period (the card itself can cancel it).
   *
   * A miss starts the countdown once. Further misses while it runs must not
   * re-arm it: the pointer moving off a link and continuing to move within the
   * paragraph would otherwise postpone the close indefinitely.
   */
  function scheduleHoverClose(delay = HOVER_CLOSE_DELAY): void {
    // An open inline URL editor owns the card until it settles.
    if (hoverEditing) return;
    // A pending dwell can no longer open the card once the pointer has left.
    cancelHoverOpen();
    // Invalidate a pending "open" so a slow lookup cannot show a stale card.
    hoverToken += 1;
    if (hoverCloseTimer !== undefined) return;
    hoverCloseTimer = setTimeout(() => {
      hoverCloseTimer = undefined;
      hover = null;
      hoverEditing = false;
      hoverCardHovered = false;
      publish();
      hoverKey = null;
    }, delay);
  }

  function keepHoverOpen(): void {
    cancelHoverClose();
  }

  /**
   * Toggle the URL card's inline-editing hold. While editing, close timers,
   * hit-tests and scroll dismissal must leave the card (and its input) alone.
   */
  function setHoverEditing(editing: boolean): void {
    hoverEditing = editing;
    if (editing) {
      cancelHoverOpen();
      cancelHoverClose();
      return;
    }
    if (hover !== null && !hoverCardHovered) {
      scheduleHoverClose();
    }
  }

  /** Dismiss the hover card and clear every bit of hover state. */
  function dismissHover(): void {
    cancelHoverOpen();
    cancelHoverMoveTrailing();
    cancelHoverClose();
    hover = null;
    hoverKey = null;
    hoverEditing = false;
    hoverCardHovered = false;
    hoverToken += 1;
  }

  /**
   * Revalidate an open URL card against the current document. Resyncs its URL
   * and range when the same link is still there; closes it when the link is
   * gone, or when the destination changed while the inline editor is open.
   */
  function applyUrlHoverRange(next: EditorState, hit: ExternalLinkHit | null): void {
    if (hover === null || hover.kind !== 'url') return;
    const run = hit ? externalLinkRunAtRange(next, hit.from, hit.to) : null;
    if (!run) {
      dismissHover();
      return;
    }
    const urlChanged = run.url !== hover.url;
    if (urlChanged && hoverEditing) {
      dismissHover();
      return;
    }
    if (urlChanged || run.from !== hover.from || run.to !== hover.to) {
      hover = { ...hover, url: run.url, from: run.from, to: run.to };
      hoverKey = `url:${run.from}:${run.to}:${run.url}`;
    }
  }

  /** Revalidate an open URL card after a local document transaction. */
  function syncUrlHoverAfterTransaction(
    next: EditorState,
    mapPos: (pos: number, assoc: number) => number,
  ): void {
    if (hover === null || hover.kind !== 'url' || hoverSaveInFlight) return;
    applyUrlHoverRange(next, {
      url: hover.url,
      from: mapPos(hover.from, 1),
      to: mapPos(hover.to, -1),
    });
  }

  /** Arm the 300 ms dwell timer for a link under the pointer. */
  function armHover(target: HoverHit): void {
    const key = target.key;
    const sameLink = hoverKey === key;
    cancelHoverClose();
    // Moving inside the same link must neither restart the dwell timer nor
    // replace the card that is already showing.
    if (sameLink && (hover !== null || hoverTimer !== undefined)) {
      return;
    }
    cancelHoverOpen();
    // Switching links (or arming a fresh one after a close) drops the old card
    // immediately, so it cannot linger while the new link's dwell runs.
    if (!sameLink) {
      hover = null;
      hoverEditing = false;
      hoverCardHovered = false;
      publish();
      hoverKey = null;
    }
    const token = ++hoverToken;
    hoverKey = key;
    hoverTimer = setTimeout(() => {
      hoverTimer = undefined;
      if (target.kind === 'note') void showHover(target.hit, token);
      else showUrlHover(target.hit, token);
    }, HOVER_OPEN_DELAY);
  }

  function armWikiHover(hit: WikiLinkHit): void {
    armHover({
      kind: 'note',
      hit,
      key: `note:${hit.from}:${hit.title}:${hit.heading ?? ''}:${hit.block ?? ''}`,
    });
  }

  function armUrlHover(hit: ExternalLinkHit): void {
    armHover({ kind: 'url', hit, key: `url:${hit.from}:${hit.to}:${hit.url}` });
  }

  /**
   * Whether the pointer is still over the link `hit` describes.
   *
   * Used right before showing a card: between arming the dwell and the lookup
   * resolving, the pointer may have moved (or the surface scrolled), and a card
   * for an abandoned link must not pop.
   */
  function pointerStillOnLink(hit: WikiLinkHit): boolean {
    const v = view;
    const kit = linkKit;
    if (!v || !kit) return true;
    try {
      const coords = v.posAtCoords({ left: lastPointer.x, top: lastPointer.y });
      if (!coords || coords.inside < 0) return false;
      const current = kit.wikiLinkAt(v.state, coords.pos);
      return (
        current !== null &&
        current.from === hit.from &&
        current.title === hit.title &&
        (current.heading ?? null) === (hit.heading ?? null) &&
        (current.block ?? null) === (hit.block ?? null)
      );
    } catch {
      // No layout (jsdom) — trust the armed hit.
      return true;
    }
  }

  /** Whether the pointer is still over the external link `hit` describes. */
  function pointerStillOnUrl(hit: ExternalLinkHit): boolean {
    const v = view;
    if (!v) return true;
    try {
      const coords = v.posAtCoords({ left: lastPointer.x, top: lastPointer.y });
      if (!coords || coords.inside < 0) return false;
      const current = externalLinkAt(v.state, coords.pos);
      return current !== null && current.url === hit.url;
    } catch {
      // No layout (jsdom) — trust the armed hit.
      return true;
    }
  }

  async function showHover(hit: WikiLinkHit, token: number): Promise<void> {
    const v = view;
    const controller = linkController;
    if (!v || !controller || !dbPath) return;
    const noteId = await controller.resolveTitle(hit.title);
    if (token !== hoverToken) return;
    // Re-check the pointer after the async lookup: a throttled trailing miss
    // may only be processed later, and a card for a left link is wrong.
    if (!pointerStillOnLink(hit)) return;
    let left = lastPointer.x;
    let top = lastPointer.y + 16;
    let anchorTop: number | null = null;
    try {
      const start = v.coordsAtPos(hit.from);
      const end = v.coordsAtPos(hit.to);
      left = Math.min(start.left, end.left);
      top = Math.max(start.bottom, end.bottom) + 6;
      anchorTop = Math.min(start.top, end.top);
    } catch {
      // No layout (jsdom): fall back to the pointer position.
    }
    if (noteId === null) {
      hover = {
        kind: 'note-missing',
        title: hit.title,
        heading: hit.heading,
        block: hit.block,
        left,
        top,
        anchorTop,
      };
      hoverEditing = false;
      hoverCardHovered = false;
      publish();
      return;
    }
    let card = HoverPreview;
    if (!card) {
      try {
        card = (await import('../links/NoteHoverPreview')).default;
      } catch {
        return;
      }
    }
    if (token !== hoverToken) return;
    HoverPreview = card;
    hover = {
      kind: 'note',
      noteId,
      heading: hit.heading,
      block: hit.block,
      left,
      top,
      anchorTop,
    };
    hoverEditing = false;
    hoverCardHovered = false;
    publish();
  }

  /** Show the URL card below the external link (flipping above if needed). */
  function showUrlHover(hit: ExternalLinkHit, token: number): void {
    const v = view;
    if (!v || token !== hoverToken) return;
    if (!pointerStillOnUrl(hit)) return;
    const { left, top, above } = placeUrlHoverCard(v, hit, lastPointer);
    hover = {
      kind: 'url',
      id: ++hoverCardSeq,
      url: hit.url,
      from: hit.from,
      to: hit.to,
      left,
      top,
      above,
    };
    hoverEditing = false;
    hoverCardHovered = false;
    publish();
  }

  /**
   * Hit-test the pointer and arm / close the card accordingly.
   *
   * `posAtCoords().inside` is negative when the coordinates land on whitespace
   * outside the document content (the returned `pos` is only the nearest
   * position). Treating that as a hit would pop a card for a link merely near
   * the pointer, so it counts as a miss.
   */
  function hitTestHover(clientX: number, clientY: number): void {
    // The pointer is allowed to leave the link while its URL is being edited.
    if (hoverEditing) return;
    const v = view;
    if (!v) return;
    let coords: { pos: number; inside: number } | null = null;
    try {
      coords = v.posAtCoords({ left: clientX, top: clientY });
    } catch {
      // No layout engine (jsdom) — nothing to hover.
      return;
    }
    const pos = coords && coords.inside >= 0 ? coords.pos : null;
    // Wiki links stay plain text and keep priority for the note preview card.
    const wikiHit = pos !== null && linkKit ? linkKit.wikiLinkAt(v.state, pos) : null;
    if (wikiHit) {
      armWikiHover(wikiHit);
      return;
    }
    const urlHit = pos !== null ? externalLinkAt(v.state, pos) : null;
    if (urlHit) {
      armUrlHover(urlHit);
      return;
    }
    // Miss: start the close grace only when something is armed or showing, so
    // ordinary pointer movement around the document starts no timers at all.
    if (hover !== null || hoverTimer !== undefined || hoverKey !== null) {
      scheduleHoverClose();
    }
  }

  /**
   * Wiki links are plain text, not wrapped in an element, so `mouseover` only
   * fires when the pointer crosses a block boundary — moving horizontally
   * inside one paragraph produces none. The pointer is therefore hit-tested
   * from a throttled `mousemove` instead (no document/decoration changes).
   *
   * Leading call runs immediately; a move that arrives inside the throttle
   * window schedules a trailing call for the end of the window, so the final
   * position (typically the one that leaves a link) is never dropped.
   */
  function onSurfaceMouseMove(event: MouseEvent): void {
    lastPointer = { x: event.clientX, y: event.clientY };
    const now = Date.now();
    const elapsed = now - lastHitTestAt;
    if (elapsed < HOVER_MOVE_THROTTLE) {
      if (hoverMoveTrailing !== undefined) clearTimeout(hoverMoveTrailing);
      hoverMoveTrailing = setTimeout(() => {
        hoverMoveTrailing = undefined;
        lastHitTestAt = Date.now();
        hitTestHover(lastPointer.x, lastPointer.y);
      }, HOVER_MOVE_THROTTLE - elapsed);
      return;
    }
    lastHitTestAt = now;
    cancelHoverMoveTrailing();
    hitTestHover(event.clientX, event.clientY);
  }

  /** Leaving the surface (e.g. onto the card) starts the close grace. */
  function onSurfaceMouseLeave(event?: MouseEvent): void {
    // A trailing hit test would otherwise fire after the pointer is gone.
    cancelHoverMoveTrailing();
    // Moving from the surface onto the hover card must keep it open. In the
    // real browser React's card `mouseenter` fires *before* ProseMirror's
    // `mouseleave` handler; the card has already cancelled the close grace by
    // then, so re-arming it here would close the card under the pointer before
    // its button could be clicked. `relatedTarget` names the element entered.
    const next = event?.relatedTarget;
    if (next instanceof Element && next.closest('.znote-link-hover') !== null) return;
    if (hover !== null || hoverTimer !== undefined || hoverKey !== null) {
      scheduleHoverClose();
    }
  }

  let scrollCommitFrame: number | null = null;

  /** Deferred scroll work: one layout/React update per animation frame. */
  function commitSurfaceScroll(): void {
    // The overlay anchors to viewport coordinates, so a scroll moves every
    // remote caret and comment marker; repaint them with the surface.
    collabTick += 1;
    localSelectionOverlay?.scheduleRefresh(true);
    // The floating toolbar anchors to the selection, which scrolls with the
    // text; recompute its position (or hide it if it no longer applies).
    const hadFloating = floatBar.visible;
    refreshFloating();
    // Only re-render React when scroll actually changes React-visible state
    // (floating selection bar or remote collaborator cursors). Plain scrollbar
    // drags otherwise update DOM overlays only and stay off the React path.
    if (collabPresence.length > 0 || hadFloating || floatBar.visible) publish();
  }

  function flushDeferredPointerSelection(): void {
    if (!deferredPointerSelection) return;
    deferredPointerSelection = false;
    if (!view) return;
    refresh(view.state);
    localSelectionOverlay?.refresh();
  }

  function onSurfaceScroll(): void {
    // A scroll invalidates the menu's fixed anchor; dismiss it before the
    // floating bar is recomputed below.
    if (ctxMenu !== null) closeContextMenu();
    // Coalesce high-frequency scroll bursts (scrollbar drags) into one
    // animation frame instead of repainting overlays / re-rendering React for
    // every native scroll event.
    if (typeof requestAnimationFrame !== 'function') {
      commitSurfaceScroll();
    } else if (scrollCommitFrame === null) {
      scrollCommitFrame = requestAnimationFrame(() => {
        scrollCommitFrame = null;
        commitSurfaceScroll();
      });
    }
    // Cancel whatever is showing *or still pending*: a scroll under a waiting
    // pointer must not let a stale dwell pop a card, and the card's fixed
    // anchor is stale as soon as the surface scrolls. An open inline URL editor
    // keeps its card in place.
    if (hoverEditing) return;
    if (hover === null && hoverTimer === undefined && hoverKey === null) return;
    cancelHoverMoveTrailing();
    cancelHoverClose();
    cancelHoverOpen();
    hover = null;
    hoverKey = null;
    hoverEditing = false;
    hoverCardHovered = false;
    hoverToken += 1;
    // Hover cards are transient UI that must disappear immediately on scroll
    // (and their tests do not wait for the deferred scroll commit).
    publish();
  }

  function openHoverNote(): void {
    const target = hover;
    hover = null;
    hoverEditing = false;
    hoverCardHovered = false;
    publish();
    hoverKey = null;
    cancelHoverClose();
    if (target && target.kind === 'note') {
      onopenlink?.(target.noteId, { heading: target.heading, block: target.block });
    }
  }

  /** Arrow button on the external-link card: open in the system browser. */
  function openHoverUrl(url: string): void {
    hover = null;
    hoverEditing = false;
    hoverCardHovered = false;
    publish();
    hoverKey = null;
    cancelHoverOpen();
    cancelHoverClose();
    openUrl?.(url);
  }

  /**
   * Save an edited URL on the hovered external link through the normal
   * transaction path (onchange / autosave / collab), keeping the card open
   * with the new URL. Returns false when the link can no longer be updated.
   */
  function saveHoverUrl(nextUrl: string): boolean {
    const v = view;
    if (!v || isReadonly()) return false;
    if (hover === null || hover.kind !== 'url') return false;
    const { from, to, url: previousUrl } = hover;
    const tr = createExternalLinkHrefTransaction(v.state, from, to, previousUrl, nextUrl);
    if (!tr) return false;
    hoverSaveInFlight = true;
    try {
      v.dispatch(tr);
    } finally {
      hoverSaveInFlight = false;
    }
    hover = { ...hover, url: nextUrl };
    hoverKey = `url:${from}:${to}:${nextUrl}`;
    publish();
    return true;
  }

  /** Insert a completion picked with the mouse (mousedown keeps focus). */
  function pickLink(index: number): void {
    linkController?.accept(index);
  }

  /** Insert a `#tag` completion picked with the mouse. */
  function pickTag(index: number): void {
    tagController?.accept(index);
  }

  /** A click anywhere outside the popup dismisses it. */
  function onWindowPointerDown(event: PointerEvent): void {
    const target = event.target;
    const onBlockMenu =
      target instanceof Element &&
      (target.closest('.znote-block-menu') !== null ||
        target.closest('.znote-block-handle') !== null);
    if (!onBlockMenu && blockMenu !== null) closeBlockMenu();
    const inMenu =
      target instanceof Element &&
      (target.closest('.znote-link-menu') !== null ||
        target.closest('.znote-tag-menu') !== null ||
        target.closest('.znote-slash-menu') !== null ||
        target.closest('.znote-floating') !== null ||
        target.closest('.znote-context-menu') !== null ||
        onBlockMenu ||
        target.closest('.znote-find-bar') !== null);
    if (inMenu) return;
    if (linkMenu.open) linkController?.close();
    if (tagMenu.open) tagController?.close();
    if (slashMenu.open) slashController?.close();
    if (ctxMenu !== null) closeContextMenu();
  }

  /**
   * The toolbar groups for the current collaboration state. Rebuilt per render
   * so the comment tools appear/disappear with the session and their badge /
   * pressed state stay current while still participating in normal overflow
   * weight planning.
   */
  function currentToolbarGroups(): ToolbarGroup[] {
    return createToolbarGroups({
      exec,
      getActive: () => active,
      runLink: () => void runLink(),
      pickAttachment,
      openTableAlign: (anchor) => openTableAlignPopover(anchor),
      comments: collabSession && collabSession.supportsComments
        ? {
            canAdd: canComment(),
            panelOpen: collabPanelOpen,
            count: collabThreads.length,
            add: () => void addCommentAtSelection(),
            toggle: toggleCommentPanel,
          }
        : null,
    });
  }

  function onlinePeople(): string {
    // The editor meta row owns the online status: while a collaboration room
    // is open, show the summary even when nobody else is here ("仅你在线");
    // without a room the chip stays hidden.
    return collabSession ? presenceSummary(collabPresence) : '';
  }

  let lastPresenceRoster = '';
  function applyCollabSnapshot(session: CollabRoomSession): void {
    const snapshot: CollabSnapshot = session.snapshot;
    collabPresence = snapshot.presence.slice();
    collabThreads = snapshot.threads.slice();
    collabStateValue = snapshot.state;
    collabTick += 1;
    // Only tell the shell when the collaborator roster actually changed:
    // cursor/selection frames arrive continuously and must not re-render the
    // whole AppShell tree.
    const roster = collabPresence.map((person) => ({
      id: person.clientId,
      name: person.displayName || '用户 ' + person.clientId,
      color: person.color,
    }));
    const rosterKey = roster.map((person) => `${person.id}\u0001${person.name}\u0001${person.color}`).join('\u0002');
    if (rosterKey !== lastPresenceRoster) {
      lastPresenceRoster = rosterKey;
      onpresence?.(roster);
    }
    publish();
  }

  /**
   * Where a thread's marker sits in the body (N87).
   *
   * The anchor is the ProseMirror position captured when the thread was
   * created; the session remaps every anchor through each local edit mapping
   * and through the text remap after a remote fold-in, so the marker follows
   * its sentence. A resolved thread keeps no marker (its row stays in the
   * panel).
   */
  function commentMarkerPoint(thread: CommentThread): { left: number; top: number } | null {
    void collabTick;
    const v = view;
    if (!v || thread.root.resolved || thread.root.deleted) return null;
    const pos = decodePosition(thread.root.anchor);
    if (pos === null) return null;
    return pointAtPosition(
      v,
      rootEl,
      Math.max(0, Math.min(v.state.doc.content.size, pos)),
    );
  }

  function toggleCommentPanel(): void {
    if (!collabSession || !collabSession.supportsComments) return;
    collabPanelOpen = !collabPanelOpen;
    publish();
  }

  /** Create a thread at the current selection (write + connected only). */
  async function addCommentAtSelection(): Promise<void> {
    const v = view;
    const session = collabSession;
    if (!v || !session || !canComment() || !(session instanceof CollabSession)) return;
    const { from } = v.state.selection;
    const section = sectionForPos(v.state.doc, from);
    const values = await askPrompt({
      title: '添加评论',
      label: '评论内容',
      placeholder: '写点什么…',
      confirmLabel: '发布',
    });
    if (values === null) return;
    const body = (values[0] ?? '').trim();
    if (body.length === 0) return;
    const created = session.addComment(encodePosition(from), body, section);
    if (created === null) {
      showToast('评论没有发出：协作连接已断开', 'error');
      return;
    }
    collabPanelOpen = true;
    publish();
  }

  function replyToThread(rootId: string, body: string): void {
    const created = collabSession?.reply(rootId, body);
    if (collabSession && created === null) {
      showToast('回复没有发出：协作连接已断开', 'error');
    }
  }

  function resolveThread(rootId: string, resolved: boolean): void {
    collabSession?.resolve(rootId, resolved);
  }

  /** Delete one of our own comments (root or reply). */
  function deleteComment(commentId: string): void {
    collabSession?.deleteComment(commentId);
  }

  /**
   * A stable string for one room, so a re-rendered prop of the same room does
   * not tear the socket down, while a new token/server/role does.
   */
  function roomKeyOf(config: CollabRoomConfig | null | undefined): string | null {
    if (!config) return null;
    return [
      config.docId,
      config.serverUrl,
      config.token,
      config.role,
      config.displayName,
      config.presenceOnly ? 'presence' : 'collab',
      config.noteUid ?? '',
      config.clientId ?? '',
    ].join(' ');
  }

  /**
   * A peer wrote document text (`CollabMessage::Sync`).
   *
   * The bytes are the untouched `yrs` update; only Rust can merge them, so they
   * go through the host bridge into the same pipeline a `/sync` update uses.
   * Rust persists the merged body and announces it with `sync:doc-update`, and
   * the shell re-reads the note and calls {@link applyRemoteDocument} below.
   */
  async function applyRemoteUpdateFromPeer(update: Uint8Array): Promise<void> {
    const docId = collab?.docId ?? (noteId === undefined ? null : `note-${noteId}`);
    if (!docId || update.length === 0) return;
    try {
      await collabBridge.applyRemoteUpdate(docId, update);
    } catch {
      // A rejected update (a stale or malformed frame) must not tear the
      // session down: the next catch-up from the server repairs the text.
    }
  }

  function stopReadonlyPresence(): void {
    const cleanup = readonlyPresenceCleanup;
    readonlyPresenceCleanup = null;
    cleanup?.();
  }

  /**
   * A read-only share visitor still has a reading position: the surface is
   * non-editable (no ProseMirror transactions), so follow the browser's DOM
   * selection inside the document and broadcast it as presence. Clicking places
   * a collapsed caret; dragging or selecting text broadcasts the selection.
   * Editors and the desktop owner then see the reader's cursor / highlight.
   */
  function trackReadonlyPresence(session: CollabRoomSession): void {
    stopReadonlyPresence();
    const v = view;
    if (!v || typeof document === 'undefined') return;
    const clampPos = (pos: number): number =>
      Math.max(0, Math.min(v.state.doc.content.size, Math.trunc(pos)));
    let lastHead: number | null = null;
    const hideCaret = (): void => {
      const el = readonlyCaretEl;
      if (!el) return;
      try {
        el.classList.remove('is-visible');
      } catch {
        // Detached element: ignore.
      }
    };
    // The non-editable surface draws no native caret at all, so the visitor
    // needs this overlay to see where they clicked or moved their reading
    // position. Geometry is relative to `.znote-editor`; no layout (jsdom)
    // simply keeps it hidden.
    const showCaret = (pos: number): void => {
      const el = readonlyCaretEl;
      if (!el) return;
      const clamped = clampPos(pos);
      lastHead = clamped;
      const point = measureCaretPoint(v, clamped, rootEl);
      if (!point) {
        hideCaret();
        return;
      }
      try {
        el.style.left = `${point.left}px`;
        el.style.top = `${point.top}px`;
        el.style.height = `${point.height}px`;
        el.classList.add('is-visible');
      } catch {
        // Detached element: ignore.
      }
    };
    const domPos = (node: Node | null, offset: number): number | null => {
      if (!node || !v.dom.contains(node)) return null;
      try {
        return clampPos(v.posAtDOM(node, offset));
      } catch {
        return null;
      }
    };
    const announce = (anchor: number, head: number): void => {
      if (collabSession !== session) return;
      const a = clampPos(anchor);
      const h = clampPos(head);
      showCaret(h);
      session.sendSelection(
        encodeCursor({ anchor: a, head: h }),
        sectionForPos(v.state.doc, h),
      );
    };
    const fromDomSelection = (): { anchor: number; head: number } | null => {
      const selection = typeof window !== 'undefined' ? window.getSelection() : null;
      if (!selection || selection.rangeCount === 0) return null;
      const anchor = domPos(selection.anchorNode, selection.anchorOffset);
      const focus = domPos(selection.focusNode, selection.focusOffset);
      if (anchor === null || focus === null) return null;
      return { anchor, head: focus };
    };
    const onSelectionChange = (): void => {
      if (collabSession !== session) return;
      const next = fromDomSelection();
      if (next) announce(next.anchor, next.head);
      else hideCaret();
    };
    const onMouseUp = (event: MouseEvent): void => {
      if (collabSession !== session) return;
      const selection = typeof window !== 'undefined' ? window.getSelection() : null;
      if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
        const next = fromDomSelection();
        if (next) {
          announce(next.anchor, next.head);
          return;
        }
      }
      try {
        const hit = v.posAtCoords({ left: event.clientX, top: event.clientY });
        if (hit) announce(hit.pos, hit.pos);
      } catch {
        // No layout (jsdom / hidden editor): nothing to announce.
      }
    };
    const onWindowBlur = (): void => {
      hideCaret();
    };
    const onWindowFocus = (): void => {
      if (collabSession !== session) return;
      const next = fromDomSelection();
      if (next) showCaret(next.head);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    v.dom.addEventListener('mouseup', onMouseUp);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);
    readonlyCaretRefresh = () => {
      if (collabSession !== session) return;
      const next = fromDomSelection();
      if (next) {
        showCaret(next.head);
        return;
      }
      if (lastHead !== null && lastHead <= v.state.doc.content.size) showCaret(lastHead);
      else hideCaret();
    };
    readonlyPresenceCleanup = () => {
      readonlyCaretRefresh = null;
      document.removeEventListener('selectionchange', onSelectionChange);
      v.dom.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
      hideCaret();
    };
  }

  function stopCollaboration(): void {
    clearPresenceAfterText();
    stopReadonlyPresence();
    collabUnsub?.();
    collabUnsub = null;
    const session = collabSession;
    collabSession = null;
    session?.dispose();
    collabPresence = [];
    collabThreads = [];
    collabPanelOpen = false;
    focusedThreadId = null;
    collabStateValue = 'idle';
    collabTick += 1;
    if (view) view.setProps({ editable: () => true });
    lastPresenceRoster = '';
    if (session) onpresence?.([]);
    // Leaving a read-only share restores the typing caret.
    syncTypeCaret();
    publish();
  }

  function startCollaboration(config: CollabRoomConfig): void {
    let session: CollabRoomSession;
    if (config.presenceOnly) {
      // Lightweight JSON online room: presence only, no comments, no document
      // updates (`onRemoteUpdate` is never wired here).
      session = new PresenceSession(config);
    } else {
      session = new CollabSession({
        ...config,
        onRemoteUpdate: (update) => {
          void applyRemoteUpdateFromPeer(update);
        },
      });
    }
    collabSession = session;
    collabUnsub = session.subscribe(() => applyCollabSnapshot(session));
    applyCollabSnapshot(session);
    session.connect();
    // A read-only share may watch and move its caret, but must not type: make
    // the surface non-editable so there is no write entry at all.
    if (session.role === 'read') {
      closeContextMenu();
      view?.setProps({ editable: () => false });
      // Read-only shares keep the native caret (no overlay).
      syncTypeCaret();
      // Presence rooms still broadcast the reader's position on the shared
      // socket so editors and the note owner can see where they are reading.
      if (session.presenceOnly) trackReadonlyPresence(session);
    }
  }

  /**
   * Fold a document the shell re-read after a remote change into the live view.
   *
   * Only the differing range is replaced in one transaction: unchanged top
   * level blocks (and their NodeViews/DOM, images, code blocks, tables) stay
   * in place, so a peer's keystroke in one paragraph does not rebuild the
   * whole note. The editor keeps its state, history and collaboration session;
   * the local caret is carried across by mapping its text, and every cached
   * peer caret is remapped the same way — that is what makes a peer's cursor
   * "follow" the text instead of drifting when somebody else edits.
   */
  function applyRemoteDocument(doc: PMNode): void {
    const v = view;
    if (!v) return;
    // Mirror the mount-time invariant so the incoming document already ends
    // with the same placeholder paragraph as the live state: the diff then
    // leaves the trailing blank line untouched and no second append
    // transaction is needed after the fold-in.
    const nextDoc = ensureTrailingEmptyParagraph(doc);
    if (v.state.doc.eq(nextDoc)) return;
    const before = v.state.doc;
    const diff = remoteDocumentDiff(before, nextDoc);
    if (!diff) return;
    // A pending local caret announcement describes the pre-merge document;
    // the fold-in re-announces the mapped caret itself below.
    clearPresenceAfterText();
    const map = docRemapper(before, nextDoc);
    const previous = v.state.selection;
    const tr = v.state.tr.replace(diff.from, diff.to, diff.slice);
    // A peer's document fold-in is not a local user edit and must never be
    // undone locally into an older local state.
    tr.setMeta('addToHistory', false);
    // The selection must resolve against the transaction's own document.
    let moved = false;
    try {
      const limit = tr.doc.content.size;
      const head = Math.max(0, Math.min(limit, map(previous.head)));
      const anchor = Math.max(0, Math.min(limit, map(previous.from)));
      const next = TextSelection.between(tr.doc.resolve(anchor), tr.doc.resolve(head));
      moved = next.from !== previous.from || next.to !== previous.to;
      tr.setSelection(next);
    } catch {
      moved = false;
    }
    remoteHoverTarget =
      hover && hover.kind === 'url'
        ? resolveRemoteHoverTarget(hover, hoverEditing, v.state, nextDoc, map)
        : undefined;
    remoteApplyInFlight = true;
    try {
      v.dispatch(tr);
    } finally {
      remoteApplyInFlight = false;
      remoteHoverTarget = undefined;
    }
    collabSession?.applyLocalMapping(map);
    collabTick += 1;
    // The caret may have moved onto a mapped position: follow it once the
    // fold-in has landed.
    syncTypeCaret();
    readonlyCaretRefresh?.();
    if (moved && collabSession) {
      // Keep peers in step with the caret we just moved to.
      const selection = v.state.selection;
      collabSession.sendSelection(
        encodeCursor({ anchor: selection.anchor, head: selection.head }),
        sectionForPos(v.state.doc, selection.head),
      );
    }
  }

  /**
   * A collaborator's caret point plus per-line selection rects, relative to
   * the editor root; `null` when the caret cannot be resolved.
   */
  function remoteGeometry(presence: Presence): ReturnType<typeof remoteGeometryFor> {
    void collabTick;
    return remoteGeometryFor(view, rootEl, presence);
  }

  function remoteCursorPos(clientId: number): number | null {
    void collabTick;
    return remoteCursorPosition(view, collabPresence, clientId);
  }

  function scrollToPosition(pos: number): void {
    scrollToPositionInView(view, pos);
  }

  /** Scroll to the top-level block identified by a `[[Note#^anchor]]` id. */
  function scrollToBlockAnchor(anchor: string): boolean {
    const v = view;
    if (!v) return false;
    const hit = findBlockByAnchor(v.state.doc, anchor);
    if (!hit) return false;
    scrollToPositionInView(v, hit.pos + 1);
    return true;
  }

  function editorNoteId(): number | null {
    return typeof currentNoteId === 'number' ? currentNoteId : null;
  }

  /** Heading copy-link button: copy `[[NoteTitle#Heading]]` to the clipboard. */
  function copyHeadingLink(node: PMNode): void {
    const text = buildBlockLink(currentNoteTitle, node);
    void copyTextToClipboard(text).then((ok) => {
      if (ok) showToast(`已复制标题链接：${text}`, 'success');
      else showToast('复制失败，请检查剪贴板权限', 'error');
    });
  }

  function cancelHeadingHoverHide(): void {
    if (headingHoverTimer !== undefined) {
      clearTimeout(headingHoverTimer);
      headingHoverTimer = undefined;
    }
  }

  function scheduleHeadingHoverHide(): void {
    cancelHeadingHoverHide();
    headingHoverTimer = setTimeout(() => {
      headingHoverTimer = undefined;
      if (headingHoverEl !== null) {
        headingHoverEl = null;
        publish();
      }
    }, 140);
  }

  /** Resolve the top-level heading node + position for a DOM heading element. */
  function headingAtElement(
    v: EditorView,
    el: HTMLElement,
  ): { pos: number; node: PMNode; el: HTMLElement } | null {
    try {
      const inside = v.posAtDOM(el, 0);
      const $pos = v.state.doc.resolve(inside);
      if ($pos.depth >= 1) {
        const node = $pos.node(1);
        const pos = $pos.before(1);
        if (node.type.name === 'heading' && v.nodeDOM(pos) === el) {
          return { pos, node, el };
        }
      }
    } catch {
      // Empty heading or detached DOM: fall through to the scan.
    }
    let found: { pos: number; node: PMNode; el: HTMLElement } | null = null;
    v.state.doc.forEach((node, offset) => {
      if (found) return;
      if (node.type.name === 'heading' && v.nodeDOM(offset) === el) {
        found = { pos: offset, node, el };
      }
    });
    return found;
  }

  /** Top-level heading holding the current text selection, when the editor is focused. */
  function headingAtSelection(
    v: EditorView,
  ): { pos: number; node: PMNode; el: HTMLElement } | null {
    try {
      if (!v.hasFocus()) return null;
    } catch {
      return null;
    }
    const $head = v.state.selection.$head;
    for (let depth = $head.depth; depth >= 1; depth -= 1) {
      const node = $head.node(depth);
      if (node.type.name !== 'heading') continue;
      const pos = $head.before(depth);
      const dom = v.nodeDOM(pos);
      if (dom instanceof HTMLElement && dom.parentElement === mountEl) {
        return { pos, node, el: dom };
      }
    }
    return null;
  }

  function activeHeadingLinkButton(): { pos: number; node: PMNode; el: HTMLElement } | null {
    const v = view;
    if (!v) return null;
    if (headingHoverEl && headingHoverEl.isConnected && mountEl?.contains(headingHoverEl)) {
      const hit = headingAtElement(v, headingHoverEl);
      if (hit) return hit;
    }
    return headingAtSelection(v);
  }

  function headingLinkPosition(el: HTMLElement): { left: number; top: number } {
    if (!rootEl) return { left: 0, top: 0 };
    const rootRect = rootEl.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    if (!rect.width && !rect.height) return { left: 0, top: 0 };
    const left = Math.max(0, rect.right - rootRect.left - HEADING_LINK_SIZE - 4);
    const top = rect.top - rootRect.top + Math.max(0, (rect.height - HEADING_LINK_SIZE) / 2);
    return { left, top };
  }

  /** Hover tracking: show the heading copy button while the pointer is over a heading. */
  function onHeadingPointerMove(event: PointerEvent): void {
    const target = event.target;
    const candidate =
      target instanceof Element ? target.closest<HTMLElement>('h1,h2,h3,h4,h5,h6') : null;
    const headingEl = candidate && candidate.parentElement === mountEl ? candidate : null;
    if (headingEl) {
      cancelHeadingHoverHide();
      if (headingHoverEl !== headingEl) {
        headingHoverEl = headingEl;
        publish();
      }
      return;
    }
    if (target instanceof Element && target.closest('.znote-heading-link') !== null) return;
    scheduleHeadingHoverHide();
  }

  function onHeadingPointerLeave(): void {
    scheduleHeadingHoverHide();
  }

  function selectRange(from: number, to: number): void {
    selectRangeInView(view, from, to);
    localSelectionOverlay?.refresh();
  }

  function insertPlainText(text: string): void {
    insertPlainTextIntoView(view, text);
  }

  /** Retry media node views after attachments were downloaded/imported. */
  function refreshAttachments(): void {
    emitAttachmentsUpdated();
  }

  async function resolveEmbedTarget(raw: string): Promise<WikiEmbedResolution> {
    const missing: WikiEmbedResolution = {
      kind: 'missing',
      target: raw,
      title: raw,
      note_id: null,
      heading: null,
      block: null,
      excerpt: '',
      updated_at: null,
      attachment: null,
    };
    if (resolveWikiEmbedOverride) {
      try {
        return await resolveWikiEmbedOverride(raw);
      } catch {
        return missing;
      }
    }
    if (!dbPath || typeof currentNoteId !== 'number') return missing;
    try {
      const envelope = await commands.resolveWikiEmbed(dbPath, currentNoteId, raw);
      if (envelope.status === 'error') return missing;
      return envelope.data as WikiEmbedResolution;
    } catch {
      return missing;
    }
  }

  function typeText(text: string): void {
    typeTextIntoView(view, text);
  }

  function mount() {
    mounted = true;
    window.addEventListener('pointerdown', onWindowPointerDown);
    window.addEventListener('keydown', onWindowKeydown);
    window.addEventListener('mouseup', flushDeferredPointerSelection);
    if (!mountEl) return;

    // The shell scrolls one shared container around the title, created-at row
    // and body; standalone mounts keep listening on the surface itself.
    scrollTargetEl = rootEl?.closest<HTMLElement>('.editor-scroll') ?? mountEl;
    scrollTargetEl.addEventListener('scroll', onSurfaceScroll, { passive: true });

    // Clicking container space (gutters, gaps between blocks, empty space
    // below the content) resolves to the nearest block under the pointer
    // instead of always jumping to the end of the document.
    const blankHost = scrollTargetEl;
    const onBlankAreaMouseDown = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const isContainer =
        target === blankHost ||
        target === mountEl ||
        target.classList.contains('editor-body') ||
        target.classList.contains('editor-scroll') ||
        target.classList.contains('znote-editor');
      if (!isContainer) return;
      // A mousedown on the native scrollbar targets the scroll container too;
      // never treat dragging the scrollbar as a blank-area click (that would
      // select a block, steal focus and force a full block layout pass).
      if (target === blankHost) {
        try {
          const scrollerRect = blankHost.getBoundingClientRect();
          const visibleWidth = blankHost.clientWidth || scrollerRect.width;
          if (
            scrollerRect.width > 0 &&
            (event.clientX >= scrollerRect.left + visibleWidth - 0.5 ||
              event.clientY >= scrollerRect.top + (blankHost.clientHeight || scrollerRect.height))
          ) {
            return;
          }
        } catch {
          // No layout: fall through to the normal blank-area handling.
        }
      }
      const activeView = view;
      if (!activeView) return;
      event.preventDefault();
      const doc = activeView.state.doc;
      const end = doc.content.size;

      // Nearest block for this pointer position; `null` when the blocks have
      // no layout (jsdom) or the pointer is below the last block.
      const blockHit = blankClickBlock(topLevelBlockRects(activeView), {
        x: event.clientX,
        y: event.clientY,
      });
      if (blockHit) {
        const node = doc.nodeAt(blockHit.pos);
        if (node) {
          const innerStart = blockHit.pos + 1;
          const innerEnd = blockHit.pos + node.nodeSize - 1;
          let selection: PMSelection | null = null;
          // Inside a block's vertical band the text position nearest to the
          // pointer wins (ProseMirror resolves it against the block); when
          // that fails or lands outside the block, fall back to the block's
          // near edge. Gap/above hits land straight on the chosen edge.
          if (blockHit.zone === 'inside') {
            try {
              const hit = activeView.posAtCoords({
                left: event.clientX,
                top: event.clientY,
              });
              if (hit && hit.pos >= innerStart && hit.pos <= innerEnd) {
                selection = TextSelection.near(doc.resolve(hit.pos));
              }
            } catch {
              selection = null;
            }
          }
          if (!selection) {
            const at = blockHit.where === 'start' ? innerStart : innerEnd;
            const clamped = Math.max(1, Math.min(at, end));
            if (node.isTextblock) {
              selection = TextSelection.create(doc, clamped);
            } else if (blockHit.where === 'start') {
              selection = TextSelection.near(doc.resolve(clamped), 1);
            } else {
              selection = TextSelection.near(doc.resolve(clamped), -1);
            }
          }
          activeView.dispatch(activeView.state.tr.setSelection(selection));
          activeView.focus();
          return;
        }
      }

      // Below the last block (the real empty area): put the caret in the
      // trailing empty paragraph as before.
      const last = doc.lastChild;
      let selection = TextSelection.near(doc.resolve(end), -1);
      if (last && last.type.name === 'paragraph') {
        const pos = end - last.nodeSize + 1 + last.content.size;
        selection = TextSelection.create(doc, Math.max(1, Math.min(pos, end)));
      }
      activeView.dispatch(activeView.state.tr.setSelection(selection));
      activeView.focus();
    };
    blankHost.addEventListener('mousedown', onBlankAreaMouseDown, true);

    // N95: the slash-menu plugin owns its own key handling (↑/↓/Enter/Esc while
    // open), so it is the first plugin — ahead of the format keymap and the base
    // keymap — to take the keys before anything else sees them.
    slashController = createSlashMenu({
      onChange: (state) => {
        if (slashMenu.open && !state.open && slashMenu.items.length > 0) {
          // Freeze the last open snapshot and play the shared exit animation.
          if (slashMenuCloseTimer !== undefined) clearTimeout(slashMenuCloseTimer);
          slashMenuClosing = slashMenu;
          slashMenuCloseTimer = setTimeout(() => {
            slashMenuCloseTimer = undefined;
            slashMenuClosing = null;
            publish();
          }, SLASH_MENU_EXIT_MS);
        } else if (state.open) {
          if (slashMenuCloseTimer !== undefined) {
            clearTimeout(slashMenuCloseTimer);
            slashMenuCloseTimer = undefined;
          }
          slashMenuClosing = null;
        }
        slashMenu = state;
        publish();
      },
      hooks: {
        onLink: () => void runLink(),
        onImage: () => pickAttachment(),
        onAttachment: () => pickAttachment(),
      },
    });

    const startState = EditorState.create({
      schema: editorSchema,
      doc: ensureTrailingEmptyParagraph(
        initialDoc ? normalizeAttachmentDoc(initialDoc) : createEmptyDoc(),
      ),
      plugins: [
        slashController.plugin,
        lazyBlocksPlugin,
        longTextChunksPlugin,
        codeHighlightPlugin,
        codeEditingPlugin,
        detailsBehaviorPlugin,
        mathOpenPlugin,
        attachmentIsolationPlugin,
        blockquoteMergePlugin,
        blockSelectionPlugin,
        blockDragPlugin,
        findReplacePlugin,
        trailingParagraphPlugin,
        history(),
        keymap(
          buildKeymap(editorSchema, {
            // Ctrl+K outside a link opens the same prompt as the toolbar; the
            // link toggle inside a link is handled by the command itself.
            onInsertLink: () => void runLink(),
            onFind: () => openFind('find'),
            onReplace: () => openFind('replace'),
          }),
        ),
        // N95: base keymap fixes Enter for paragraphs / headings / quotes /
        // code blocks, empty list-item exit, plus the browser-standard
        // Backspace / Delete / Mod-a behaviours. It runs after our keymap, so
        // the list-item Enter above still wins inside a list.
        keymap(baseKeymap),
      ],
    });

    let editorView: EditorView | null = null;
    editorView = new EditorView(
      { mount: mountEl },
      {
        state: startState,
        nodeViews: createNodeViews({
          resolveAsset: (href) => assetResolver(href),
          openUrl,
          revealUrl,
          exportAttachment,
          resolveAttachmentSize: (href, filename) =>
            lookupAttachmentSize(currentAttachmentSizes, href, filename),
          resolveEmbed: resolveEmbedTarget,
          onOpenWikiEmbedNote: (targetNoteId, target) => {
            onopenlink?.(targetNoteId, target);
          },
        }),
        // Rich-text paste: normalise external HTML fragments, then parse via
        // the schema's parseDOM rules. Pure text paste still takes the plain
        // path in ProseMirror. Copy HTML uses the default DOMSerializer built
        // from each node/mark's toDOM; plain text gets readable leaf labels.
        clipboardParser: createClipboardParser(editorSchema),
        clipboardTextSerializer: clipboardText,
        handlePaste,
        handleDrop,
        // N95: convert Markdown triggers as they are typed (`# `, `- `, …).
        handleTextInput: markdownTextInput,
        handleDOMEvents: {
          keydown(editorView, event) {
            const key = event as KeyboardEvent;
            if (
              (key.ctrlKey || key.metaKey) &&
              !key.altKey &&
              !key.shiftKey &&
              key.key.toLowerCase() === 'a'
            ) {
              // Select all against ProseMirror's own document instead of the
              // browser's native select-all (which walks/synchronously lays
              // out every content-visibility block and stalls for ~50s on a
              // long note). Copy/typing still use the real state selection.
              key.preventDefault();
              editorView.dispatch(
                editorView.state.tr.setSelection(new AllSelection(editorView.state.doc)),
              );
              return true;
            }
            return false;
          },
          beforeinput(editorView, event) {
            const input = event as InputEvent;
            if (hugeNativeSkipped) {
              // The native DOM selection was kept small to preserve lazy
              // rendering for a huge selection. Apply simple text/delete input
              // directly against ProseMirror's real selection; for anything
              // else (IME, complex edits) restore the native range first.
              if (!input.isComposing) {
                const selection = editorView.state.selection;
                if (input.inputType === 'insertText' && input.data) {
                  input.preventDefault();
                  editorView.dispatch(
                    editorView.state.tr.insertText(input.data, selection.from, selection.to),
                  );
                  return true;
                }
                if (
                  input.inputType === 'deleteContentBackward' ||
                  input.inputType === 'deleteContentForward' ||
                  input.inputType === 'deleteContent'
                ) {
                  input.preventDefault();
                  editorView.dispatch(editorView.state.tr.deleteSelection());
                  return true;
                }
              }
              restoreHugeNativeSelection();
              return false;
            }
            if (input.inputType !== 'insertText' || input.isComposing) return false;
            const data = input.data ?? '';
            if (data.length === 0) return false;
            const { from, to } = editorView.state.selection;
            const tr = markdownBeforeInput(
              editorView,
              from,
              to,
              data,
              input.isComposing,
            );
            if (!tr) return false;
            input.preventDefault();
            editorView.dispatch(tr);
            return true;
          },
          dragover(_view, event) {
            // Make the DOM a valid drop target in the browser dev server; the
            // Tauri build normally reports native drops through drag-drop.
            if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
            return false;
          },
          mousemove(_view, event) {
            onSurfaceMouseMove(event);
            return false;
          },
          mouseleave(_view, event) {
            // Leaving the surface starts the 200 ms close grace; the hover card
            // (rendered outside the surface) cancels it on mouseenter.
            onSurfaceMouseLeave(event as MouseEvent);
            return false;
          },
          contextmenu(editorView, event) {
            return handleContextMenu(editorView, event as MouseEvent);
          },
        },
        dispatchTransaction(tr) {
          const v = editorView;
          if (!v) return;
          // User-triggered structural edits (alignment, heading, list, indent)
          // are tagged by their commands; measure the old layout before the
          // DOM update and play a short WAAPI transition right after it.
          const motionKind = readStructuralMotion(tr);
          const motionPrepared =
            motionKind && !remoteApplyInFlight
              ? prepareStructuralMotion(v.state, v, motionKind)
              : null;
          const prevSelection = v.state.selection;
          const next = v.state.apply(tr);
          // Reveal windowed table rows/columns for the new selection before
          // ProseMirror syncs the DOM selection into them. Only explicit
          // selection changes / scroll requests reveal: ordinary document
          // transactions (typing, remote sync) must not move the table's
          // horizontal viewport while the user is scrolling it.
          if (!next.selection.eq(prevSelection) || tr.scrolledIntoView) {
            revealTableSelection(v, next.doc, next.selection);
          }
          v.updateState(next);
          // Lazy-block decoration updates are internal DOM bookkeeping: they
          // must not trigger React renders, caret/find work or autosave.
          if (
            !tr.docChanged &&
            (tr.getMeta(lazyBlocksKey) !== undefined ||
              tr.getMeta(codeHighlightKey) !== undefined) &&
            next.selection.eq(prevSelection)
          ) {
            return;
          }
          if (motionPrepared) playStructuralMotion(v, motionPrepared, next);
          if (tr.docChanged && !hoverSaveInFlight && hover !== null && hover.kind === 'url') {
            if (remoteApplyInFlight) {
              if (remoteHoverTarget !== undefined) applyUrlHoverRange(next, remoteHoverTarget);
            } else {
              syncUrlHoverAfterTransaction(next, (pos, assoc) => tr.mapping.map(pos, assoc));
            }
          }
          // Pointer selection drags fire a transaction per mousemove. React
          // would commit the whole editor each time (React's selection restore
          // walks the DOM and the floating toolbar measures layout); defer the
          // React-facing refresh to mouseup and only update the DOM overlay
          // on animation frames while dragging.
          const pointerSelecting =
            !tr.docChanged &&
            !!(v as unknown as { input?: { mouseSelecting?: unknown } }).input?.mouseSelecting;
          if (pointerSelecting) {
            deferredPointerSelection = true;
          } else {
            deferredPointerSelection = false;
            refresh(next);
          }
          // Typing caret: follow selection / content changes (typing, delete,
          // Enter, arrows, paste, undo, click, format & block commands).
          // Skipped during remote fold-ins (the peer's edit is not ours).
          if (!remoteApplyInFlight) syncTypeCaret();
          if (pointerSelecting) localSelectionOverlay?.scheduleRefresh();
          else localSelectionOverlay?.refresh();
          if (collabSession && !remoteApplyInFlight) {
            if (!next.selection.eq(prevSelection)) {
              if (tr.docChanged && collabSession.presenceOnly) {
                // Online room: text travels on the vault channel and lands
                // later. Hold this caret and announce the latest one after
                // the text has had time to arrive (trailing debounce).
                schedulePresenceAfterText(collabSession);
              } else {
                // Pure caret move (arrows, clicks, drags) — or the legacy
                // `/collab` room, which sends its own commits — goes out now.
                clearPresenceAfterText();
                collabSession.sendSelection(
                  encodeCursor({ anchor: next.selection.anchor, head: next.selection.head }),
                  sectionForPos(next.doc, next.selection.head),
                );
              }
            }
            if (tr.docChanged) {
              collabSession.applyLocalMapping((pos, assoc) => tr.mapping.map(pos, assoc));
              collabTick += 1;
            }
          }
          // A remote fold-in updates the shell's mirror itself; marking it as a
          // local change would schedule a write of the peer's own text.
          if (tr.docChanged && !remoteApplyInFlight) onchange?.(next.doc);
        },
      },
    );

    view = editorView;
    // Chromium/WebView2 spell-checking a large contenteditable document can
    // block the first focus for tens of seconds and re-run on selection/edit
    // changes. The editor owns its rendering, so keep spellcheck off on the
    // ProseMirror surface (code blocks already do the same on their code DOM).
    editorView.dom.spellcheck = false;
    editorView.dom.setAttribute('spellcheck', 'false');
    // Scrollbars of scroll containers inside the contenteditable (wide table
    // horizontal scrollbar, code/math block horizontal scrollbars) must not
    // focus the editor: focusing syncs the DOM selection back to the stored
    // caret and the browser scrolls the page to it, which makes a tall
    // table's horizontal scrollbar jump back to the table's top-left corner.
    // Preventing the default on pointerdown keeps native scrollbar dragging
    // and the current selection / page scroll untouched.
    const blockScrollbarPointer = (event: Event): void => {
      const pointer = event as MouseEvent;
      if (pointer.button !== 0) return;
      if (
        editorScrollbarHost(editorView.dom, pointer.target, pointer.clientX, pointer.clientY) ===
        null
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };
    editorView.dom.addEventListener('pointerdown', blockScrollbarPointer, true);
    editorView.dom.addEventListener('mousedown', blockScrollbarPointer, true);
    // Focus the editable surface on pointerdown before Chromium's native
    // contenteditable activation runs. On a long document the first native
    // click activation otherwise blocks for tens of seconds (measured ~47s in
    // WebView2 with content-visibility blocks); pre-focusing takes ~20ms and
    // keeps normal click/drag selection working because default actions are
    // not prevented.
    const focusSurfaceOnPointerDown = (event: PointerEvent): void => {
      if (event.button !== 0 || !(event.target instanceof Node)) return;
      if (!editorView.dom.contains(event.target) || editorView.hasFocus()) return;
      if (
        editorScrollbarHost(editorView.dom, event.target, event.clientX, event.clientY) !== null
      ) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (
        target &&
        target.closest('button, a, input, textarea, select, [contenteditable="false"]') !== null
      ) {
        return;
      }
      // Focus before the browser's native contenteditable activation runs
      // (which otherwise stalls on long notes). The JS-managed lazy window
      // keeps offscreen blocks skipped (`content-visibility: hidden`), so this
      // only lays out the blocks already inside the viewport band.
      try {
        editorView.dom.focus({ preventScroll: true });
      } catch {
        editorView.dom.focus();
      }
    };
    editorView.dom.addEventListener('pointerdown', focusSurfaceOnPointerDown, true);
    // Heading copy-link button: follow the hovered heading (or the heading
    // holding the caret while focused).
    mountEl?.addEventListener('pointermove', onHeadingPointerMove);
    mountEl?.addEventListener('pointerleave', onHeadingPointerLeave);
    const onEditorFocusChange = (): void => {
      publish();
    };
    editorView.dom.addEventListener('focus', onEditorFocusChange);
    editorView.dom.addEventListener('blur', onEditorFocusChange);
    // The native caret is hidden by CSS; during IME composition the overlay
    // caret is paused, so re-enable the native caret only on the block being
    // composed (one block's style, never the whole document).
    let compositionCaretBlock: HTMLElement | null = null;
    const showCompositionCaret = (active: boolean): void => {
      const current = compositionCaretBlock;
      compositionCaretBlock = null;
      try {
        current?.classList.remove('znote-native-caret');
      } catch {
        // Detached.
      }
      if (!active) return;
      const block = topLevelBlockElementAtPos(
        editorView,
        editorView.state.selection.head,
      );
      if (block) {
        block.classList.add('znote-native-caret');
        compositionCaretBlock = block;
      }
    };
    const onCompositionStartCaret = (): void => showCompositionCaret(true);
    const onCompositionEndCaret = (): void => showCompositionCaret(false);
    editorView.dom.addEventListener('compositionstart', onCompositionStartCaret, true);
    editorView.dom.addEventListener('compositionend', onCompositionEndCaret, true);
    // Very large selections (Ctrl+A or a drag spanning most of a long note)
    // would make Chromium render every `content-visibility: auto` block they
    // touch, undoing lazy rendering and forcing a multi-hundred-ms layout.
    // Keep the native DOM selection around its previous small caret for such
    // selections: ProseMirror state still owns copy/cut/edit, and the local
    // selection overlay paints the visible selected blocks.
    const domSel = (
      editorView as unknown as {
        domSel?: {
          sync?: (force?: boolean) => void;
          readRange?: () => unknown;
          range?: unknown;
          active?: boolean;
          synced?: boolean;
        };
      }
    ).domSel;
    if (domSel && typeof domSel.sync === 'function') {
      const originalSync = domSel.sync.bind(domSel);
      domSel.sync = (force?: boolean): void => {
        const selection = editorView.state.selection;
        // Large selections must not be materialised as a native DOM range:
        // even ~1000 paragraphs is only a few thousand characters but spans
        // hundreds of blocks; Chrome's native Selection update across them
        // (especially with lazy-rendered blocks) stalls for tens of seconds.
        if (selection instanceof AllSelection || selection.to - selection.from > 1_200) {
          try {
            const nativeSel = editorView.dom.ownerDocument.getSelection?.();
            let anchorInside = !!(
              nativeSel &&
              nativeSel.rangeCount > 0 &&
              nativeSel.anchorNode &&
              editorView.dom.contains(nativeSel.anchorNode)
            );
            if (nativeSel && !anchorInside) {
              // Ctrl+A on a freshly focused editor (e.g. programmatic focus)
              // may have no native range inside the editor yet. Collapse a
              // small native caret at the selection start instead of
              // selecting all blocks natively (which stalled Chromium).
              try {
                const docSize = editorView.state.doc.content.size;
                const at = editorView.domAtPos(Math.min(selection.from, docSize));
                nativeSel.setBaseAndExtent(at.node, at.offset, at.node, at.offset);
                anchorInside = true;
              } catch {
                anchorInside = false;
              }
            }
            if (anchorInside || !nativeSel) {
              if (typeof domSel.readRange === 'function') {
                domSel.range = domSel.readRange();
              }
              domSel.active = true;
              domSel.synced = true;
              hugeNativeSkipped = true;
              return;
            }
          } catch {
            // Fall back to the regular native selection sync.
          }
        }
        hugeNativeSkipped = false;
        originalSync(force);
      };
      restoreHugeNativeSelection = () => {
        if (!hugeNativeSkipped) return;
        hugeNativeSkipped = false;
        originalSync(true);
      };
    }
    // Reuse the width measured during the initial render (before the editor
    // DOM existed). Re-measuring here after mounting a long document forced a
    // synchronous layout of the whole editor (~200 ms on 5k blocks); the
    // ResizeObserver refreshes this cache after the first paint.
    if (cachedDockedToolbarWidth === null) cachedDockedToolbarWidth = TOOLBAR_MAX_WIDTH;
    refresh(startState);
    viewReady = true;
    blockHandleController = createBlockHandleController(editorView, {
      onChange: (snapshot) => {
        blockHandleSnapshot = snapshot;
        publish();
      },
      isDisabled: () => isReadonly(),
    });
    findMotion = createFindMotionController({
      getView: () => view,
      getRootEl: () => rootEl,
      getCaretEl: () => findCaretEl,
      getScrollHost: () => scrollTargetEl ?? null,
    });
    typeMotion = createTypeCaretController({
      getView: () => view,
      getRootEl: () => rootEl,
      getCaretEl: () => typeCaretEl,
      shouldShow: () => typeCaretAllowed(),
      onVisibilityChange: (visible) => {
        rootEl?.classList.toggle('show-type-caret', visible);
      },
    });
    localSelectionOverlay = createLocalSelectionOverlay({
      getView: () => view,
      getRootEl: () => rootEl,
      getLayerEl: () => localSelectionEl,
    });
    // Initial state: a standalone editor mounted into a focused surface
    // shows its caret right away.
    syncTypeCaret();
    if (!startState.selection.empty) localSelectionOverlay.refresh();

    if (toolbarOrientation === 'vertical' && !toolbarPosition) {
      const rect = toolbarWrapEl?.getBoundingClientRect();
      if (rect && rect.width > 0) {
        toolbarPosition = clampToolbarPoint(
          { left: rect.left, top: rect.top },
          Math.min(rect.width, 48),
          rect.height,
        );
        persistToolbarPosition(toolbarPosition);
      }
    }
    scheduleFloatingClamp();
    if (typeof ResizeObserver !== 'undefined' && rootEl) {
      toolbarObserver = new ResizeObserver(() => {
        cachedDockedToolbarWidth = measureDockedToolbarWidth();
        clampFloatingToolbar();
        publish();
      });
      observeToolbarTargets();
    }

    let disposed = false;

    // Wiki-link autocomplete is loaded on demand so its logic and the links
    // API stay out of the synchronous mount path (and the main chunk), then
    // reconfigured into the live state — the editor is usable before it lands.
    if (dbPath) {
      void Promise.all([import('./linkPlugin'), import('./wikiLinkDecorations')])
        .then(([kit, wikiKit]) => {
          if (disposed || !editorView) return;
          linkKit = kit;
          linkController = kit.createLinkPlugin({
            dbPath,
            api: linkApi,
            onChange: (state) => {
              linkMenu = state;
              publish();
            },
          });
          const wikiPlugin = wikiKit.createWikiLinkPlugin({
            resolveTitle: (title) =>
              linkController ? linkController.resolveTitle(title) : Promise.resolve(null),
            onOpen: (target) => {
              onopenlink?.(target.noteId, { heading: target.heading, block: target.block });
            },
          });
          editorView.updateState(
            editorView.state.reconfigure({
              plugins: [linkController.plugin, wikiPlugin, ...editorView.state.plugins],
            }),
          );
          linkReady = true;
          publish();
        })
        .catch(() => {
          linkReady = false;
        });

      // Inline `#tag` autocomplete (N79) loads on demand for the same reason:
      // its logic and the tags API stay out of the synchronous mount path.
      void import('./tagPlugin')
        .then((kit) => {
          if (disposed || !editorView) return;
          tagController = kit.createTagPlugin({
            dbPath,
            api: tagApi,
            onChange: (state) => {
              tagMenu = state;
              publish();
            },
          });
          editorView.updateState(
            editorView.state.reconfigure({
              plugins: [tagController.plugin, ...editorView.state.plugins],
            }),
          );
          tagReady = true;
          publish();
        })
        .catch(() => {
          tagReady = false;
        });
    }

    // Native OS drag/drop arrives as `tauri://drag-drop`; only import when the
    // drop lands on the editing surface. Physical pixels → CSS pixels via DPR.
    let unlistenDragDrop: (() => void) | null = null;
    try {
      void tauriEvents.dragDrop
        .listen((event) => {
          const payload = event.payload;
          if (!payload || !Array.isArray(payload.paths) || payload.paths.length === 0) return;
          const surface = mountEl;
          const v = view;
          if (!surface || !v) return;
          const ratio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
          if (!isPointInsideRect(payload.position, surface.getBoundingClientRect(), ratio)) return;
          placeCaretAt(v, payload.position.x / ratio, payload.position.y / ratio);
          void runPaths(payload.paths);
        })
        .then((unlisten) => {
          if (disposed) unlisten();
          else unlistenDragDrop = unlisten;
        })
        .catch(() => {
          unlistenDragDrop = null;
        });
    } catch {
      // No Tauri host (browser dev server): DOM paste/drop still work.
      unlistenDragDrop = null;
    }

    return () => {
      mounted = false;
      window.removeEventListener('pointerdown', onWindowPointerDown);
      window.removeEventListener('keydown', onWindowKeydown);
      window.removeEventListener('mouseup', flushDeferredPointerSelection);
      deferredPointerSelection = false;
      scrollTargetEl?.removeEventListener('scroll', onSurfaceScroll);
      editorView?.dom.removeEventListener('pointerdown', focusSurfaceOnPointerDown, true);
      mountEl?.removeEventListener('pointermove', onHeadingPointerMove);
      mountEl?.removeEventListener('pointerleave', onHeadingPointerLeave);
      editorView?.dom.removeEventListener('focus', onEditorFocusChange);
      editorView?.dom.removeEventListener('blur', onEditorFocusChange);
      cancelHeadingHoverHide();
      headingHoverEl = null;
      editorView?.dom.removeEventListener('pointerdown', blockScrollbarPointer, true);
      editorView?.dom.removeEventListener('mousedown', blockScrollbarPointer, true);
      editorView?.dom.removeEventListener('compositionstart', onCompositionStartCaret, true);
      editorView?.dom.removeEventListener('compositionend', onCompositionEndCaret, true);
      if (scrollCommitFrame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollCommitFrame);
      }
      scrollCommitFrame = null;
      blankHost?.removeEventListener('mousedown', onBlankAreaMouseDown, true);
      scrollTargetEl = undefined;
      settlePrompt(null);
      disposed = true;
      toolbarObserver?.disconnect();
      toolbarObserver = undefined;
      observedToolbarSlot = null;
      toolbarDrag = null;
      toolbarResize = null;
      toolbarOverflowOpen = false;
      toolbarOverflowAnchor = null;
      toolbarWrapEl = undefined;
      if (toolbarClampFrame !== undefined) {
        cancelAnimationFrame(toolbarClampFrame);
        toolbarClampFrame = undefined;
      }
      unlistenDragDrop?.();
      unlistenDragDrop = null;
      typeMotion?.destroy();
      typeMotion = null;
      typeCaretEl = undefined;
      readonlyCaretEl = undefined;
      localSelectionOverlay?.destroy();
      localSelectionOverlay = null;
      localSelectionEl = undefined;
      rootEl?.classList.remove('show-type-caret');
      findMotion?.destroy();
      findMotion = null;
      findCaretEl = undefined;
      cancelHoverOpen();
      cancelHoverClose();
      cancelHoverMoveTrailing();
      hoverToken += 1;
      hover = null;
      hoverKey = null;
      hoverEditing = false;
      hoverCardHovered = false;
      linkController = null;
      linkKit = null;
      linkReady = false;
      tagController = null;
      tagReady = false;
      slashController = null;
      if (slashMenuCloseTimer !== undefined) {
        clearTimeout(slashMenuCloseTimer);
        slashMenuCloseTimer = undefined;
      }
      slashMenuClosing = null;
      slashMenu = { open: false, query: '', items: [], active: 0, anchor: null };
      floatBar = { visible: false, left: 0, top: 0, active: {}, disabled: {} };
      ctxMenu = null;
      ctxMenuToken = 0;
      blockHandleController?.destroy();
      blockHandleController = null;
      blockMenu = null;
      blockHandleSnapshot = {
        visible: false,
        left: 0,
        top: 0,
        width: 0,
        height: 0,
        blockPos: 0,
        dragging: false,
        dropTop: null,
        dropLeft: 0,
        dropWidth: 0,
      };
      find = {
        open: false,
        mode: 'find',
        query: '',
        replacement: '',
        caseSensitive: false,
        activeIndex: 0,
        total: 0,
        focusSeq: 0,
      };
      stopCollaboration();
      clearPresenceAfterText();
      activeRoomKey = null;
      viewReady = false;
      editorView?.destroy();
      view = null;
    };
  }
  function update(next: Props) {
    ({ onchange, onopenlink, openUrl, revealUrl, exportAttachment, onpresence, collab } = next);
    currentResolveAssetUrl = next.resolveAssetUrl;
    currentNoteTitle = next.noteTitle ?? '';
    resolveWikiEmbedOverride = next.resolveWikiEmbed;
    currentAttachmentSizes = next.attachmentSizes ?? {};
    if (next.noteId !== currentNoteId) {
      currentNoteId = next.noteId;
      if (find.open) closeFind(false);
      if (blockMenu !== null) closeBlockMenu();
    }
    const nextToolbarSlot = next.toolbarSlot ?? null;
    toolbarSlotEl = nextToolbarSlot;
    if (toolbarObserver && observedToolbarSlot !== nextToolbarSlot) {
      cachedDockedToolbarWidth = null;
      observeToolbarTargets();
      publish();
    }
    const config = next.collab ?? null;
    const key = roomKeyOf(config);
    if (!viewReady) return;
    if (key === activeRoomKey) return;
    activeRoomKey = key;
    stopCollaboration();
    if (config) startCollaboration(config);
  }

  function render({ bodyBytes, bodyLines, onswitchsource, ariaLabel = '笔记正文', toolbarSlot, firstLineIndent }: Props) {
    const docSize: DocSize = { bytes: bodyBytes ?? 0, lines: bodyLines ?? 0 };
    const largeLevel = classifyDoc(docSize);
    const collabRole = collabSession?.role ?? 'read';
    const collabSelfAuthor = collabSession?.displayName ?? '';
    const readonly = !!collabSession && collabRole === 'read';
    const collabStatusLabel =
      collabStateValue === 'offline' || collabStateValue === 'connecting'
        ? '重连中…'
        : collabStateLabel(collabStateValue);
    const headingLink = activeHeadingLinkButton();
    const headingLinkPos = headingLink ? headingLinkPosition(headingLink.el) : null;
    const toolbarGroups = currentToolbarGroups();
    const toolbarRender = planEditorToolbar({
      groups: toolbarGroups,
      orientation: toolbarOrientation,
      available: toolbarAvailableLength(),
      overflowOpen: toolbarOverflowOpen,
    });
    const {
      hiddenToolKeys,
      hasHiddenTools,
      groupHasVisible,
      anyVisibleGroup,
      overflowMenuGroups,
    } = toolbarRender;
    if (toolbarRender.resetOverflow) {
      toolbarOverflowOpen = false;
      toolbarOverflowAnchor = null;
    }
    // Docked width is capped to the slot even when a wider floating width is
    // remembered; the stored preference is kept for the next floating session.
    const renderedToolbarWidth =
      toolbarWidth !== null && toolbarOrientation === 'horizontal'
        ? toolbarPosition
          ? toolbarWidth
          : Math.min(toolbarWidth, renderDockedToolbarWidth())
        : null;
    // The format bar is rendered once and either portaled into the shell's
    // header slot (above the title) or, without a slot, kept inline above the
    // surface as before.
    const toolbar = (
      <EditorToolbar
        groups={toolbarGroups}
        groupHasVisible={groupHasVisible}
        hiddenToolKeys={hiddenToolKeys}
        hasHiddenTools={hasHiddenTools}
        anyVisibleGroup={anyVisibleGroup}
        orientation={toolbarOrientation}
        position={toolbarPosition}
        renderedWidth={renderedToolbarWidth}
        height={toolbarHeight}
        overflowOpen={toolbarOverflowOpen}
        readonly={readonly}
        wrapRef={(node) => {
          toolbarWrapEl = node ?? undefined;
        }}
        onHandlePointerDown={startToolbarDrag}
        onHandlePointerMove={moveToolbarDrag}
        onHandlePointerUp={(event) => endToolbarDrag(event)}
        onHandlePointerCancel={endToolbarDrag}
        onHandleDoubleClick={resetToolbarPosition}
        onHandleKeyDown={handleToolbarHandleKeydown}
        onOverflowClick={(event) => {
          if (!hasHiddenTools) return;
          if (toolbarOverflowOpen) {
            closeToolbarOverflow();
            return;
          }
          toolbarOverflowAnchor = event.currentTarget.getBoundingClientRect();
          toolbarOverflowOpen = true;
          publish();
        }}
        onResizePointerDown={startToolbarResize}
        onResizePointerMove={moveToolbarResize}
        onResizePointerUp={endToolbarResize}
        onResizePointerCancel={endToolbarResize}
        onResizeDoubleClick={handleToolbarReset}
        onResizeKeyDown={handleToolbarResizeKeydown}
      />
    );
    return (
      <div
        className={'znote-editor' + (firstLineIndent ? ' first-line-indent' : '')}
        ref={(node) => {
          rootEl = node ?? undefined;
        }}
        data-linkready={linkReady}
        data-tagready={tagReady}
      >
        {toolbarSlot ? createPortal(toolbar, toolbarSlot) : toolbar}
        {toolbarOverflowOpen && toolbarOverflowAnchor && hasHiddenTools && (
          <ToolbarOverflowMenu
            anchor={toolbarOverflowAnchor}
            orientation={toolbarOrientation}
            groups={overflowMenuGroups}
            onselect={(key) => {
              const anchorRect = toolbarOverflowAnchor;
              toolbarOverflowOpen = false;
              toolbarOverflowAnchor = null;
              publish();
              const item = toolbarGroups
                .flatMap((group) => group.items)
                .find((entry) => entry.key === key);
              if (!item) return;
              if (key === 'table-align') {
                if (anchorRect) {
                  alignPopoverAnchor = {
                    left: anchorRect.left,
                    top: anchorRect.top,
                    right: anchorRect.right,
                    bottom: anchorRect.bottom,
                  };
                  alignPopoverTrigger = null;
                  publish();
                }
                return;
              }
              item.run();
            }}
            onclose={closeToolbarOverflow}
          />
        )}
        {largeLevel !== 'none' && !largeNoticeDismissed && !isLargeDocNoticeDismissed(noteId ?? -1) && (
          <LargeDocBanner
            level={largeLevel}
            size={docSize}
            onSwitchSource={onswitchsource}
            onDismiss={ignoreLargeNotice}
          />
        )}
        <input
          ref={(node) => {
            fileInput = node ?? undefined;
          }}
          className="znote-file-input"
          type="file"
          multiple
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => handleFileInput(e.currentTarget, (files) => void runFiles(files))}
        />
        {['offline', 'connecting', 'error'].includes(collabStateValue) && (
          <div className="collab-reconnect" role="status" data-collab-state={collabStateValue}>
            {collabStatusLabel}
          </div>
        )}
        <section
          className="znote-surface"
          ref={(node) => {
            mountEl = node ?? undefined;
          }}
          aria-label={ariaLabel}
        />
        <div
          className="znote-local-selection"
          aria-hidden="true"
          ref={bindLocalSelectionEl}
        />
        <div
          className="znote-find-caret"
          aria-hidden="true"
          ref={(node) => {
            findCaretEl = node ?? undefined;
          }}
        />
        <div
          className="znote-caret"
          aria-hidden="true"
          ref={(node) => {
            typeCaretEl = node ?? undefined;
          }}
        />
        <div
          className="znote-readonly-caret"
          aria-hidden="true"
          ref={(node) => {
            readonlyCaretEl = node ?? undefined;
          }}
        />
        {headingLink && headingLinkPos && (
          <button
            type="button"
            className="znote-heading-link"
            data-heading-pos={headingLink.pos}
            aria-label={HEADING_LINK_LABEL}
            title={HEADING_LINK_LABEL}
            style={{ left: `${headingLinkPos.left}px`, top: `${headingLinkPos.top}px` }}
            onMouseEnter={cancelHeadingHoverHide}
            onMouseLeave={scheduleHeadingHoverHide}
            onMouseDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              const v = view;
              const node = v?.state.doc.nodeAt(headingLink.pos) ?? headingLink.node;
              if (node && node.type.name === 'heading') copyHeadingLink(node);
            }}
          >
            <Glyph name="link" size={15} />
          </button>
        )}
        {!readonly && blockHandleSnapshot.visible && blockMenu === null && !blockHandleSnapshot.dragging && (
          <button
            type="button"
            className="znote-block-handle"
            data-block-pos={blockHandleSnapshot.blockPos}
            aria-label="块操作与拖动"
            title="点击全选块，拖动移动，右键打开菜单"
            style={{
              left: `${blockHandleSnapshot.left - BLOCK_HANDLE_LEFT_OFFSET}px`,
              top: `${blockHandleTop(blockHandleSnapshot)}px`,
            }}
            onPointerDown={(event) =>
              blockHandleController?.handlePointerDown(event.nativeEvent, event.currentTarget)
            }
            onPointerEnter={() => blockHandleController?.pointerEnterHandle()}
            onPointerLeave={() => blockHandleController?.pointerLeaveHandle()}
            onContextMenu={handleBlockHandleContextMenu}
            onKeyDown={handleBlockHandleKeyDown}
          >
            <Glyph name="grip" size={16} />
          </button>
        )}
        {blockHandleSnapshot.dragging && blockHandleSnapshot.dropTop !== null && (
          <div
            className="znote-block-drop-line"
            aria-hidden="true"
            style={{
              top: `${blockHandleSnapshot.dropTop}px`,
              left: `${blockHandleSnapshot.dropLeft}px`,
              width: `${blockHandleSnapshot.dropWidth}px`,
            }}
          />
        )}
        {blockMenu !== null && !readonly && (
          <BlockHandleMenu
            anchor={blockMenu.anchor}
            blockPos={blockMenu.blockPos}
            onaction={runBlockMenuAction}
            onclose={closeBlockMenu}
          />
        )}
        {find.open && !readonly && (
          <FindReplaceBar
            mode={find.mode}
            query={find.query}
            replacement={find.replacement}
            caseSensitive={find.caseSensitive}
            activeIndex={find.activeIndex}
            total={find.total}
            focusSeq={find.focusSeq}
            onQuery={setFindQuery}
            onReplacement={setFindReplacement}
            onToggleCase={toggleFindCase}
            onNext={() => stepFind(1)}
            onPrev={() => stepFind(-1)}
            onReplace={replaceFindOne}
            onReplaceAll={replaceFindAll}
            onClose={() => closeFind()}
            onModeChange={(mode) => openFind(mode)}
            onToggleReplace={toggleFindReplace}
          />
        )}
        {collabSession && (
          <div className="znote-collab" aria-live="polite">
            <RemoteCursors presence={collabPresence} positions={remoteGeometry} />
            {collabThreads.map((thread) => {
              const point = commentMarkerPoint(thread);
              const { id, body, section } = thread.root;
              return (
                point && (
                  <button
                    key={id}
                    className={'comment-marker' + (focusedThreadId === id ? ' focused' : '')}
                    data-comment-id={id}
                    aria-label={'查看评论：' + body}
                    title={section || body}
                    style={point}
                    onClick={() => {
                      focusedThreadId = id;
                      collabPanelOpen = true;
                      publish();
                    }}
                  />
                )
              );
            })}
          </div>
        )}
        {collabSession && collabSession.supportsComments && collabPanelOpen && (
          <aside className="collab-panel" aria-label="评论面板">
            <CommentThreads
              threads={collabThreads}
              role={collabRole}
              selfAuthor={collabSelfAuthor}
              onreply={replyToThread}
              onresolve={resolveThread}
              ondelete={deleteComment}
            />
          </aside>
        )}
        {linkMenu.open && !!linkMenu.items.length && (
          <LinkCompletionMenu menu={linkMenu} onPick={pickLink} />
        )}
        {tagMenu.open && !!tagMenu.items.length && (
          <TagCompletionMenu menu={tagMenu} onPick={pickTag} />
        )}
        {slashMenu.open && !!slashMenu.items.length ? (
          <SlashCommandMenu
            anchor={slashMenu.anchor}
            items={slashMenu.items}
            active={slashMenu.active}
            onAccept={(index) => slashController?.accept(index)}
          />
        ) : slashMenuClosing ? (
          <SlashCommandMenu
            anchor={slashMenuClosing.anchor}
            items={slashMenuClosing.items}
            active={slashMenuClosing.active}
            onAccept={() => {}}
            leaving
          />
        ) : null}
        {floatBar.visible && !readonly && (
          <SelectionToolbar {...floatBar} oncommand={floatCommand} />
        )}
        {ctxMenu && !readonly && (
          <EditorContextMenu
            key={ctxMenu.token}
            x={ctxMenu.x}
            y={ctxMenu.y}
            groups={ctxMenu.groups}
            oncommand={runContextCommand}
            onclose={(reason) => closeContextMenu({ focusEditor: reason === 'dismiss' })}
          />
        )}
        {alignPopoverAnchor && active['in-table'] === true && (
          <AlignGridPopover
            anchor={alignPopoverAnchor}
            trigger={alignPopoverTrigger}
            align={(active['align-center']
              ? 'center'
              : active['align-right']
                ? 'right'
                : 'left') as TextAlign}
            valign={(active['valign-top']
              ? 'top'
              : active['valign-bottom']
                ? 'bottom'
                : 'middle') as TableValign}
            onpick={(align, valign) => {
              alignPopoverAnchor = null;
              alignPopoverTrigger = null;
              publish();
              exec(setTableAlignmentCommand(align, valign));
            }}
            onclose={() => {
              alignPopoverAnchor = null;
              alignPopoverTrigger = null;
              publish();
            }}
          />
        )}
        {hover && hover.kind === 'note' && HoverPreview && dbPath && (
          <NoteHoverCard
            left={hover.left}
            top={hover.top}
            anchorTop={hover.anchorTop ?? null}
            onMouseEnter={keepHoverOpen}
            onMouseLeave={() => scheduleHoverClose()}
            onOpen={openHoverNote}
          >
            <HoverPreview key={hover.noteId} dbPath={dbPath} noteId={hover.noteId} api={linkApi} />
          </NoteHoverCard>
        )}
        {hover && hover.kind === 'note-missing' && (
          <MissingNoteHoverCard
            left={hover.left}
            top={hover.top}
            anchorTop={hover.anchorTop ?? null}
            title={hover.title}
            onMouseEnter={keepHoverOpen}
            onMouseLeave={() => scheduleHoverClose()}
          />
        )}
        {hover && hover.kind === 'url' && (
          <UrlHoverOverlay
            hover={hover}
            readonly={readonly}
            onOpen={openHoverUrl}
            onSave={saveHoverUrl}
            onEditingChange={setHoverEditing}
            onFocusEditor={() => view?.focus()}
            onMouseEnter={() => {
              hoverCardHovered = true;
              keepHoverOpen();
            }}
            onMouseLeave={() => {
              hoverCardHovered = false;
              scheduleHoverClose();
            }}
          />
        )}
        {linkRequest && (
          <Dialog
            config={linkRequest.config}
            onconfirm={(value, extra) => settlePrompt([value, ...extra])}
            oncancel={() => settlePrompt(null)}
          />
        )}
      </div>
    );
  }
  return {
    mount,
    update,
    render,
    commands: {
      onlinePeople,
      applyRemoteDocument,
      remoteCursorPos,
      scrollToPosition,
      scrollToBlockAnchor,
      editorNoteId,
      selectRange,
      insertPlainText,
      typeText,
      refreshAttachments,
    },
  };
}

export default function Editor({ ref, ...props }: Props & { ref?: Ref<EditorHandle> }) {
  const [, invalidate] = useReducer((n) => n + 1, 0);
  const [session] = useState(() => createEditorSession(props, invalidate));
  useImperativeHandle(ref, () => session.commands, [session]);
  useLayoutEffect(session.mount, [session]);
  useLayoutEffect(() => session.update(props));
  return session.render(props);
}
