<script module lang="ts">
  /**
   * File-input and paste payload handling (N45 rework).
   *
   * Kept in the module script so the tests can call the exact code the
   * component runs: `Editor.svelte` exports these, and `onFileInput` /
   * `handlePaste` are thin wrappers around them.
   */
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
  export function clipboardFiles(
    carrier: ClipboardCarrier | null | undefined,
  ): AttachmentFile[] {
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
</script>

<script lang="ts">
  /**
   * Z-Notes ProseMirror editor core (N13).
   *
   * Mounts an EditorState/EditorView over the independent `editorSchema`, with a
   * token-styled toolbar and the keyboard map from `./commands/keymap`.
   *
   * This component is meant to be loaded on demand (dynamic `import()`), never
   * statically from `main.ts`/`index.html`, so its ProseMirror runtime stays out
   * of the first-paint bundle. Nothing here imports it eagerly.
   */
  import { onMount, tick, untrack, type Component } from 'svelte';
  import { EditorState, TextSelection, type Command } from 'prosemirror-state';
  import { EditorView } from 'prosemirror-view';
  import { history, undo, redo } from 'prosemirror-history';
  import { keymap } from 'prosemirror-keymap';
  import { baseKeymap } from 'prosemirror-commands';
  import type { Node as PMNode } from 'prosemirror-model';

  import type { LinksApi } from '../links/linksApi';
  import type {
    LinkCompletionController,
    LinkSuggestionState,
    WikiLinkHit,
  } from './linkPlugin';
  import type { TagsApi } from '../tags/tagsApi';
  import type { TagCompletionController, TagSuggestionState } from './tagPlugin';

  import Dialog from '../../components/Dialog.svelte';
  import {
    resolvePromptConfig,
    type PromptDialogConfig,
    type ResolvedPromptConfig,
  } from '../../components/promptDialog';
  import { createEmptyDoc, editorSchema } from './schema';
  import { buildKeymap } from './commands/keymap';
  import { toggleBold, toggleItalic, toggleStrike, toggleInlineCode, removeLink, isSelectionInLink } from './commands/marks';
  import { setHeading, toggleBlockquote, toggleCodeBlock, insertHr, insertTable } from './commands/block';
  import { toggleBulletList, toggleOrderedList, toggleTaskList } from './commands/lists';
  import { createNodeViews } from './nodeviews';
  // N95: Markdown-as-you-type input rules, the `/` slash menu and the selection
  // floating toolbar. Input rules run through a `handleTextInput` prop; the
  // slash menu is a plugin; the floating toolbar is driven by selection state.
  import { markdownTextInput } from './inputRules';
  import {
    createSlashMenu,
    type SlashMenuController,
    type SlashSuggestionState,
  } from './slashMenu';
  import FloatingToolbar from './FloatingToolbar.svelte';
  import {
    floatingToolbarAnchor,
    floatingToolbarVisible,
    type FloatingCommandId,
  } from './floatingToolbar';
  // N86: real-time collaboration. The session owns the socket, the presence
  // mirror and the comment replica; this component feeds it the local
  // selection (as ProseMirror positions) and renders what comes back.
  import { ICONS, type IconName } from '../../design/icon/icons';
  import RemoteCursors from '../collab/RemoteCursors.svelte';
  import CommentThreads from '../collab/CommentThreads.svelte';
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
    /** Custom "open" handler for attachment cards (PDF / files). */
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
  }

  let {
    initialDoc,
    ariaLabel = '笔记正文',
    dbPath,
    noteId,
    noteDir,
    bodyBytes,
    bodyLines,
    onswitchsource,
    resolveAssetUrl,
    onchange,
    openUrl,
    onopenlink,
    linkApi,
    tagApi,
    collab,
    collabBridge = tauriCollabBridge,
  }: Props = $props();

  /**
   * Large-note banner (N59).
   *
   * `large` (above 1 MiB or 5000 lines) is the only level shown here: a `huge`
   * note never mounts this rich surface on open — the shell opens it in source
   * mode and shows the banner there. Should the user force the rich surface
   * back for a huge note, the same banner still renders (message only).
   */
  const docSize = $derived<DocSize>({ bytes: bodyBytes ?? 0, lines: bodyLines ?? 0 });
  const largeLevel = $derived(classifyDoc(docSize));
  let largeNoticeDismissed = $state(false);
  const largeNoticeVisible = $derived(
    largeLevel !== 'none' &&
      !largeNoticeDismissed &&
      !isLargeDocNoticeDismissed(noteId ?? -1),
  );

  function ignoreLargeNotice(): void {
    largeNoticeDismissed = true;
    dismissLargeDocNotice(noteId ?? -1);
  }

  let mountEl: HTMLElement | undefined;
  let fileInput: HTMLInputElement | undefined;
  let view: EditorView | null = null;
  /** Outer element; the collaboration overlay positions against it. */
  let rootEl: HTMLElement | undefined;

  /* Collaboration state (N86). Mirrors the session snapshot into runes so the
     overlay and the reconnect banner re-render on every change. */
  let collabSession = $state<CollabSession | null>(null);
  let collabPresence = $state<Presence[]>([]);
  let collabThreads = $state<CommentThread[]>([]);
  let collabStateValue = $state<CollabState>('idle');
  let collabTick = $state(0);
  /** Whether the comment rail is on screen (N87). */
  let collabPanelOpen = $state(false);
  /** The thread whose marker was last clicked, for a visible highlight. */
  let focusedThreadId = $state<string | null>(null);
  let collabUnsub: (() => void) | null = null;
  /** Set once the ProseMirror view exists; the room effect waits for it. */
  let viewReady = $state(false);
  /** Identity of the room currently open, so a changed prop restarts cleanly. */
  let activeRoomKey: string | null = null;
  /**
   * True while a remote document is being folded in.
   *
   * That transaction must not be treated as a local edit (no autosave mark, no
   * local-edit cursor remap): the host reloads the note and passes the merged
   * document, and the cursors are remapped by text instead.
   */
  let remoteApplyInFlight = false;
  const collabRole = $derived(collabSession ? collabSession.role : 'read');
  /**
   * This session's own comment name (N89). The panel offers resolve/delete only
   * on comments whose server-assigned author matches it; the server enforces
   * the same rule with a private identity key.
   */
  const collabSelfAuthor = $derived(collabSession ? collabSession.displayName : '');
  /**
   * Whether the "new comment" entry may do anything: a writer on a live room.
   * A read-only share gets no creation entry at all, and a disconnected room
   * cannot accept one (nothing is queued).
   */
  const collabCanComment = $derived(
    collabSession !== null &&
      collabRole === 'write' &&
      (collabStateValue === 'online' || collabStateValue === 'syncing'),
  );
  const collabStatusLabel = $derived(
    collabStateValue === 'offline' || collabStateValue === 'connecting'
      ? '重连中…'
      : collabStateLabel(collabStateValue),
  );

  /** Wiki-link autocomplete (N76), loaded lazily after mount. */
  const HOVER_OPEN_DELAY = 300;
  const HOVER_CLOSE_DELAY = 200;
  /** Hit tests run at most once per this interval while the pointer moves. */
  const HOVER_MOVE_THROTTLE = 80;
  let lastHitTestAt = 0;
  let linkKit: typeof import('./linkPlugin') | null = null;
  let linkController: LinkCompletionController | null = null;
  let linkReady = $state(false);
  let linkMenu = $state<LinkSuggestionState>({
    open: false,
    items: [],
    active: 0,
    anchor: null,
  });
  /** The hover card currently shown (note id + viewport anchor). */
  let hover = $state<{ noteId: number; left: number; top: number } | null>(null);
  let HoverPreview = $state<Component<{
    dbPath: string;
    noteId: number;
    api?: LinksApi;
  }> | null>(null);
  let hoverKey: string | null = null;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let hoverCloseTimer: ReturnType<typeof setTimeout> | undefined;
  /** Trailing hit test owed at the end of the current throttle window. */
  let hoverMoveTrailing: ReturnType<typeof setTimeout> | undefined;
  let hoverToken = 0;
  let lastPointer = { x: 0, y: 0 };

  /** Inline `#tag` autocomplete (N79), loaded lazily after mount. */
  let tagController: TagCompletionController | null = null;
  let tagReady = $state(false);
  let tagMenu = $state<TagSuggestionState>({
    open: false,
    items: [],
    active: 0,
    anchor: null,
  });

  /* N95: the `/` slash menu snapshot (the plugin mirrors its state here). */
  let slashMenu = $state<SlashSuggestionState>({
    open: false,
    query: '',
    items: [],
    active: 0,
    anchor: null,
  });
  let slashController: SlashMenuController | null = null;

  /* N95: the selection floating toolbar (position + which marks are active). */
  let floatBar = $state<{
    visible: boolean;
    left: number;
    top: number;
    active: Record<string, boolean>;
  }>({ visible: false, left: 0, top: 0, active: {} });

  let active = $state<Record<string, boolean>>({});
  let notice = $state<ImportNotice | null>(null);
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  /* ------------------------------------------------------------------------ *
   * Responsive format bar (N91 rework).
   *
   * The full row of 18 tools needs ~554px; on a narrow editor column it would
   * overflow with several buttons silently cut off. Below the breakpoint the
   * headings and the low-frequency insert actions move into explicit menus
   * ("文本样式" / "列表" / "更多") so the primary formatting stays on screen and
   * nothing is hidden without an entry. The threshold is checked against the
   * *editor column* width (not the viewport): the column is what the toolbar
   * actually has to fit in, and it shrinks when the detail drawer opens.
   * A zero/unknown width (e.g. jsdom before layout) keeps the full row, so the
   * component's default DOM is unchanged for tests and screen readers.
   * ------------------------------------------------------------------------ */
  const COMPACT_TOOLBAR_BREAKPOINT = 600;
  let compactTools = $state(false);
  /** True while the full (wide) toolbar scrolls horizontally; drives the fade. */
  let toolbarScrollable = $state(false);
  /** Which compact menu is open, if any. */
  let openMenu = $state<'style' | 'list' | 'more' | null>(null);
  let toolbarEl = $state<HTMLElement | undefined>(undefined);
  let toolbarObserver: ResizeObserver | undefined;

  /** The tools moved into the compact menus (order is the menu order). */
  const COMPACT_MENUS: ReadonlyArray<{
    id: 'style' | 'list' | 'more';
    label: string;
    icon: IconName;
    keys: readonly IconName[];
  }> = [
    { id: 'style', label: '文本样式', icon: 'h1', keys: ['h1', 'h2', 'h3', 'codeblock', 'quote'] },
    { id: 'list', label: '列表', icon: 'bullet', keys: ['ordered', 'bullet', 'task'] },
    { id: 'more', label: '更多', icon: 'more', keys: ['table', 'hr', 'link', 'attachment'] },
  ];
  /** Tools that stay directly on the compact bar (the reading/typing core). */
  const COMPACT_INLINE: readonly IconName[] = ['undo', 'redo', 'bold', 'italic', 'strike', 'inlinecode'];

  /** Recompute compact mode + whether the wide bar scrolls, after layout. */
  async function updateToolbarMetrics(): Promise<void> {
    const width = rootEl?.clientWidth ?? 0;
    const nextCompact = width > 0 && width < COMPACT_TOOLBAR_BREAKPOINT;
    if (nextCompact !== compactTools) {
      compactTools = nextCompact;
      // Wait for the branch to swap before measuring the new toolbar.
      await tick();
    }
    const el = toolbarEl;
    toolbarScrollable = !!el && el.scrollWidth > el.clientWidth + 1;
  }

  /** Toggle one of the compact dropdown menus. */
  function toggleMenu(id: 'style' | 'list' | 'more'): void {
    openMenu = openMenu === id ? null : id;
  }

  function closeMenus(): void {
    openMenu = null;
  }

  /** The link prompt currently on screen, or `null`; the caller awaits it. */
  let linkRequest = $state<{
    config: ResolvedPromptConfig;
    resolve: (values: string[] | null) => void;
  } | null>(null);

  /** Open the in-app dialog and resolve with one value per field. */
  function askPrompt(config: PromptDialogConfig): Promise<string[] | null> {
    return new Promise((resolve) => {
      linkRequest = { config: resolvePromptConfig(config), resolve };
    });
  }

  function settlePrompt(values: string[] | null): void {
    const request = linkRequest;
    linkRequest = null;
    request?.resolve(values);
  }

  /** Resolve stored hrefs to `asset:` URLs for the open vault. */
  let assetResolver = $derived.by(
    (): ((href: string | null | undefined) => string | null) => {
      if (resolveAssetUrl) return resolveAssetUrl;
      if (dbPath) return createAssetResolver(dbPath, noteDir);
      return (href) => {
        const raw = (href ?? '').trim();
        return raw.length > 0 ? raw : null;
      };
    },
  );

  function showNotice(next: ImportNotice | null): void {
    if (noticeTimer !== undefined) {
      clearTimeout(noticeTimer);
      noticeTimer = undefined;
    }
    notice = next;
    if (next === null) return;
    noticeTimer = setTimeout(
      () => {
        notice = null;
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

  function onFileInput(event: Event): void {
    const input = event.currentTarget;
    if (!(input instanceof HTMLInputElement)) return;
    // `takePickedFiles` copies before resetting: clearing `value` empties the
    // live FileList in place, so reading it after the reset loses the files.
    handleFileInput(input, (files) => void runFiles(files));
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
    return (
      from.parent.type === editorSchema.nodes.heading &&
      Number(from.parent.attrs.level) === level
    );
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
  }

  /* ------------------------------------------------------------------------ */
  /* Selection floating toolbar (N95)                                          */
  /* ------------------------------------------------------------------------ */

  function hideFloatBar(): void {
    if (!floatBar.visible) return;
    floatBar = { visible: false, left: 0, top: 0, active: {} };
  }

  /**
   * Recompute the floating toolbar from the current selection.
   *
   * Called after every transaction and scroll: the bar follows the selection,
   * shows the active inline marks, and disappears when there is no single-block
   * text selection or no layout to anchor against.
   */
  function refreshFloating(): void {
    const v = view;
    if (!v) {
      hideFloatBar();
      return;
    }
    const state = v.state;
    if (!floatingToolbarVisible(state)) {
      hideFloatBar();
      return;
    }
    const anchor: { left: number; top: number } = floatingToolbarAnchor(
      v,
      state.selection.from,
      state.selection.to,
    ) ?? { left: 8, top: 0 };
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
    if (floatBar.visible && event.key === 'Escape') {
      hideFloatBar();
    }
  }


  async function runLink(): Promise<void> {
    const v = view;
    if (!v) return;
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
    // A pending dwell can no longer open the card once the pointer has left.
    cancelHoverOpen();
    // Invalidate a pending "open" so a slow lookup cannot show a stale card.
    hoverToken += 1;
    if (hoverCloseTimer !== undefined) return;
    hoverCloseTimer = setTimeout(() => {
      hoverCloseTimer = undefined;
      hover = null;
      hoverKey = null;
    }, delay);
  }

  function keepHoverOpen(): void {
    cancelHoverClose();
  }

  /** Arm the 300 ms dwell timer for a link under the pointer. */
  function armHover(hit: WikiLinkHit): void {
    const key = `${hit.from}:${hit.title}`;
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
      hoverKey = null;
    }
    const token = ++hoverToken;
    hoverKey = key;
    hoverTimer = setTimeout(() => {
      hoverTimer = undefined;
      void showHover(hit, token);
    }, HOVER_OPEN_DELAY);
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
        card = (await import('../links/NoteHoverPreview.svelte')).default;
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
    hover = { noteId, left, top };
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
    const v = view;
    const kit = linkKit;
    if (!v || !kit) return;
    let coords: { pos: number; inside: number } | null = null;
    try {
      coords = v.posAtCoords({ left: clientX, top: clientY });
    } catch {
      // No layout engine (jsdom) — nothing to hover.
      return;
    }
    const hit = coords && coords.inside >= 0 ? kit.wikiLinkAt(v.state, coords.pos) : null;
    if (hit) {
      armHover(hit);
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
  function onSurfaceMouseLeave(): void {
    // A trailing hit test would otherwise fire after the pointer is gone.
    cancelHoverMoveTrailing();
    if (hover !== null || hoverTimer !== undefined || hoverKey !== null) {
      scheduleHoverClose();
    }
  }

  function onSurfaceScroll(): void {
    // The overlay anchors to viewport coordinates, so a scroll moves every
    // remote caret and comment marker; repaint them with the surface.
    collabTick += 1;
    // The floating toolbar anchors to the selection, which scrolls with the
    // text; recompute its position (or hide it if it no longer applies).
    refreshFloating();
    // Cancel whatever is showing *or still pending*: a scroll under a waiting
    // pointer must not let a stale dwell pop a card, and the card's fixed
    // anchor is stale as soon as the surface scrolls.
    if (hover === null && hoverTimer === undefined && hoverKey === null) return;
    cancelHoverMoveTrailing();
    cancelHoverClose();
    cancelHoverOpen();
    hover = null;
    hoverKey = null;
    hoverToken += 1;
  }

  function openHoverNote(): void {
    const target = hover;
    hover = null;
    hoverKey = null;
    cancelHoverClose();
    if (target) onopenlink?.(target.noteId);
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
        target.closest('.znote-menu') !== null);
    if (inMenu) return;
    if (openMenu !== null) closeMenus();
    if (linkMenu.open) linkController?.close();
    if (tagMenu.open) tagController?.close();
    if (slashMenu.open) slashController?.close();
  }

  const toolbarGroups: { label: string; items: ToolbarItem[] }[] = [
    { label: '文本样式', items: [
      { key: 'undo', label: '撤销 (Ctrl+Z)', run: () => exec(undo) },
      { key: 'redo', label: '重做 (Ctrl+Shift+Z)', run: () => exec(redo) },

      { key: 'h1', label: '标题 1', run: () => exec(setHeading(editorSchema, 1)), active: () => active.h1 === true },
      { key: 'h2', label: '标题 2', run: () => exec(setHeading(editorSchema, 2)), active: () => active.h2 === true },
      { key: 'h3', label: '标题 3', run: () => exec(setHeading(editorSchema, 3)), active: () => active.h3 === true },

      { key: 'bold', label: '粗体 (Ctrl+B)', run: () => exec(toggleBold(editorSchema)), active: () => active.bold === true },
      { key: 'italic', label: '斜体 (Ctrl+I)', run: () => exec(toggleItalic(editorSchema)), active: () => active.italic === true },
      { key: 'strike', label: '删除线 (Ctrl+U)', run: () => exec(toggleStrike(editorSchema)), active: () => active.strike === true },
      { key: 'inlinecode', label: '行内代码', run: () => exec(toggleInlineCode(editorSchema)), active: () => active.code === true },

      { key: 'codeblock', label: '代码块', run: () => exec(toggleCodeBlock(editorSchema)), active: () => active.codeblock === true },
      { key: 'quote', label: '引用', run: () => exec(toggleBlockquote(editorSchema)), active: () => active.blockquote === true },
    ] },
    { label: '列表', items: [
      { key: 'ordered', label: '有序列表', run: () => exec(toggleOrderedList(editorSchema)), active: () => active.ordered === true },
      { key: 'bullet', label: '无序列表', run: () => exec(toggleBulletList(editorSchema)), active: () => active.bullet === true },
      { key: 'task', label: '任务列表', run: () => exec(toggleTaskList(editorSchema)), active: () => active.task === true },
    ] },
    { label: '插入', items: [
      { key: 'table', label: '表格', run: () => exec(insertTable(editorSchema)) },
      { key: 'hr', label: '分割线', run: () => exec(insertHr(editorSchema)) },
      { key: 'link', label: '链接 (Ctrl+K)', run: runLink, active: () => active.link === true },
      { key: 'attachment', label: '附件', run: pickAttachment },
    ] },
  ];

  /** Fast lookup for one tool by its icon key (used by the compact menus). */
  const TOOL_BY_KEY: ReadonlyMap<IconName, ToolbarItem> = new Map(
    toolbarGroups.flatMap((group) => group.items.map((item) => [item.key, item] as const)),
  );
  function toolByKey(key: IconName): ToolbarItem | undefined {
    return TOOL_BY_KEY.get(key);
  }

  /**
   * Scroll the editor to a document position (the outline panel passes the
   * `pos` of a heading). Exported so a host can bind the component instance and
   * keep outline navigation without reaching into ProseMirror itself.
   */
  /** Push a session snapshot into the reactive mirrors. */
  export function onlinePeople(): string {
    return collabPresence.length ? presenceSummary(collabPresence) : "";
  }

  function applyCollabSnapshot(session: CollabSession): void {
    const snapshot = session.snapshot;
    collabPresence = snapshot.presence.slice();
    collabThreads = snapshot.threads.slice();
    collabStateValue = snapshot.state;
    collabTick += 1;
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
  }

  /** Create a thread at the current selection (write + connected only). */
  async function addCommentAtSelection(): Promise<void> {
    const v = view;
    const session = collabSession;
    if (!v || !session || !collabCanComment) return;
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
    return [config.docId, config.serverUrl, config.token, config.role, config.displayName].join(
      '\u0000',
    );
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
    if (session.role === 'read') view?.setProps({ editable: () => false });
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
  export function applyRemoteDocument(doc: PMNode): void {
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
    remoteApplyInFlight = true;
    try {
      v.dispatch(tr);
    } finally {
      remoteApplyInFlight = false;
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
  export function remoteCursorPos(clientId: number): number | null {
    void collabTick;
    const presence = collabPresence.find((item) => item.clientId === clientId);
    const v = view;
    if (!presence?.cursor || !v) return null;
    const decoded = decodeCursor(presence.cursor);
    return decoded ? clampSelection(decoded, v.state.doc.content.size).head : null;
  }

  export function scrollToPosition(pos: number): void {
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
  export function selectRange(from: number, to: number): void {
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
  export function insertPlainText(text: string): void {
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
  export function typeText(text: string): void {
    const v = view;
    if (!v || text.length === 0) return;
    for (const ch of text) {
      const { from, to } = v.state.selection;
      if (markdownTextInput(v, from, to, ch)) continue;
      v.dispatch(v.state.tr.insertText(ch, from, to));
    }
    v.focus();
  }

  onMount(() => {
    if (!mountEl) return;

    // N95: the slash-menu plugin owns its own key handling (↑/↓/Enter/Esc while
    // open), so it is the first plugin — ahead of the format keymap and the base
    // keymap — to take the keys before anything else sees them.
    slashController = createSlashMenu({
      onChange: (state) => {
        slashMenu = state;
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
          mouseleave() {
            // Leaving the surface starts the 200 ms close grace; the hover card
            // (rendered outside the surface) cancels it on mouseenter.
            onSurfaceMouseLeave();
            return false;
          },
        },
        dispatchTransaction(tr) {
          const v = editorView;
          if (!v) return;
          const prevSelection = v.state.selection;
          const next = v.state.apply(tr);
          v.updateState(next);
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

    // N91: measure the editor column so the format bar can switch between the
    // full row and the compact menus, and keep the overflow fade honest.
    void updateToolbarMetrics();
    if (typeof ResizeObserver !== 'undefined' && rootEl) {
      toolbarObserver = new ResizeObserver(() => void updateToolbarMetrics());
      toolbarObserver.observe(rootEl);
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
            },
          });
          editorView.updateState(
            editorView.state.reconfigure({
              plugins: [linkController.plugin, ...editorView.state.plugins],
            }),
          );
          linkReady = true;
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
            },
          });
          editorView.updateState(
            editorView.state.reconfigure({
              plugins: [tagController.plugin, ...editorView.state.plugins],
            }),
          );
          tagReady = true;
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
      disposed = true;
      toolbarObserver?.disconnect();
      toolbarObserver = undefined;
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
      linkController = null;
      linkKit = null;
      linkReady = false;
      tagController = null;
      tagReady = false;
      slashController = null;
      slashMenu = { open: false, query: '', items: [], active: 0, anchor: null };
      floatBar = { visible: false, left: 0, top: 0, active: {} };
      stopCollaboration();
      activeRoomKey = null;
      viewReady = false;
      editorView?.destroy();
      view = null;
    };
  });

  /**
   * Open, replace or close the room as the host re-resolves the identity.
   *
   * The shell clears the descriptor when the connection drops or the account
   * signs out, so the socket, the overlay and the editable flag all go with it;
   * a changed token or server restarts the session against the new room.
   */
  $effect(() => {
    const config = collab ?? null;
    const key = roomKeyOf(config);
    if (!viewReady) return;
    if (key === activeRoomKey) return;
    activeRoomKey = key;
    untrack(() => {
      stopCollaboration();
      if (config) startCollaboration(config);
    });
  });

  // Re-measure the format bar's overflow whenever its content can change (the
  // compact/wide branch swaps, or a collaboration entry appears/disappears).
  $effect(() => {
    void compactTools;
    void collabSession;
    void collabThreads.length;
    void toolbarEl;
    if (viewReady) void updateToolbarMetrics();
  });
</script>

{#snippet toolIcon(name: IconName)}
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    {#each ICONS[name].paths as path}
      <path d={path} />
    {/each}
  </svg>
{/snippet}

<svelte:window onpointerdown={onWindowPointerDown} onkeydown={onWindowKeydown} />

<div class="znote-editor" bind:this={rootEl} data-linkready={linkReady ? 'true' : 'false'} data-tagready={tagReady ? 'true' : 'false'}>
  <div class="znote-toolbar-wrap" class:scrollable={toolbarScrollable && !compactTools}>
    {#if compactTools}
      <!-- Narrow editor column: the primary formatting stays on the bar, the
           headings and low-frequency insert actions move into explicit menus
           (see COMPACT_MENUS). flex-wrap means it can never overflow silently:
           in the worst case it takes a second row instead of clipping. -->
      <div
        class="znote-toolbar compact"
        role="toolbar"
        aria-label="格式工具栏"
        bind:this={toolbarEl}
        onscroll={() => void updateToolbarMetrics()}
      >
        <div class="znote-tool-group" role="group" aria-label="文本样式">
          {#each COMPACT_INLINE as key (key)}
            {@const item = toolByKey(key)}
            {#if item}
              <button
                type="button"
                class="znote-tool"
                class:pressed={item.active?.() === true}
                data-role={item.key}
                aria-label={item.label}
                aria-pressed={item.active ? item.active() === true : undefined}
                title={item.label}
                disabled={collabSession !== null && collabRole === 'read'}
                onclick={item.run}
              >{@render toolIcon(item.key)}</button>
            {/if}
          {/each}
        </div>
        {#each COMPACT_MENUS as menu (menu.id)}
          <div class="znote-menu">
            <button
              type="button"
              class="znote-tool znote-menu-trigger"
              class:open={openMenu === menu.id}
              data-menu={menu.id}
              aria-haspopup="menu"
              aria-expanded={openMenu === menu.id}
              aria-label={menu.label}
              title={menu.label}
              onclick={() => toggleMenu(menu.id)}
            >{menu.label}<span class="znote-menu-caret" aria-hidden="true">▾</span></button>
            {#if openMenu === menu.id}
              <div class="znote-menu-list" role="menu" aria-label={menu.label}>
                {#each menu.keys as key (key)}
                  {@const item = toolByKey(key)}
                  {#if item}
                    <button
                      type="button"
                      class="znote-menu-item"
                      class:pressed={item.active?.() === true}
                      role="menuitem"
                      data-role={item.key}
                      aria-label={item.label}
                      title={item.label}
                      disabled={collabSession !== null && collabRole === 'read'}
                      onclick={() => {
                        item.run();
                        closeMenus();
                      }}
                    >
                      <span class="znote-menu-item-icon">{@render toolIcon(item.key)}</span>
                      <span>{item.label}</span>
                    </button>
                  {/if}
                {/each}
                {#if menu.id === 'more' && collabSession}
                  {#if collabCanComment}
                    <button
                      type="button"
                      class="znote-menu-item"
                      role="menuitem"
                      data-role="comment-add"
                      aria-label="添加评论"
                      title="添加评论"
                      onclick={() => {
                        void addCommentAtSelection();
                        closeMenus();
                      }}
                    >
                      <span class="znote-menu-item-icon">{@render toolIcon('comment-add')}</span>
                      <span>添加评论</span>
                    </button>
                  {/if}
                  <button
                    type="button"
                    class="znote-menu-item"
                    class:pressed={collabPanelOpen}
                    role="menuitemcheckbox"
                    data-role="comment"
                    aria-label="评论"
                    aria-checked={collabPanelOpen}
                    title="评论"
                    onclick={() => {
                      toggleCommentPanel();
                      closeMenus();
                    }}
                  >
                    <span class="znote-menu-item-icon">{@render toolIcon('comment')}</span>
                    <span>评论{#if collabThreads.length}（{collabThreads.length}）{/if}</span>
                  </button>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {:else}
      <div
        class="znote-toolbar"
        role="toolbar"
        aria-label="格式工具栏"
        bind:this={toolbarEl}
        onscroll={() => void updateToolbarMetrics()}
      >
        {#each toolbarGroups as group (group.label)}
          <div class="znote-tool-group" role="group" aria-label={group.label}>
          {#each group.items as item (item.key)}
            <button
              type="button"
              class="znote-tool"
              class:pressed={item.active?.() === true}
              data-role={item.key}
              aria-label={item.label}
              aria-pressed={item.active ? item.active() === true : undefined}
              title={item.label}
              disabled={collabSession !== null && collabRole === 'read'}
              onclick={item.run}
            >{@render toolIcon(item.key)}</button>
          {/each}
          </div>
        {/each}
        {#if collabSession}
          <div class="znote-tool-group" role="group" aria-label="评论">
          {#if collabCanComment}
            <button
              type="button"
              class="znote-tool"
              data-role="comment-add"
              aria-label="添加评论"
              title="添加评论"
              onclick={() => void addCommentAtSelection()}
            >{@render toolIcon('comment-add')}</button>
          {/if}
          <button
            type="button"
            class="znote-tool collab-toggle"
            data-role="comment"
            aria-label="评论"
            aria-pressed={collabPanelOpen}
            title="评论"
            onclick={toggleCommentPanel}
          >{@render toolIcon('comment')}{#if collabThreads.length}<span class="comment-count">{collabThreads.length}</span>{/if}</button>
          </div>
        {/if}
      </div>
    {/if}
    {#if toolbarScrollable && !compactTools}
      <div class="znote-toolbar-fade" aria-hidden="true"></div>
    {/if}
  </div>

  {#if largeNoticeVisible}
    <div
      class="znote-large-doc"
      class:znote-large-doc-huge={largeLevel === 'huge'}
      data-level={largeLevel}
      role="status"
      aria-live="polite"
    >
      <span class="znote-large-doc-text">{largeDocMessage(largeLevel, docSize)}</span>
      {#if largeLevel === 'large'}
        <button
          type="button"
          class="znote-large-doc-action"
          onclick={() => onswitchsource?.()}
        >切到源码模式</button>
      {/if}
      <button
        type="button"
        class="znote-large-doc-dismiss"
        onclick={ignoreLargeNotice}
      >忽略</button>
    </div>
  {/if}

  <input
    bind:this={fileInput}
    class="znote-file-input"
    type="file"
    multiple
    tabindex="-1"
    aria-hidden="true"
    onchange={onFileInput}
  />

  {#if notice}
    <div
      class="znote-notice"
      class:znote-notice-error={notice.severity === 'error'}
      data-severity={notice.severity}
      role="status"
      aria-live="polite"
    >
      <span class="znote-notice-text">{notice.message}</span>
      <button
        type="button"
        class="znote-notice-dismiss"
        aria-label="关闭提示"
        onclick={() => showNotice(null)}
      >×</button>
    </div>
  {/if}

  {#if collabStateValue === 'offline' || collabStateValue === 'connecting' || collabStateValue === 'error'}
    <div class="collab-reconnect" role="status" data-collab-state={collabStateValue}>{collabStatusLabel}</div>
  {/if}

  <section
    class="znote-surface"
    bind:this={mountEl}
    aria-label={ariaLabel}
    onscroll={onSurfaceScroll}
  ></section>

  {#if collabSession}
    <div class="znote-collab" aria-live="polite">
      {#key collabTick}
        <RemoteCursors presence={collabPresence} positions={remotePoint} />
        {#each collabThreads as thread (thread.root.id)}
          {@const point = commentMarkerPoint(thread)}
          {#if point}
            <button
              type="button"
              class="comment-marker"
              class:focused={focusedThreadId === thread.root.id}
              data-comment-id={thread.root.id}
              aria-label={`查看评论：${thread.root.body}`}
              title={thread.root.section || thread.root.body}
              style:left="{point.left}px"
              style:top="{point.top}px"
              onclick={() => {
                focusedThreadId = thread.root.id;
                collabPanelOpen = true;
              }}
            ></button>
          {/if}
        {/each}
      {/key}
    </div>
  {/if}

  {#if collabSession && collabPanelOpen}
    <aside class="collab-panel" aria-label="评论面板">
      <CommentThreads
        threads={collabThreads}
        role={collabRole}
        selfAuthor={collabSelfAuthor}
        onreply={replyToThread}
        onresolve={resolveThread}
        ondelete={deleteComment}
      />
    </aside>
  {/if}

  {#if linkMenu.open && linkMenu.items.length > 0}
    <div
      class="znote-link-menu"
      role="listbox"
      aria-label="链接补全"
      style:left="{linkMenu.anchor?.left ?? 0}px"
      style:top="{linkMenu.anchor?.bottom ?? 0}px"
    >
      {#each linkMenu.items as item, index (item.note_id)}
        <button
          type="button"
          class="znote-link-option"
          class:active={index === linkMenu.active}
          role="option"
          aria-selected={index === linkMenu.active}
          data-note-id={item.note_id}
          onmousedown={(event) => {
            // Keep the editor's selection and focus while choosing.
            event.preventDefault();
            pickLink(index);
          }}
          onclick={() => pickLink(index)}
        >{item.title}</button>
      {/each}
      <span class="znote-link-hint" aria-hidden="true">↑↓ 选择 · Enter 插入 · Esc 关闭</span>
    </div>
  {/if}

  {#if tagMenu.open && tagMenu.items.length > 0}
    <div
      class="znote-tag-menu"
      role="listbox"
      aria-label="标签补全"
      style:left="{tagMenu.anchor?.left ?? 0}px"
      style:top="{tagMenu.anchor?.bottom ?? 0}px"
    >
      {#each tagMenu.items as item, index (item.path)}
        <button
          type="button"
          class="znote-tag-option"
          class:active={index === tagMenu.active}
          role="option"
          aria-selected={index === tagMenu.active}
          data-tag-path={item.path}
          onmousedown={(event) => {
            // Keep the editor's selection and focus while choosing.
            event.preventDefault();
            pickTag(index);
          }}
          onclick={() => pickTag(index)}
        >
          <span class="znote-tag-dot" style:background={item.color ?? 'var(--color-text-subtle)'}></span>
          <span class="znote-tag-name">{item.path}</span>
        </button>
      {/each}
      <span class="znote-tag-hint" aria-hidden="true">↑↓ 选择 · Enter 插入 · Esc 关闭</span>
    </div>
  {/if}

  {#if slashMenu.open && slashMenu.items.length > 0}
    <div
      class="znote-slash-menu"
      role="listbox"
      aria-label="插入菜单"
      style:left="{slashMenu.anchor?.left ?? 0}px"
      style:top="{slashMenu.anchor?.bottom ?? 0}px"
    >
      {#each slashMenu.items as item, index (item.id)}
        <button
          type="button"
          class="znote-slash-option"
          class:active={index === slashMenu.active}
          role="option"
          aria-selected={index === slashMenu.active}
          data-slash-id={item.id}
          onmousedown={(event) => {
            // Keep the editor selection/focus; run on click.
            event.preventDefault();
          }}
          onclick={() => slashController?.accept(index)}
        >
          <span class="znote-slash-icon">{@render toolIcon(item.icon)}</span>
          <span class="znote-slash-label">{item.label}</span>
        </button>
      {/each}
      <span class="znote-slash-hint" aria-hidden="true">↑↓ 选择 · Enter 执行 · Esc 关闭</span>
    </div>
  {/if}

  {#if floatBar.visible}
    <FloatingToolbar
      left={floatBar.left}
      top={floatBar.top}
      active={floatBar.active}
      oncommand={floatCommand}
    />
  {/if}

  {#if hover && HoverPreview && dbPath}
    <div
      class="znote-link-hover"
      style:left="{hover.left}px"
      style:top="{hover.top}px"
      role="button"
      tabindex="0"
      aria-label="打开笔记预览"
      onmouseenter={keepHoverOpen}
      onmouseleave={() => scheduleHoverClose()}
      onclick={openHoverNote}
      onkeydown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openHoverNote();
        }
      }}
    >
      <HoverPreview dbPath={dbPath} noteId={hover.noteId} api={linkApi} />
    </div>
  {/if}

  {#if linkRequest}
    <Dialog
      config={linkRequest.config}
      onconfirm={(value, extra) => settlePrompt([value, ...extra])}
      oncancel={() => settlePrompt(null)}
    />
  {/if}

  </div>

<style>
  .znote-editor {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    position: relative;
    background: var(--color-surface);
    color: var(--color-text);
    font-family: var(--font-sans);
  }

  .znote-collab {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 20;
  }

  .znote-collab :global(.presence-rail) { display: none; }

  .collab-reconnect {
    flex: none;
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-control);
    background: var(--color-warning-soft, #fef3c7);
    color: var(--color-warning, #b45309);
    font-size: var(--text-sm);
    pointer-events: none;
  }

  /* N87: an anchored thread shows a small marker in the body. */
  .comment-marker {
    position: absolute;
    width: 12px;
    height: 12px;
    padding: 0;
    border: 2px solid var(--color-accent, #2563eb);
    border-radius: 50%;
    background: var(--color-surface, #fff);
    transform: translate(-16px, 2px);
    pointer-events: auto;
    cursor: pointer;
  }

  .comment-marker.focused {
    background: var(--color-accent, #2563eb);
  }

  .collab-panel {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 30;
    display: flex;
    flex-direction: column;
    width: min(320px, 45%);
    overflow-y: auto;
    padding: var(--space-3);
    border-left: var(--border-width) solid var(--color-border);
    background: var(--color-surface);
  }

  .comment-count {
    margin-left: 2px;
    font-size: 0.6875rem;
    color: var(--color-text-muted);
  }

  .znote-toolbar-wrap {
    position: relative;
    flex: none;
    min-width: 0;
  }

  .znote-toolbar {
    display: flex;
    flex: none;
    overflow-x: auto;
    overscroll-behavior-x: contain;
    align-items: center;
    gap: var(--space-1);
    /* N91 left-line alignment: the first icon sits --space-2 (8px) inside its
       28px button (4px padding + 2px centring + 2px glyph inset), so the bar's
       start padding is the writing gutter minus that inset. The result is that
       the first icon's ink shares the exact x of the title and body text, at
       every width (gutter is clamp()ed, the inset is fixed). */
    padding: var(--space-1) var(--writing-gutter);
    padding-inline-start: calc(var(--writing-gutter) - var(--space-2));
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-surface);
    scrollbar-width: thin;
  }

  /* Compact format bar: menus replace the overflow, so it must not clip them.
     flex-wrap is the safety net — it can never overflow the column silently. */
  .znote-toolbar.compact {
    overflow: visible;
    flex-wrap: wrap;
    row-gap: var(--space-1);
  }

  /* Right-edge fade, only while the wide bar actually scrolls. */
  .znote-toolbar-fade {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    width: var(--space-6);
    pointer-events: none;
    background: linear-gradient(to right, transparent, var(--color-surface));
  }

  .znote-menu {
    position: relative;
    flex: none;
    display: flex;
    align-items: center;
  }

  .znote-menu-trigger {
    gap: 2px;
    padding: 0 var(--space-2);
  }

  .znote-menu-trigger.open {
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .znote-menu-caret {
    font-size: 0.7em;
    line-height: 1;
  }

  .znote-menu-list {
    position: absolute;
    top: calc(100% + var(--space-1));
    left: 0;
    z-index: 40;
    display: flex;
    flex-direction: column;
    min-width: 168px;
    padding: var(--space-1) 0;
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    box-shadow: var(--shadow-popover, 0 6px 20px rgb(0 0 0 / 12%));
  }

  .znote-menu-item {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border: 0;
    background: transparent;
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
    text-align: left;
    white-space: nowrap;
    cursor: pointer;
  }

  .znote-menu-item:hover,
  .znote-menu-item.pressed {
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  .znote-menu-item:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: calc(-1 * var(--focus-ring-offset));
  }

  .znote-menu-item-icon {
    display: inline-flex;
    flex: none;
    width: var(--text-lg);
    height: var(--text-lg);
  }

  .znote-menu-item-icon svg {
    width: var(--text-lg);
    height: var(--text-lg);
  }

  .znote-tool-group {
    display: flex;
    flex: none;
    align-items: center;
  }

  .znote-tool-group + .znote-tool-group {
    padding-inline-start: var(--space-1);
    border-inline-start: var(--border-width) solid var(--color-border);
  }

  .znote-tool svg {
    width: var(--text-lg);
    height: var(--text-lg);
  }

  .znote-tool {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: calc(var(--control-height-sm) - var(--space-1));
    height: var(--control-height-md);
    padding: 0 var(--space-1);
    border: var(--border-width) solid transparent;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text-muted);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    line-height: 1;
    cursor: pointer;
    transition:
      background-color var(--duration-fast) var(--ease-standard),
      color var(--duration-fast) var(--ease-standard),
      border-color var(--duration-fast) var(--ease-standard);
  }

  .znote-tool:disabled { opacity: 0.5; }

  .znote-tool:not(:disabled):hover {
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .znote-tool:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .znote-tool.pressed {
    background: var(--color-accent-soft);
    border-color: var(--color-accent);
    color: var(--color-accent);
  }

  .znote-tool[data-role='bold'] {
    font-weight: var(--weight-semibold);
  }

  .znote-tool[data-role='italic'] {
    font-style: italic;
  }

  .znote-tool[data-role='strike'] {
    text-decoration: line-through;
  }

  .znote-tool[data-role='inlinecode'],
  .znote-tool[data-role='codeblock'] {
    font-family: var(--font-mono);
  }

  .znote-surface {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: var(--space-5) var(--writing-gutter) var(--space-9);
    scrollbar-gutter: stable;
  }

  .znote-surface:global(.ProseMirror) {
    outline: none;
    caret-color: var(--color-accent);
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-lg);
    line-height: var(--line-relaxed);
    overflow-wrap: anywhere;
  }

  .znote-surface :global(> *) {
    max-inline-size: var(--reading-width);
    margin-block: 0 var(--space-3);
  }

  .znote-surface :global(h1) {
    font-size: var(--text-2xl);
    font-weight: var(--weight-semibold);
    line-height: var(--line-tight);
  }

  .znote-surface :global(h2) {
    font-size: var(--text-xl);
    font-weight: var(--weight-semibold);
    line-height: var(--line-tight);
  }

  .znote-surface :global(h3) {
    font-size: var(--text-lg);
    font-weight: var(--weight-semibold);
    line-height: var(--line-tight);
  }

  .znote-surface :global(li p) { margin: 0; }

  .znote-surface :global(a) {
    color: var(--color-accent);
    text-decoration: underline;
  }

  .znote-surface :global(code) {
    padding: 0 var(--space-1);
    border-radius: var(--radius-sm);
    background: var(--color-surface-muted);
    color: var(--color-text);
    font-family: var(--font-mono);
    font-size: var(--text-sm);
  }

  .znote-surface :global(pre) {
    overflow-x: auto;
    padding: var(--space-3);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-card);
    background: var(--color-surface);
    font-family: var(--font-mono);
    font-size: var(--text-sm);
  }

  .znote-surface :global(pre code) {
    padding: 0;
    background: transparent;
    font-size: inherit;
  }

  .znote-surface :global(blockquote) {
    margin: 0;
    padding-left: var(--space-3);
    border-left: var(--border-width) solid var(--color-border-strong);
    color: var(--color-text-muted);
  }

  .znote-surface :global(ul),
  .znote-surface :global(ol) {
    margin: 0;
    padding-left: var(--space-5);
  }

  .znote-surface :global(ul) { list-style: disc; }
  .znote-surface :global(ol) { list-style: decimal; }

  .znote-surface:global([contenteditable="true"]) :global(p:only-child:has(> br.ProseMirror-trailingBreak:only-child)::before) {
    content: "从这里开始写…";
    position: absolute;
    color: var(--color-text-subtle);
    pointer-events: none;
  }

  .znote-surface :global(hr) {
    border: 0;
    border-top: var(--border-width) solid var(--color-border);
  }

  .znote-surface :global(img) {
    max-width: 100%;
    border-radius: var(--radius-card);
  }

  .znote-surface :global(table) {
    width: 100%;
    border-collapse: collapse;
  }

  .znote-surface :global(th),
  .znote-surface :global(td) {
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    text-align: left;
  }

  .znote-surface :global(th) {
    background: var(--color-surface-muted);
    font-weight: var(--weight-semibold);
  }

  .znote-surface :global(.znote-task-list) {
    padding-left: var(--space-1);
    list-style: none;
  }

  .znote-surface :global(.znote-task-item) {
    display: flex;
    align-items: flex-start;
    gap: var(--space-2);
    list-style: none;
  }

  .znote-surface :global(.znote-task-checkbox) {
    flex: 0 0 auto;
    width: var(--space-4);
    height: var(--space-4);
    margin-top: calc(var(--space-1) + 2px);
    accent-color: var(--color-accent);
    cursor: pointer;
  }

  .znote-surface :global(.znote-task-content) {
    flex: 1 1 auto;
    min-width: 0;
  }

  .znote-surface :global(.znote-task-item[data-checked='true'] .znote-task-content) {
    color: var(--color-text-muted);
    text-decoration: line-through;
  }

  .znote-surface :global(.znote-image) {
    display: inline-flex;
    max-width: 100%;
    vertical-align: middle;
  }

  .znote-surface :global(.znote-image-el) {
    max-width: 100%;
    border-radius: var(--radius-card);
  }

  .znote-surface :global(.znote-image-missing) {
    display: inline-flex;
    align-items: center;
    min-height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) dashed var(--color-border-strong);
    border-radius: var(--radius-control);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }

  .znote-surface :global(.znote-attachment) {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1) var(--space-2);
    max-width: 100%;
    min-height: var(--control-height-sm);
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-card);
    background: var(--color-surface-muted);
    color: var(--color-text);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
    vertical-align: middle;
  }

  .znote-surface :global(.znote-attachment[data-kind='audio']),
  .znote-surface :global(.znote-attachment[data-kind='video']),
  .znote-surface :global(.znote-attachment[data-kind='pdf']) {
    display: flex;
    width: 100%;
  }

  .znote-surface :global(.znote-attachment-icon) {
    flex: 0 0 auto;
    font-size: var(--text-md);
  }

  .znote-surface :global(.znote-attachment-body) {
    display: inline-flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-width: 0;
  }

  .znote-surface :global(.znote-attachment-name) {
    overflow: hidden;
    max-width: 36ch;
    color: var(--color-text);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .znote-surface :global(.znote-attachment-meta) {
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }

  .znote-surface :global(.znote-attachment-caption) {
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    overflow-wrap: anywhere;
  }

  .znote-surface :global(.znote-attachment-open) {
    flex: 0 0 auto;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--color-accent);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    text-decoration: underline;
    cursor: pointer;
  }

  .znote-surface :global(.znote-attachment-preview) {
    flex: 1 1 100%;
    min-width: 0;
  }

  .znote-surface :global(.znote-attachment-pdf) {
    display: block;
    width: 100%;
    height: 320px;
    border: 0;
    border-radius: var(--radius-sm);
    background: var(--color-surface);
  }

  .znote-surface :global(.znote-attachment-audio) {
    flex: 1 1 240px;
    min-width: 180px;
    max-width: 420px;
  }

  .znote-surface :global(.znote-attachment-video) {
    flex: 1 1 100%;
    width: 100%;
    max-width: 560px;
    border-radius: var(--radius-sm);
    background: #000;
  }

  .znote-file-input {
    display: none;
  }

  .znote-large-doc {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-bottom: var(--border-width) solid var(--color-border);
    border-left: 3px solid var(--color-warning);
    background: var(--color-surface-muted);
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
  }

  .znote-large-doc-huge {
    border-left-color: var(--color-danger);
  }

  .znote-large-doc-text {
    flex: 1 1 240px;
    min-width: 0;
  }

  .znote-large-doc-action,
  .znote-large-doc-dismiss {
    flex: none;
    min-height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    cursor: pointer;
  }

  .znote-large-doc-action {
    border-color: var(--color-accent);
    color: var(--color-accent);
  }

  .znote-large-doc-action:hover,
  .znote-large-doc-dismiss:hover {
    background: var(--color-surface-raised);
  }

  .znote-large-doc-action:focus-visible,
  .znote-large-doc-dismiss:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .znote-notice {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-accent-soft);
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
  }

  .znote-notice-error {
    background: var(--color-surface-muted);
    border-left: 3px solid var(--color-danger);
  }

  .znote-notice-text {
    flex: 1 1 auto;
    min-width: 0;
  }

  .znote-notice-dismiss {
    flex: 0 0 auto;
    min-width: var(--control-height-sm);
    height: var(--control-height-sm);
    padding: 0 var(--space-1);
    border: 0;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text-muted);
    font-size: var(--text-md);
    line-height: 1;
    cursor: pointer;
  }

  .znote-notice-dismiss:hover {
    background: var(--color-surface);
    color: var(--color-text);
  }

  .znote-notice-dismiss:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  /* Wiki-link autocomplete popup (N76). Client coordinates + fixed so it
     follows the caret inside the scrolling surface. */
  .znote-link-menu {
    position: fixed;
    z-index: 30;
    display: flex;
    flex-direction: column;
    width: 240px;
    max-height: 240px;
    padding: var(--space-1) 0;
    overflow-y: auto;
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    box-shadow: var(--shadow-popover, 0 6px 20px rgb(0 0 0 / 12%));
  }

  .znote-link-option {
    flex: none;
    padding: var(--space-1) var(--space-2);
    border: 0;
    background: transparent;
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
    text-align: left;
    cursor: pointer;
  }

  .znote-link-option.active,
  .znote-link-option:hover {
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  .znote-link-option:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: calc(-1 * var(--focus-ring-offset));
  }

  .znote-link-hint {
    flex: none;
    padding: var(--space-1) var(--space-2) 0;
    border-top: var(--border-width) solid var(--color-border);
    margin-top: var(--space-1);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }

  .znote-link-hover {
    position: fixed;
    z-index: 40;
    max-width: 300px;
    cursor: pointer;
  }

  .znote-link-hover:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  /* Inline `#tag` autocomplete popup (N79). Same geometry as the link popup;
     only the row gains a colour dot and shows the full tag path. */
  .znote-tag-menu {
    position: fixed;
    z-index: 30;
    display: flex;
    flex-direction: column;
    width: 240px;
    max-height: 240px;
    padding: var(--space-1) 0;
    overflow-y: auto;
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    box-shadow: var(--shadow-popover, 0 6px 20px rgb(0 0 0 / 12%));
  }

  .znote-tag-option {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border: 0;
    background: transparent;
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
    text-align: left;
    cursor: pointer;
  }

  .znote-tag-option.active,
  .znote-tag-option:hover {
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  .znote-tag-option:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: calc(-1 * var(--focus-ring-offset));
  }

  .znote-tag-dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: var(--radius-pill);
  }

  .znote-tag-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .znote-tag-hint {
    flex: none;
    padding: var(--space-1) var(--space-2) 0;
    border-top: var(--border-width) solid var(--color-border);
    margin-top: var(--space-1);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }

  /* `/` slash menu (N95). Same fixed geometry as the completion popups, but a
     little wider so a row of icon + label fits comfortably. It anchors to the
     `/` (the block's left text edge), so it lines up with the正文 left line. */
  .znote-slash-menu {
    position: fixed;
    z-index: 32;
    display: flex;
    flex-direction: column;
    width: 232px;
    max-height: 300px;
    padding: var(--space-1) 0;
    overflow-y: auto;
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    box-shadow: var(--shadow-popover, 0 6px 20px rgb(0 0 0 / 12%));
  }

  .znote-slash-option {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    padding: var(--space-1) var(--space-2);
    border: 0;
    background: transparent;
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
    text-align: left;
    cursor: pointer;
  }

  .znote-slash-option.active,
  .znote-slash-option:hover {
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  .znote-slash-option:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: calc(-1 * var(--focus-ring-offset));
  }

  .znote-slash-icon {
    display: inline-flex;
    flex: none;
    width: var(--text-lg);
    height: var(--text-lg);
  }

  .znote-slash-icon svg {
    width: var(--text-lg);
    height: var(--text-lg);
  }

  .znote-slash-label {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .znote-slash-hint {
    flex: none;
    padding: var(--space-1) var(--space-2) 0;
    border-top: var(--border-width) solid var(--color-border);
    margin-top: var(--space-1);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }
</style>
