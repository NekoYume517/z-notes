import { Fragment, useState, useLayoutEffect, useReducer, useImperativeHandle, type Ref, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import Glyph from '../../design/Glyph';
import type { IconName } from '../../design/icon/icons';
import Dialog from '../../components/Dialog';
import './Editor.css';
import { filesOf, type AttachmentFile } from './attachment';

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
import { EditorState, TextSelection, type Command } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history, undo, redo } from 'prosemirror-history';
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
import {
  createExternalLinkHrefTransaction,
  externalLinkAt,
  externalLinkRunAtRange,
  externalLinkRuns,
  type ExternalLinkHit,
} from './externalLink';
import UrlHoverCard from './UrlHoverCard';
import { buildKeymap } from './commands/keymap';
import {
  toggleBold,
  toggleItalic,
  toggleStrike,
  toggleInlineCode,
  removeLink,
  isSelectionInLink,
} from './commands/marks';
import { setHeading, toggleBlockquote, toggleCodeBlock, insertHr, insertTable } from './commands/block';
import {
  insertRowAbove,
  insertRowBelow,
  insertColumnLeft,
  insertColumnRight,
  deleteRow,
  deleteColumn,
  deleteTable,
  findTableContext,
} from './commands/table';
import { toggleBulletList, toggleOrderedList, toggleTaskList } from './commands/lists';
import { createNodeViews } from './nodeviews';
// N95: Markdown-as-you-type input rules, the `/` slash menu and the selection
// floating toolbar. Input rules run through a `handleTextInput` prop; the
// slash menu is a plugin; the floating toolbar is driven by selection state.
import { markdownTextInput } from './inputRules';
import SlashCommandMenu from './SlashCommandMenu';
import { createSlashMenu, type SlashMenuController, type SlashSuggestionState } from './slashMenu';
import SelectionToolbar from './SelectionToolbar';
import EditorContextMenu from './EditorContextMenu';
import {
  buildEditorContextMenu,
  contextMenuDisabledForSelection,
  type EditorContextMenuCommand,
  type EditorContextMenuGroup,
} from './contextMenu';
import { type TableCommandId } from './tableCommands';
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
import { TOOLBAR_TOOL_SIZE, planToolbarOverflow } from './toolbarOverflow';
import ToolbarOverflowMenu from './ToolbarOverflowMenu';
import RemoteCursors from '../collab/RemoteCursors';
import CommentThreads from '../collab/CommentThreads';
import { CollabSession, type CollabRoomConfig } from '../collab/collabSession';
import { tauriCollabBridge, type CollabHostBridge } from '../collab/collabBridge';
import {
  clampSelection,
  decodeCursor,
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
  importFilesWithNotice,
  importPathsWithNotice,
  isPointInsideRect,
  pasteIntent,
  type AttachmentTarget,
  type ImportNotice,
} from './attachment';
import { tauriEvents } from '../../ipc/bindings';
import {
  classifyDoc,
  dismissLargeDocNotice,
  isLargeDocNoticeDismissed,
  largeDocMessage,
  type DocSize,
} from './large-doc';

interface Props {
  /** Optional starting document; the editor defaults to one empty paragraph. */
  initialDoc?: PMNode;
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
  /** Open the note behind a `[[wiki link]]` (hover card click); wired by the shell. */
  onopenlink?: (noteId: number) => void;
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

/**
 * Internal importance weights for the format toolbar. Visual order is fixed by
 * `toolbarGroups`; when the bar shrinks, the lowest-weight tools move into the
 * "更多" menu first. Ties (and unknown keys) fall back to hiding later tools.
 */
const TOOLBAR_TOOL_WEIGHTS: Partial<Record<IconName, number>> = {
  undo: 100,
  redo: 96,
  bold: 92,
  italic: 88,
  bullet: 84,
  ordered: 82,
  h1: 80,
  h2: 78,
  link: 74,
  inlinecode: 68,
  h3: 64,
  task: 60,
  strike: 56,
  quote: 52,
  codeblock: 48,
  table: 44,
  attachment: 30,
  hr: 20,
};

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
  let { onchange, onopenlink, openUrl, onpresence, collab } = props;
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
  let collabSession: CollabSession | null = null;
  let collabPresence: Presence[] = [];
  let collabThreads: CommentThread[] = [];
  let collabStateValue: CollabState = 'idle';
  let collabTick = 0;
  let collabPanelOpen = false;
  let focusedThreadId: string | null = null;
  let collabUnsub: (() => void) | null = null;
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
    return (
      collabSession?.role === 'write' && (collabStateValue === 'online' || collabStateValue === 'syncing')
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
  /** Tallest the URL card gets (with its inline error row) when flipping. */
  const URL_HOVER_CARD_HEIGHT = 96;
  const URL_HOVER_CARD_WIDTH = 340;
  type HoverState =
    | { kind: 'note'; noteId: number; left: number; top: number }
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
  let notice: ImportNotice | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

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
  function dockedToolbarWidth(): number {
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
    const items = toolbarGroups.reduce((sum, group) => sum + group.items.length, 0);
    const groupCount = toolbarGroups.filter((group) => group.items.length > 0).length;
    const comments = collabSession ? (canComment() ? 2 : 1) * TOOLBAR_TOOL_SIZE + 8 : 0;
    return 20 + items * TOOLBAR_TOOL_SIZE + Math.max(0, groupCount - 1) * 8 + comments;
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

  /**
   * Space available to tool groups along the main axis (content box, excluding
   * the toolbar's own padding and move handle). 0 means "not measured yet":
   * every tool stays visible (jsdom / first paint).
   */
  function toolbarAvailableLength(): number {
    if (toolbarOrientation === 'vertical') {
      const host = toolbarHostBounds();
      if (!host) return toolbarHeight !== null ? Math.max(0, toolbarHeight - 20) : 0;
      const top = toolbarPosition?.top ?? host.top;
      const hostMax = host.bottom - TOOLBAR_EDGE_MARGIN - top - 20;
      const chosen = toolbarHeight !== null ? toolbarHeight - 20 : hostMax;
      const available = hostMax > 0 ? Math.min(chosen, hostMax) : chosen;
      return available > 0 ? available : 0;
    }
    // Docked: the toolbar can never exceed the single-line header slot, even
    // if a larger floating width is remembered. Floating: no upper limit.
    if (!toolbarPosition) {
      const slotWidth = dockedToolbarWidth();
      const wrapWidth = toolbarWidth !== null ? Math.min(toolbarWidth, slotWidth) : slotWidth;
      if (wrapWidth <= 0) return 0;
      return Math.max(0, wrapWidth - 28);
    }
    if (toolbarWidth === null) return Number.POSITIVE_INFINITY;
    return Math.max(0, toolbarWidth - 28);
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
  const assetResolver =
    resolveAssetUrl ??
    (dbPath
      ? createAssetResolver(dbPath, noteDir)
      : (href: string | null | undefined) => href?.trim() || null);
  function showNotice(next: ImportNotice | null): void {
    if (noticeTimer !== undefined) {
      clearTimeout(noticeTimer);
      noticeTimer = undefined;
    }
    notice = next;
    publish();
    if (next === null) return;
    noticeTimer = setTimeout(
      () => {
        notice = null;
        publish();
        noticeTimer = undefined;
      },
      next.severity === 'success' ? 2600 : 6000,
    );
  }

  function attachmentTarget(): AttachmentTarget | null {
    const path = dbPath?.trim() ?? '';
    if (path.length === 0) return null;
    if (noteId === undefined || noteId === null || !Number.isFinite(noteId)) return null;
    return { dbPath: path, noteId };
  }

  async function runFiles(files: ArrayLike<AttachmentFile>): Promise<void> {
    const v = view;
    if (!v || files.length === 0) return;
    const target = attachmentTarget();
    if (target === null) {
      showNotice({ severity: 'error', message: '尚未打开笔记，无法添加附件' });
      return;
    }
    try {
      const batch = await importFilesWithNotice(v, editorSchema, target, files);
      showNotice(batch.notice);
    } catch (cause) {
      showNotice({
        severity: 'error',
        message: `附件导入失败：${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }
  }

  async function runPaths(paths: readonly string[]): Promise<void> {
    const v = view;
    if (!v || paths.length === 0) return;
    const target = attachmentTarget();
    if (target === null) {
      showNotice({ severity: 'error', message: '尚未打开笔记，无法添加附件' });
      return;
    }
    try {
      const batch = await importPathsWithNotice(v, editorSchema, target, paths);
      showNotice(batch.notice);
    } catch (cause) {
      showNotice({
        severity: 'error',
        message: `附件导入失败：${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }
  }

  /** Put the caret where the user dropped, so attachments land at the pointer. */
  function placeCaretAt(editorView: EditorView, clientX: number, clientY: number): void {
    const coords = editorView.posAtCoords({ left: clientX, top: clientY });
    if (!coords) return;
    const selection = TextSelection.near(editorView.state.doc.resolve(coords.pos));
    editorView.dispatch(editorView.state.tr.setSelection(selection));
  }

  function handlePaste(_editorView: EditorView, event: ClipboardEvent): boolean {
    const intent = pasteIntent(event.clipboardData);
    // Some clipboard sources fill only `items`, not `files`; fall back to the
    // file items so a screenshot paste is still imported.
    const files = intent.handled ? intent.files : clipboardFiles(event.clipboardData);
    if (files.length === 0) return false;
    event.preventDefault();
    void runFiles(files);
    return true;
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

  interface ToolbarItem {
    key: IconName;
    label: string;
    run: () => void;
    active?: () => boolean;
  }

  function exec(command: Command): void {
    const v = view;
    if (!v) return;
    command(v.state, (tr) => v.dispatch(tr), v);
    v.focus();
  }

  function markActive(state: EditorState, name: 'strong' | 'em' | 'strike' | 'code'): boolean {
    const selection = state.selection;
    const type = editorSchema.marks[name];
    if (selection.empty) {
      return type.isInSet(state.storedMarks ?? selection.$from.marks()) != null;
    }
    return state.doc.rangeHasMark(selection.from, selection.to, type);
  }

  function inNode(state: EditorState, name: string): boolean {
    const from = state.selection.$from;
    for (let depth = from.depth; depth > 0; depth -= 1) {
      if (from.node(depth).type === editorSchema.nodes[name]) return true;
    }
    return false;
  }

  function headingActive(state: EditorState, level: number): boolean {
    const from = state.selection.$from;
    return from.parent.type === editorSchema.nodes.heading && Number(from.parent.attrs.level) === level;
  }

  function refresh(state: EditorState): void {
    active = {
      bold: markActive(state, 'strong'),
      italic: markActive(state, 'em'),
      strike: markActive(state, 'strike'),
      code: markActive(state, 'code'),
      link: isSelectionInLink(state, editorSchema),
      h1: headingActive(state, 1),
      h2: headingActive(state, 2),
      h3: headingActive(state, 3),
      blockquote: inNode(state, 'blockquote'),
      bullet: inNode(state, 'bullet_list'),
      ordered: inNode(state, 'ordered_list'),
      task: inNode(state, 'task_list'),
      codeblock: inNode(state, 'code_block'),
    };
    refreshFloating();
    publish();
  }

  /** Run one table-structure command from the context menu. */
  function tableCommand(id: TableCommandId): void {
    switch (id) {
      case 'insert-row-above':
        exec(insertRowAbove(editorSchema));
        break;
      case 'insert-row-below':
        exec(insertRowBelow(editorSchema));
        break;
      case 'insert-col-left':
        exec(insertColumnLeft(editorSchema));
        break;
      case 'insert-col-right':
        exec(insertColumnRight(editorSchema));
        break;
      case 'delete-row':
        exec(deleteRow(editorSchema));
        break;
      case 'delete-col':
        exec(deleteColumn(editorSchema));
        break;
      case 'delete-table':
        exec(deleteTable(editorSchema));
        break;
    }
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
    const singleBlock = state.selection.$from.sameParent(state.selection.$to);
    floatBar = {
      visible: true,
      left: anchor.left,
      top: anchor.top,
      active: {
        bold: markActive(state, 'strong'),
        italic: markActive(state, 'em'),
        strike: markActive(state, 'strike'),
        code: markActive(state, 'code'),
        link: isSelectionInLink(state, editorSchema),
      },
      disabled: singleBlock
        ? {}
        : { link: '跨段落选区暂不支持添加链接' },
    };
  }

  /** Run one floating-toolbar command against the current selection. */
  function floatCommand(id: FloatingCommandId): void {
    switch (id) {
      case 'bold':
        exec(toggleBold(editorSchema));
        break;
      case 'italic':
        exec(toggleItalic(editorSchema));
        break;
      case 'strike':
        exec(toggleStrike(editorSchema));
        break;
      case 'code':
        exec(toggleInlineCode(editorSchema));
        break;
      case 'link':
        void runLink();
        break;
    }
    refreshFloating();
  }

  /** Esc hides the floating toolbar without disturbing the selection. */
  function onWindowKeydown(event: KeyboardEvent): void {
    // The context menu owns every key while it is open (Escape closes it).
    if (ctxMenu !== null) return;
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

    // The selection floating toolbar must not overlap the menu; the refresh
    // helper also keeps it hidden while `ctxMenu` is set.
    hideFloatBar();

    const state = editorView.state;
    ctxMenuToken += 1;
    ctxMenu = {
      x,
      y,
      token: ctxMenuToken,
      groups: buildEditorContextMenu(
        active,
        contextMenuDisabledForSelection(state.selection),
        { inTable: findTableContext(state) !== null },
      ),
    };
    publish();
    return true;
  }

  /** Run one command from the context menu, then close it and refocus. */
  function runContextCommand(id: EditorContextMenuCommand): void {
    const v = view;
    // Refocus the editor before the command runs: `exec` focuses anyway, and
    // for the link prompt this leaves the Dialog with the editor as its
    // previous-focus target so cancelling returns the caret there.
    closeContextMenu({ focusEditor: true });
    if (!v) return;
    switch (id) {
      case 'undo':
        exec(undo);
        break;
      case 'redo':
        exec(redo);
        break;
      case 'h1':
        exec(setHeading(editorSchema, 1));
        break;
      case 'h2':
        exec(setHeading(editorSchema, 2));
        break;
      case 'h3':
        exec(setHeading(editorSchema, 3));
        break;
      case 'bold':
        exec(toggleBold(editorSchema));
        break;
      case 'italic':
        exec(toggleItalic(editorSchema));
        break;
      case 'strike':
        exec(toggleStrike(editorSchema));
        break;
      case 'code':
        exec(toggleInlineCode(editorSchema));
        break;
      case 'codeblock':
        exec(toggleCodeBlock(editorSchema));
        break;
      case 'quote':
        exec(toggleBlockquote(editorSchema));
        break;
      case 'ordered':
        exec(toggleOrderedList(editorSchema));
        break;
      case 'bullet':
        exec(toggleBulletList(editorSchema));
        break;
      case 'task':
        exec(toggleTaskList(editorSchema));
        break;
      case 'table':
        exec(insertTable(editorSchema));
        break;
      case 'hr':
        exec(insertHr(editorSchema));
        break;
      case 'link':
        void runLink();
        break;
      case 'attachment':
        pickAttachment();
        break;
      case 'insert-row-above':
      case 'insert-row-below':
      case 'insert-col-left':
      case 'insert-col-right':
      case 'delete-row':
      case 'delete-col':
      case 'delete-table':
        tableCommand(id);
        break;
    }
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
    insertLink(href, text);
  }

  /** Replace the selection (or the caret) with `text` linked to `href`. */
  function insertLink(href: string, text: string): void {
    const v = view;
    if (!v) return;
    const { from, to } = v.state.selection;
    // Keep the selected text (and its inline marks) when the user accepted the
    // prefilled display text; otherwise the edit replaces the selection.
    const replace = from === to || text !== v.state.doc.textBetween(from, to, ' ');
    const tr = replace ? v.state.tr.insertText(text, from, to) : v.state.tr;
    const end = replace ? from + text.length : to;
    tr.addMark(from, end, editorSchema.marks.link.create({ href }));
    tr.setSelection(TextSelection.create(tr.doc, from, end));
    v.dispatch(tr);
    v.focus();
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

  /**
   * Find where an open URL card's link went in a remotely folded document.
   * Matches the link by href + text first, then by text alone (so an href-only
   * change resyncs), and only falls back to the same href when not editing;
   * returns null to close when the link cannot be identified.
   */
  function resolveRemoteHoverTarget(
    before: EditorState,
    afterDoc: PMNode,
    map: (pos: number) => number,
  ): ExternalLinkHit | null | undefined {
    if (hover === null || hover.kind !== 'url') return undefined;
    const hoverUrl = hover.url;
    const runs = externalLinkRuns(afterDoc, before.schema.marks.link);
    if (runs.length === 0) return null;
    const mappedFrom = map(hover.from);
    const mappedTo = map(hover.to);
    const textOf = (run: ExternalLinkHit): string => {
      try {
        return afterDoc.textBetween(run.from, run.to, '\n', '\n');
      } catch {
        return '';
      }
    };
    let oldText = '';
    try {
      oldText = before.doc.textBetween(hover.from, hover.to, '\n', '\n');
    } catch {
      oldText = '';
    }
    const distance = (run: ExternalLinkHit): number =>
      Math.abs(run.from - mappedFrom) + Math.abs(run.to - mappedTo);
    const closest = (list: ExternalLinkHit[]): ExternalLinkHit =>
      list.reduce((best, run) => (distance(run) < distance(best) ? run : best));

    const sameUrlAndText = runs.filter(
      (run) => run.url === hoverUrl && (oldText.length === 0 || textOf(run) === oldText),
    );
    if (sameUrlAndText.length > 0) return closest(sameUrlAndText);
    if (oldText.length > 0) {
      const sameText = runs.filter((run) => textOf(run) === oldText);
      if (sameText.length > 0) return closest(sameText);
    }
    if (!hoverEditing) {
      const sameUrl = runs.filter((run) => run.url === hoverUrl);
      if (sameUrl.length > 0) return closest(sameUrl);
    }
    return null;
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
    armHover({ kind: 'note', hit, key: `note:${hit.from}:${hit.title}` });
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
      return current !== null && current.from === hit.from && current.title === hit.title;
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
    if (noteId === null || token !== hoverToken) return;
    // Re-check the pointer after the async lookup: a throttled trailing miss
    // may only be processed later, and a card for a left link is wrong.
    if (!pointerStillOnLink(hit)) return;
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
    let left = lastPointer.x;
    let top = lastPointer.y + 16;
    try {
      const start = v.coordsAtPos(hit.from);
      const end = v.coordsAtPos(hit.to);
      left = Math.min(start.left, end.left);
      top = Math.max(start.bottom, end.bottom) + 6;
    } catch {
      // No layout (jsdom): fall back to the pointer position.
    }
    hover = { kind: 'note', noteId, left, top };
    hoverEditing = false;
    hoverCardHovered = false;
    publish();
  }

  /** Show the URL card below the external link (flipping above if needed). */
  function showUrlHover(hit: ExternalLinkHit, token: number): void {
    const v = view;
    if (!v || token !== hoverToken) return;
    if (!pointerStillOnUrl(hit)) return;
    let left = lastPointer.x;
    let top = lastPointer.y + 16;
    let anchorTop: number | null = null;
    let above = false;
    try {
      const start = v.coordsAtPos(hit.from);
      const end = v.coordsAtPos(hit.to);
      left = Math.min(start.left, end.left);
      top = Math.max(start.bottom, end.bottom) + 6;
      anchorTop = Math.min(start.top, end.top);
    } catch {
      // No layout (jsdom): fall back to the pointer position.
    }
    if (typeof window !== 'undefined') {
      if (window.innerWidth > 0) {
        left = Math.max(8, Math.min(left, window.innerWidth - URL_HOVER_CARD_WIDTH - 8));
      }
      if (window.innerHeight > 0 && top + URL_HOVER_CARD_HEIGHT > window.innerHeight) {
        // Flip above by the card's bottom edge so a growing error row never
        // clips off the bottom of the viewport.
        if (anchorTop !== null && anchorTop - 6 - URL_HOVER_CARD_HEIGHT >= 8) {
          above = true;
          top = anchorTop - 6;
        } else {
          top = Math.max(8, window.innerHeight - URL_HOVER_CARD_HEIGHT - 8);
        }
      }
    }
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

  function onSurfaceScroll(): void {
    // A scroll invalidates the menu's fixed anchor; dismiss it before the
    // floating bar is recomputed below.
    if (ctxMenu !== null) closeContextMenu();
    // The overlay anchors to viewport coordinates, so a scroll moves every
    // remote caret and comment marker; repaint them with the surface.
    collabTick += 1;
    publish();
    // The floating toolbar anchors to the selection, which scrolls with the
    // text; recompute its position (or hide it if it no longer applies).
    refreshFloating();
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
  }

  function openHoverNote(): void {
    const target = hover;
    hover = null;
    hoverEditing = false;
    hoverCardHovered = false;
    publish();
    hoverKey = null;
    cancelHoverClose();
    if (target && target.kind === 'note') onopenlink?.(target.noteId);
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
    const inMenu =
      target instanceof Element &&
      (target.closest('.znote-link-menu') !== null ||
        target.closest('.znote-tag-menu') !== null ||
        target.closest('.znote-slash-menu') !== null ||
        target.closest('.znote-floating') !== null ||
        target.closest('.znote-context-menu') !== null);
    if (inMenu) return;
    if (linkMenu.open) linkController?.close();
    if (tagMenu.open) tagController?.close();
    if (slashMenu.open) slashController?.close();
    if (ctxMenu !== null) closeContextMenu();
  }

  const toolbarGroups: { label: string; items: ToolbarItem[] }[] = [
    {
      label: '文本样式',
      items: [
        { key: 'undo', label: '撤销 (Ctrl+Z)', run: () => exec(undo) },
        { key: 'redo', label: '重做 (Ctrl+Shift+Z)', run: () => exec(redo) },

        {
          key: 'h1',
          label: '标题 1',
          run: () => exec(setHeading(editorSchema, 1)),
          active: () => active.h1 === true,
        },
        {
          key: 'h2',
          label: '标题 2',
          run: () => exec(setHeading(editorSchema, 2)),
          active: () => active.h2 === true,
        },
        {
          key: 'h3',
          label: '标题 3',
          run: () => exec(setHeading(editorSchema, 3)),
          active: () => active.h3 === true,
        },

        {
          key: 'bold',
          label: '粗体 (Ctrl+B)',
          run: () => exec(toggleBold(editorSchema)),
          active: () => active.bold === true,
        },
        {
          key: 'italic',
          label: '斜体 (Ctrl+I)',
          run: () => exec(toggleItalic(editorSchema)),
          active: () => active.italic === true,
        },
        {
          key: 'strike',
          label: '删除线 (Ctrl+U)',
          run: () => exec(toggleStrike(editorSchema)),
          active: () => active.strike === true,
        },
        {
          key: 'inlinecode',
          label: '行内代码',
          run: () => exec(toggleInlineCode(editorSchema)),
          active: () => active.code === true,
        },

        {
          key: 'codeblock',
          label: '代码块',
          run: () => exec(toggleCodeBlock(editorSchema)),
          active: () => active.codeblock === true,
        },
        {
          key: 'quote',
          label: '引用',
          run: () => exec(toggleBlockquote(editorSchema)),
          active: () => active.blockquote === true,
        },
      ],
    },
    {
      label: '列表',
      items: [
        {
          key: 'ordered',
          label: '有序列表',
          run: () => exec(toggleOrderedList(editorSchema)),
          active: () => active.ordered === true,
        },
        {
          key: 'bullet',
          label: '无序列表',
          run: () => exec(toggleBulletList(editorSchema)),
          active: () => active.bullet === true,
        },
        {
          key: 'task',
          label: '任务列表',
          run: () => exec(toggleTaskList(editorSchema)),
          active: () => active.task === true,
        },
      ],
    },
    {
      label: '插入',
      items: [
        { key: 'table', label: '表格', run: () => exec(insertTable(editorSchema)) },
        { key: 'hr', label: '分割线', run: () => exec(insertHr(editorSchema)) },
        { key: 'link', label: '链接 (Ctrl+K)', run: runLink, active: () => active.link === true },
        { key: 'attachment', label: '附件', run: pickAttachment },
      ],
    },
  ];

  function onlinePeople(): string {
    return collabPresence.length ? presenceSummary(collabPresence) : '';
  }

  function applyCollabSnapshot(session: CollabSession): void {
    const snapshot = session.snapshot;
    collabPresence = snapshot.presence.slice();
    collabThreads = snapshot.threads.slice();
    collabStateValue = snapshot.state;
    collabTick += 1;
    onpresence?.(
      collabPresence.map((person) => ({
        id: person.clientId,
        name: person.displayName || '用户 ' + person.clientId,
        color: person.color,
      })),
    );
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
    return domPointAt(Math.max(0, Math.min(v.state.doc.content.size, pos)));
  }

  function toggleCommentPanel(): void {
    if (!collabSession) return;
    collabPanelOpen = !collabPanelOpen;
    publish();
  }

  /** Create a thread at the current selection (write + connected only). */
  async function addCommentAtSelection(): Promise<void> {
    const v = view;
    const session = collabSession;
    if (!v || !session || !canComment()) return;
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
      showNotice({ severity: 'error', message: '评论没有发出：协作连接已断开' });
      return;
    }
    collabPanelOpen = true;
    publish();
  }

  function replyToThread(rootId: string, body: string): void {
    const created = collabSession?.reply(rootId, body);
    if (collabSession && created === null) {
      showNotice({ severity: 'error', message: '回复没有发出：协作连接已断开' });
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
    return [config.docId, config.serverUrl, config.token, config.role, config.displayName].join('\u0000');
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

  function stopCollaboration(): void {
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
    if (session) onpresence?.([]);
    publish();
  }

  function startCollaboration(config: CollabRoomConfig): void {
    const session = new CollabSession({
      ...config,
      onRemoteUpdate: (update) => {
        void applyRemoteUpdateFromPeer(update);
      },
    });
    collabSession = session;
    collabUnsub = session.subscribe(() => applyCollabSnapshot(session));
    applyCollabSnapshot(session);
    session.connect();
    // A read-only share may watch and move its caret, but must not type: make
    // the surface non-editable so there is no write entry at all.
    if (session.role === 'read') {
      closeContextMenu();
      view?.setProps({ editable: () => false });
    }
  }

  /**
   * Fold a document the shell re-read after a remote change into the live view.
   *
   * The whole content is replaced in one transaction (so the editor keeps its
   * state, history and the collaboration session), the local caret is carried
   * across by mapping its text, and every cached peer caret is remapped the same
   * way — that is what makes a peer's cursor "follow" the text instead of
   * drifting when somebody else edits.
   */
  function applyRemoteDocument(doc: PMNode): void {
    const v = view;
    if (!v || v.state.doc.eq(doc)) return;
    const before = v.state.doc;
    const map = docRemapper(before, doc);
    const previous = v.state.selection;
    const tr = v.state.tr.replaceWith(0, before.content.size, doc.content);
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
    remoteHoverTarget = resolveRemoteHoverTarget(v.state, doc, map);
    remoteApplyInFlight = true;
    try {
      v.dispatch(tr);
    } finally {
      remoteApplyInFlight = false;
      remoteHoverTarget = undefined;
    }
    collabSession?.applyLocalMapping(map);
    collabTick += 1;
    if (moved && collabSession) {
      // Keep peers in step with the caret we just moved to.
      const selection = v.state.selection;
      collabSession.sendSelection(
        encodeCursor({ anchor: selection.anchor, head: selection.head }),
        sectionForPos(v.state.doc, selection.head),
      );
    }
  }

  /** Viewport point for a document position, relative to the editor root. */
  function domPointAt(pos: number): { left: number; top: number } | null {
    const v = view;
    if (!v) return null;
    try {
      const clamped = Math.max(0, Math.min(v.state.doc.content.size, Math.trunc(pos)));
      const coords = v.coordsAtPos(clamped);
      const rect = rootEl?.getBoundingClientRect();
      return { left: coords.left - (rect?.left ?? 0), top: coords.top - (rect?.top ?? 0) };
    } catch {
      return null;
    }
  }

  /** Where a collaborator's caret currently sits, or `null` if unresolvable. */
  function remotePoint(presence: Presence): { left: number; top: number } | null {
    void collabTick;
    const v = view;
    if (!v || !presence.cursor) return null;
    const decoded = decodeCursor(presence.cursor);
    if (!decoded) return null;
    return domPointAt(clampSelection(decoded, v.state.doc.content.size).head);
  }

  /**
   * The document position a peer's cached caret currently resolves to.
   *
   * Exposed so a host (and the DOM tests) can verify that a remote caret stayed
   * anchored to the same text across a remote edit, which the on-screen pixel
   * position cannot express.
   */
  function remoteCursorPos(clientId: number): number | null {
    void collabTick;
    const presence = collabPresence.find((item) => item.clientId === clientId);
    const v = view;
    if (!presence?.cursor || !v) return null;
    const decoded = decodeCursor(presence.cursor);
    return decoded ? clampSelection(decoded, v.state.doc.content.size).head : null;
  }

  function scrollToPosition(pos: number): void {
    const v = view;
    if (!v) return;
    const clamped = Math.max(0, Math.min(v.state.doc.content.size, pos));
    const selection = TextSelection.near(v.state.doc.resolve(clamped));
    v.dispatch(v.state.tr.setSelection(selection).scrollIntoView());
    v.focus();
  }

  /**
   * Select a document range (used by the floating-toolbar tests and by any host
   * that needs to drive a selection programmatically). Dispatches a real
   * transaction so the toolbar and collaboration broadcast react normally.
   */
  function selectRange(from: number, to: number): void {
    const v = view;
    if (!v) return;
    const limit = v.state.doc.content.size;
    const anchor = Math.max(0, Math.min(limit, from));
    const head = Math.max(0, Math.min(limit, to));
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, anchor, head)));
    v.focus();
  }

  /**
   * Insert plain text at the caret in one transaction.
   *
   * Exported for hosts and for the DOM tests that exercise typing-driven
   * behaviour (`[[` autocomplete) without a real keyboard.
   */
  function insertPlainText(text: string): void {
    const v = view;
    if (!v || text.length === 0) return;
    const { from, to } = v.state.selection;
    v.dispatch(v.state.tr.insertText(text, from, to));
    v.focus();
  }

  /**
   * Type `text` one character at a time through the same path the browser uses:
   * each character is offered to the Markdown input-rule handler first, then
   * inserted normally if no rule took it. Exposed for hosts and the DOM tests
   * that exercise "convert as you type" without a real keyboard.
   */
  function typeText(text: string): void {
    const v = view;
    if (!v || text.length === 0) return;
    for (const ch of text) {
      const { from, to } = v.state.selection;
      if (markdownTextInput(v, from, to, ch)) continue;
      v.dispatch(v.state.tr.insertText(ch, from, to));
    }
    v.focus();
  }

  function mount() {
    mounted = true;
    window.addEventListener('pointerdown', onWindowPointerDown);
    window.addEventListener('keydown', onWindowKeydown);
    if (!mountEl) return;

    // The shell scrolls one shared container around the title, created-at row
    // and body; standalone mounts keep listening on the surface itself.
    scrollTargetEl = rootEl?.closest<HTMLElement>('.editor-scroll') ?? mountEl;
    scrollTargetEl.addEventListener('scroll', onSurfaceScroll, { passive: true });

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
        onAttachment: () => pickAttachment(),
      },
    });

    const startState = EditorState.create({
      schema: editorSchema,
      doc: initialDoc ?? createEmptyDoc(),
      plugins: [
        slashController.plugin,
        history(),
        keymap(
          buildKeymap(editorSchema, {
            // Ctrl+K outside a link opens the same prompt as the toolbar; the
            // link toggle inside a link is handled by the command itself.
            onInsertLink: () => void runLink(),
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
          const prevSelection = v.state.selection;
          const next = v.state.apply(tr);
          v.updateState(next);
          if (tr.docChanged && !hoverSaveInFlight && hover !== null && hover.kind === 'url') {
            if (remoteApplyInFlight) {
              if (remoteHoverTarget !== undefined) applyUrlHoverRange(next, remoteHoverTarget);
            } else {
              syncUrlHoverAfterTransaction(next, (pos, assoc) => tr.mapping.map(pos, assoc));
            }
          }
          refresh(next);
          if (collabSession && !remoteApplyInFlight) {
            if (!next.selection.eq(prevSelection)) {
              collabSession.sendSelection(
                encodeCursor({ anchor: next.selection.anchor, head: next.selection.head }),
                sectionForPos(next.doc, next.selection.head),
              );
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
    refresh(startState);
    viewReady = true;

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
      void import('./linkPlugin')
        .then((kit) => {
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
          editorView.updateState(
            editorView.state.reconfigure({
              plugins: [linkController.plugin, ...editorView.state.plugins],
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
      scrollTargetEl?.removeEventListener('scroll', onSurfaceScroll);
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
      if (noticeTimer !== undefined) {
        clearTimeout(noticeTimer);
        noticeTimer = undefined;
      }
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
      stopCollaboration();
      activeRoomKey = null;
      viewReady = false;
      editorView?.destroy();
      view = null;
    };
  }
  function update(next: Props) {
    ({ onchange, onopenlink, openUrl, onpresence, collab } = next);
    const nextToolbarSlot = next.toolbarSlot ?? null;
    toolbarSlotEl = nextToolbarSlot;
    if (toolbarObserver && observedToolbarSlot !== nextToolbarSlot) {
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

  function render({ bodyBytes, bodyLines, onswitchsource, ariaLabel = '笔记正文', toolbarSlot }: Props) {
    const docSize: DocSize = { bytes: bodyBytes ?? 0, lines: bodyLines ?? 0 };
    const largeLevel = classifyDoc(docSize);
    const collabRole = collabSession?.role ?? 'read';
    const collabSelfAuthor = collabSession?.displayName ?? '';
    const readonly = !!collabSession && collabRole === 'read';
    const collabCanComment = canComment();
    const collabStatusLabel =
      collabStateValue === 'offline' || collabStateValue === 'connecting'
        ? '重连中…'
        : collabStateLabel(collabStateValue);
    function tool(item: ToolbarItem | undefined, collapsed = false) {
      if (!item) return null;
      const pressed = item.active?.() === true;
      return (
        <button
          type="button"
          key={item.key}
          className={
            'znote-tool' + (pressed ? ' pressed' : '') + (collapsed ? ' collapsed' : '')
          }
          data-role={item.key}
          aria-label={item.label}
          title={item.label}
          aria-pressed={item.active ? pressed : undefined}
          aria-hidden={collapsed || undefined}
          tabIndex={collapsed ? -1 : undefined}
          disabled={readonly}
          onClick={() => item.run()}
        >
          <Glyph name={item.key} />
        </button>
      );
    }
    function comments() {
      if (!collabSession) return null;
      return (
        <>
          {collabCanComment && (
            <button
              type="button"
              className="znote-tool"
              data-role="comment-add"
              aria-label="添加评论"
              title="添加评论"
              onClick={() => void addCommentAtSelection()}
            >
              <Glyph name="comment-add" />
            </button>
          )}
          <button
            type="button"
            className={'znote-tool collab-toggle' + (collabPanelOpen ? ' pressed' : '')}
            data-role="comment"
            aria-label="评论"
            title="评论"
            aria-pressed={collabPanelOpen}
            onClick={toggleCommentPanel}
          >
            <Glyph name="comment" />
            {!!collabThreads.length && <span className="comment-count">{collabThreads.length}</span>}
          </button>
        </>
      );
    }
    const toolbarCommentCount = collabSession ? (collabCanComment ? 2 : 1) : 0;
    const toolbarCommentReserve =
      toolbarCommentCount > 0
        ? toolbarCommentCount * TOOLBAR_TOOL_SIZE + (toolbarOrientation === 'vertical' ? 8 : 9)
        : 0;
    const toolbarAvailable = toolbarAvailableLength();
    const toolbarPlan = planToolbarOverflow(
      toolbarGroups,
      toolbarOrientation,
      toolbarAvailable > 0 ? Math.max(1, toolbarAvailable - toolbarCommentReserve) : 0,
      (item: ToolbarItem) => TOOLBAR_TOOL_WEIGHTS[item.key] ?? 0,
    );
    const hiddenToolbarItems = toolbarPlan.hiddenGroups.flatMap((group) => group.items);
    const hiddenToolKeys = new Set(hiddenToolbarItems.map((item) => item.key));
    const hasHiddenTools = hiddenToolbarItems.length > 0;
    const groupHasVisible = toolbarGroups.map((group) =>
      group.items.some((item) => !hiddenToolKeys.has(item.key)),
    );
    const anyVisibleGroup = groupHasVisible.some(Boolean);
    if (!hasHiddenTools && toolbarOverflowOpen) {
      toolbarOverflowOpen = false;
      toolbarOverflowAnchor = null;
    }
    const overflowMenuGroups = toolbarPlan.hiddenGroups.map((group) => ({
      label: group.label,
      items: group.items.map((item) => ({
        key: item.key,
        label: item.label,
        active: item.active ? item.active() === true : undefined,
      })),
    }));
    // Docked width is capped to the slot even when a wider floating width is
    // remembered; the stored preference is kept for the next floating session.
    const renderedToolbarWidth =
      toolbarWidth !== null && toolbarOrientation === 'horizontal'
        ? toolbarPosition
          ? toolbarWidth
          : Math.min(toolbarWidth, dockedToolbarWidth())
        : null;
    // The format bar is rendered once and either portaled into the shell's
    // header slot (above the title) or, without a slot, kept inline above the
    // surface as before.
    const toolbar = (
      <div
        className={
          'znote-toolbar-wrap' +
          (toolbarOrientation === 'vertical' ? ' vertical' : '') +
          (toolbarPosition ? ' floating' : '')
        }
        style={
          toolbarPosition ||
          renderedToolbarWidth !== null ||
          (toolbarHeight !== null && toolbarOrientation === 'vertical')
            ? {
                ...(toolbarPosition ? { left: toolbarPosition.left, top: toolbarPosition.top } : {}),
                ...(renderedToolbarWidth !== null
                  ? { width: renderedToolbarWidth }
                  : {}),
                ...(toolbarHeight !== null && toolbarOrientation === 'vertical'
                  ? { height: toolbarHeight }
                  : {}),
              }
            : undefined
        }
        ref={(node) => {
          toolbarWrapEl = node ?? undefined;
        }}
      >
        <button
          type="button"
          className="znote-toolbar-handle"
          aria-label="移动格式工具栏"
          title="拖动移动工具栏，双击回到顶部"
          onPointerDown={startToolbarDrag}
          onPointerMove={moveToolbarDrag}
          onPointerUp={(event) => endToolbarDrag(event)}
          onPointerCancel={endToolbarDrag}
          onDoubleClick={resetToolbarPosition}
          onKeyDown={handleToolbarHandleKeydown}
        >
          <Glyph name="grip" />
        </button>
        <div
          className={'znote-toolbar' + (toolbarOrientation === 'vertical' ? ' vertical' : '')}
          role="toolbar"
          aria-label="格式工具栏"
          aria-orientation={toolbarOrientation}
        >
          {toolbarGroups.map((group, groupIndex) => {
            const hasVisible = groupHasVisible[groupIndex];
            const showSeparator =
              hasVisible && groupHasVisible.slice(0, groupIndex).some(Boolean);
            return (
              <Fragment key={group.label}>
                {groupIndex > 0 && (
                  <span
                    className={'znote-toolbar-sep' + (showSeparator ? '' : ' collapsed')}
                    aria-hidden="true"
                  />
                )}
                <div className="znote-tool-group" role="group" aria-label={group.label}>
                  {group.items.map((item) => tool(item, hiddenToolKeys.has(item.key)))}
                </div>
              </Fragment>
            );
          })}
          <span
            className={
              'znote-toolbar-sep' +
              (hasHiddenTools && anyVisibleGroup ? '' : ' collapsed')
            }
            aria-hidden="true"
          />
          <div
            className="znote-tool-group znote-toolbar-overflow-group"
            role={hasHiddenTools ? 'group' : undefined}
            aria-label={hasHiddenTools ? '更多' : undefined}
            aria-hidden={hasHiddenTools ? undefined : true}
          >
            <button
              type="button"
              className={
                'znote-tool znote-toolbar-overflow' +
                (toolbarOverflowOpen ? ' open' : '') +
                (hasHiddenTools ? '' : ' collapsed')
              }
              data-role="overflow"
              aria-haspopup="menu"
              aria-expanded={toolbarOverflowOpen}
              aria-label="更多工具"
              title="更多工具"
              aria-hidden={!hasHiddenTools || undefined}
              tabIndex={hasHiddenTools ? undefined : -1}
              disabled={readonly}
              onClick={(event) => {
                if (!hasHiddenTools) return;
                if (toolbarOverflowOpen) {
                  closeToolbarOverflow();
                  return;
                }
                toolbarOverflowAnchor = event.currentTarget.getBoundingClientRect();
                toolbarOverflowOpen = true;
                publish();
              }}
            >
              <Glyph name="more" />
            </button>
          </div>
          {collabSession && (
            <>
              <span
                className={
                  'znote-toolbar-sep' +
                  (anyVisibleGroup || hasHiddenTools ? '' : ' collapsed')
                }
                aria-hidden="true"
              />
              <div className="znote-tool-group" role="group" aria-label="评论">
                {comments()}
              </div>
            </>
          )}
        </div>
        <div
          className="znote-toolbar-resize"
          role="separator"
          aria-orientation={toolbarOrientation === 'vertical' ? 'horizontal' : 'vertical'}
          aria-label={
            toolbarOrientation === 'vertical' ? '调整格式工具栏高度' : '调整格式工具栏宽度'
          }
          title={
            toolbarOrientation === 'vertical'
              ? '上下拖动调整高度，向右上角拖动恢复横排，双击恢复自适应高度'
              : '左右拖动调整宽度，向下拖动切换竖排，双击恢复自适应'
          }
          tabIndex={0}
          onPointerDown={startToolbarResize}
          onPointerMove={moveToolbarResize}
          onPointerUp={endToolbarResize}
          onPointerCancel={endToolbarResize}
          onDoubleClick={handleToolbarReset}
          onKeyDown={handleToolbarResizeKeydown}
        />
      </div>
    );
    return (
      <div
        className="znote-editor"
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
              toolbarOverflowOpen = false;
              toolbarOverflowAnchor = null;
              publish();
              toolbarGroups
                .flatMap((group) => group.items)
                .find((item) => item.key === key)
                ?.run();
            }}
            onclose={closeToolbarOverflow}
          />
        )}
        {largeLevel !== 'none' && !largeNoticeDismissed && !isLargeDocNoticeDismissed(noteId ?? -1) && (
          <div
            className={'znote-large-doc' + (largeLevel === 'huge' ? ' znote-large-doc-huge' : '')}
            data-level={largeLevel}
            role="status"
            aria-live="polite"
          >
            <span className="znote-large-doc-text">{largeDocMessage(largeLevel, docSize)}</span>
            {largeLevel === 'large' && onswitchsource && (
              <button className="znote-large-doc-action" onClick={onswitchsource}>
                切到源码模式
              </button>
            )}
            <button className="znote-large-doc-dismiss" onClick={ignoreLargeNotice}>
              忽略
            </button>
          </div>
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
        {notice && (
          <div
            className={'znote-notice' + (notice.severity === 'error' ? ' znote-notice-error' : '')}
            data-severity={notice.severity}
            role="status"
            aria-live="polite"
          >
            <span className="znote-notice-text">{notice.message}</span>
            <button className="znote-notice-dismiss" aria-label="关闭提示" onClick={() => showNotice(null)}>
              ×
            </button>
          </div>
        )}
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
        {collabSession && (
          <div className="znote-collab" aria-live="polite">
            <RemoteCursors presence={collabPresence} positions={remotePoint} />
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
        {collabSession && collabPanelOpen && (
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
          <div
            className="znote-link-menu"
            role="listbox"
            aria-label="链接补全"
            style={{ left: linkMenu.anchor?.left ?? 0, top: linkMenu.anchor?.bottom ?? 0 }}
          >
            {linkMenu.items.map((item, index) => (
              <button
                key={item.note_id}
                className={'znote-link-option' + (index === linkMenu.active ? ' active' : '')}
                role="option"
                aria-selected={index === linkMenu.active}
                data-note-id={item.note_id}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickLink(index);
                }}
                onClick={() => pickLink(index)}
              >
                {item.title}
              </button>
            ))}
            <span className="znote-link-hint" aria-hidden="true">
              ↑↓ 选择 · Enter 插入 · Esc 关闭
            </span>
          </div>
        )}
        {tagMenu.open && !!tagMenu.items.length && (
          <div
            className="znote-tag-menu"
            role="listbox"
            aria-label="标签补全"
            style={{ left: tagMenu.anchor?.left ?? 0, top: tagMenu.anchor?.bottom ?? 0 }}
          >
            {tagMenu.items.map((item, index) => (
              <button
                key={item.path}
                className={'znote-tag-option' + (index === tagMenu.active ? ' active' : '')}
                role="option"
                aria-selected={index === tagMenu.active}
                data-tag-path={item.path}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickTag(index);
                }}
                onClick={() => pickTag(index)}
              >
                <span
                  className="znote-tag-dot"
                  style={{ background: item.color ?? 'var(--color-text-subtle)' }}
                />
                <span className="znote-tag-name">{item.path}</span>
              </button>
            ))}
            <span className="znote-tag-hint" aria-hidden="true">
              ↑↓ 选择 · Enter 插入 · Esc 关闭
            </span>
          </div>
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
        {hover && hover.kind === 'note' && HoverPreview && dbPath && (
          <div
            className="znote-link-hover"
            style={{ left: hover.left, top: hover.top }}
            role="button"
            tabIndex={0}
            aria-label="打开笔记预览"
            onMouseEnter={keepHoverOpen}
            onMouseLeave={() => scheduleHoverClose()}
            onClick={openHoverNote}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openHoverNote();
              }
            }}
          >
            <HoverPreview key={hover.noteId} dbPath={dbPath} noteId={hover.noteId} api={linkApi} />
          </div>
        )}
        {hover && hover.kind === 'url' && (
          <div
            className="znote-link-hover znote-url-hover"
            style={
              hover.above
                ? { left: hover.left, top: hover.top, transform: 'translateY(-100%)' }
                : { left: hover.left, top: hover.top }
            }
            role="group"
            aria-label="外部链接"
            onMouseEnter={() => {
              hoverCardHovered = true;
              keepHoverOpen();
            }}
            onMouseLeave={() => {
              hoverCardHovered = false;
              scheduleHoverClose();
            }}
          >
            <div className="hover-card znote-url-card">
              <UrlHoverCard
                key={hover.id}
                url={hover.url}
                readonly={readonly}
                onOpen={openHoverUrl}
                onSave={saveHoverUrl}
                onEditingChange={setHoverEditing}
                onFocusEditor={() => view?.focus()}
              />
            </div>
          </div>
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
      selectRange,
      insertPlainText,
      typeText,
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
