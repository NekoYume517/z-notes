import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKey,
  type ReactNode,
  type RefObject,
} from 'react';
import type { Node as PMNode } from 'prosemirror-model';
import Glyph from '../../design/Glyph';
import type { NoteDto } from '../../ipc/bindings';
import type { NotesStore } from '../../stores/notes';
import EditorActionsMenu from './EditorActionsMenu';
import CreatedAtField from './CreatedAtField';
import EditorFolderPicker from './EditorFolderPicker';
import ReadingWidthHandles from './ReadingWidthHandles';
import { ShareButton } from '../share/SharePanel';
import { docIdForNote, type PublishNoteResult } from '../share/shareModel';
import type { TempShareCreateInput, TempShareMapping } from '../share/tempShare';
import type { CollabRoomConfig } from '../collab/collabSession';
import type { EditorHandle } from '../editor/host';
import type { AttachmentSizeMap } from '../editor/attachment';
import {
  CONFLICT_ACTIONS,
  CONFLICT_PROMPT,
  saveIndicatorFor,
  type Autosave,
  type SaveState,
} from '../editor/autosave';
import {
  attachSaveFlushListeners,
  flushPendingSave,
  focusLeftContainer,
} from './saveFlush';
import {
  readNoteScroll,
  restoreScrollStep,
  saveNoteScroll,
  SCROLL_RESTORE_MAX_FRAMES,
  type EditorScrollControl,
} from './editorScrollMemory';
import type { DocSize } from '../editor/large-doc';
import type { ExportFormat } from '../export/note/formats';
import {
  ABANDON_SAVE_ACTIONS,
  PERMANENT_SAVE_PROMPT,
  type ShareEntryAvailability,
} from './sessionGuards';
import {
  DETAIL_TABS,
  type DetailTab,
  type EditorHostModule,
  type OutlineItem,
  type WordCount,
} from './workspaceModel';
import type { WorkspaceTab } from './WorkspaceNav';

export interface WorkspaceEditorPaneProps {
  activeTab: WorkspaceTab;
  activeNote: NoteDto | null;
  currentDoc: PMNode | null;
  dbPath: string | null;
  initState: 'idle' | 'loading' | 'ready' | 'error';
  lazyError: string | null;
  noteDir: string | null;
  noteDirReady: boolean;
  attachmentSizes: AttachmentSizeMap;
  /** Browser build: map `assets/<name>` references to server attachment URLs. */
  resolveAssetUrl?: (href: string | null | undefined) => string | null;
  editorSessionKey: number;
  editorKey: number;
  sourceView: boolean;
  readingWidth: number;
  readingFullWidth: boolean;
  firstLineIndent: boolean;
  narrow: boolean;
  editorColumnRef: RefObject<HTMLDivElement | null>;
  toolbarSlot: HTMLDivElement | null;
  setToolbarSlot: (node: HTMLDivElement | null) => void;
  detailCollapsed: boolean;
  detailVisible: boolean;
  detailId: string;
  detailTab: DetailTab;
  tagFilterIds: number[] | null;
  outlineItems: OutlineItem[];
  wordCount: WordCount;
  OutlinePanelComponent: typeof import('../editor/outline/OutlinePanel').default | null;
  BacklinksPanelComponent: typeof import('../links/BacklinksPanel').default | null;
  TagsPanelComponent: typeof import('../tags/TagsPanel').default | null;
  MetadataPanelComponent: typeof import('../metadata/MetadataPanel').default | null;
  HistoryPanelComponent: typeof import('../history/HistoryPanel').default | null;
  onRenameTitle?: (title: string) => Promise<boolean | void> | boolean | void;
  onHistoryRolledBack?: () => void;
  WordCountComponent: typeof import('../editor/outline/WordCount').default | null;
  EditorComponent: EditorHostModule['Editor'] | null;
  sourceMode: ReactNode;
  notes: NotesStore;
  saveState: SaveState;
  permanentSaveFailure: boolean;
  autosave: Autosave | null;
  abandonControl: { abandonDialog: boolean };
  titleDraft: string;
  titleEditing: boolean;
  commitTitle: () => Promise<void>;
  handleTitleKeydown: (event: ReactKey<HTMLInputElement>) => void;
  handleTitleFocus: (value: string) => void;
  handleTitleChange: (value: string) => void;
  people: string | undefined;
  collabConfig: CollabRoomConfig | null;
  onPresence: (people: Array<{ id: number; name: string; color: string }>) => void;
  bindEditor: (ref: EditorHandle | null) => void;
  handleEditorChange: (doc: PMNode) => void;
  handleOpenUrl: (url: string) => Promise<void>;
  handleRevealUrl: (url: string, filename: string) => Promise<void>;
  handleExportAttachment: (url: string, filename: string) => Promise<void>;
  /** Export the open note from the "…" menu ("导出为" submenu). */
  onExportNote?: (format: ExportFormat) => void;
  exportDisabled?: boolean;
  exportDisabledReason?: string;
  openNoteById: (noteId: number) => Promise<void>;
  /** Open a `[[wiki link]]` target, honouring an optional `#heading` / `#^block` / snippet jump. */
  openWikiLink?: (
    noteId: number,
    target?: { heading?: string | null; block?: string | null; snippet?: string | null },
  ) => void;
  /** True for this note session: skip restoring the remembered scroll position. */
  skipScrollRestore?: boolean;
  /** Imperative scroll-memory hooks shared with the shell (cancel restore / flush save). */
  scrollControlRef?: { current: EditorScrollControl | null };
  toggleSourceView: () => Promise<void>;
  closeEditor: () => Promise<void>;
  commitReadingWidth: (width: number) => void;
  toggleReadingFullWidth: () => void;
  toggleDetail: () => void;
  selectDetailTab: (tab: DetailTab) => void;
  handleDetailTabKeydown: (event: KeyboardEvent) => void;
  jumpToHeading: (item: OutlineItem) => void;
  handleTagFilter: (ids: number[], active?: boolean) => void;
  retryOpenNote: () => void;
  newNote: (parent: number | null) => void;
  onMoveToFolder: (folderId: number) => Promise<boolean>;
  docSize: DocSize;
  shareAvailability: ShareEntryAvailability;
  shareOpenNoteId: number | null;
  setShareOpenNote: (noteId: number | null) => void;
  accessToken: string;
  publishNoteBeforeShare: (docId: string) => Promise<PublishNoteResult>;
  retryShareSync: () => Promise<void>;
  /**
   * Whole-vault mode: map a local `note-<id>` doc id to the server-assigned
   * `note-<serverId>` doc id used by the share API.
   */
  resolveDocId?: (docId: string) => Promise<string | null>;
  /** `account` = signed-in share API; `temp` = anonymous single-note share. */
  shareMode: 'account' | 'temp';
  tempShareMapping: TempShareMapping | null;
  tempShareGetMarkdown: () => string;
  tempShareCreate: (input: TempShareCreateInput) => Promise<TempShareMapping>;
  tempShareRevoke: (mapping: TempShareMapping) => Promise<void>;
  tempShareForget: (mapping: TempShareMapping) => Promise<void> | void;
}

export default function WorkspaceEditorPane(props: WorkspaceEditorPaneProps) {
  const {
    activeTab,
    activeNote,
    currentDoc,
    dbPath,
    initState,
    lazyError,
    noteDir,
    noteDirReady,
    attachmentSizes,
    resolveAssetUrl,
    editorSessionKey,
    editorKey,
    sourceView,
    readingWidth,
    readingFullWidth,
    firstLineIndent,
    narrow,
    editorColumnRef,
    toolbarSlot,
    setToolbarSlot,
    detailCollapsed,
    detailVisible,
    detailId,
    detailTab,
    tagFilterIds,
    outlineItems,
    wordCount,
    OutlinePanelComponent,
    BacklinksPanelComponent,
    TagsPanelComponent,
    MetadataPanelComponent,
    HistoryPanelComponent,
    onRenameTitle,
    onHistoryRolledBack,
    WordCountComponent,
    EditorComponent,
    sourceMode,
    notes,
    saveState,
    permanentSaveFailure,
    autosave,
    abandonControl,
    titleDraft,
    titleEditing,
    commitTitle,
    handleTitleKeydown,
    handleTitleFocus,
    handleTitleChange,
    people,
    collabConfig,
    onPresence,
    bindEditor,
    handleEditorChange,
    handleOpenUrl,
    handleRevealUrl,
    handleExportAttachment,
    onExportNote,
    exportDisabled,
    exportDisabledReason,
    openNoteById,
    openWikiLink,
    skipScrollRestore,
    scrollControlRef,
    toggleSourceView,
    closeEditor,
    commitReadingWidth,
    toggleReadingFullWidth,
    toggleDetail,
    selectDetailTab,
    handleDetailTabKeydown,
    jumpToHeading,
    handleTagFilter,
    retryOpenNote,
    newNote,
    onMoveToFolder,
    docSize,
    shareAvailability,
    shareOpenNoteId,
    setShareOpenNote,
    accessToken,
    publishNoteBeforeShare,
    retryShareSync,
    resolveDocId,
    shareMode,
    tempShareMapping,
    tempShareGetMarkdown,
    tempShareCreate,
    tempShareRevoke,
    tempShareForget,
  } = props;

  const autosaveRef = useRef<Autosave | null>(autosave);
  autosaveRef.current = autosave;

  // Outline active-section tracking: the scroll container lives inside this
  // pane, so the tracker is created here (the active id feeds OutlinePanel).
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const outlineItemsRef = useRef(outlineItems);
  outlineItemsRef.current = outlineItems;
  const outlineTrackerRef = useRef<{ refresh(): void; destroy(): void } | null>(null);
  const [activeOutlineId, setActiveOutlineId] = useState<string | null>(null);

  // Window blur / hidden page save the pending edits even when focus is not
  // inside the editor surface (e.g. switching apps right after typing).
  useEffect(() => attachSaveFlushListeners(() => autosaveRef.current), []);

  /* ---------------------------------------------------------------------- */
  /* Per-note scroll memory                                                  */
  /* ---------------------------------------------------------------------- */

  const skipScrollRestoreRef = useRef(skipScrollRestore);
  skipScrollRestoreRef.current = skipScrollRestore;
  const restoreStartRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const noteId = activeNote?.node.id ?? null;
    const el = scrollRef.current;
    if (noteId === null || !currentDoc || !el) {
      restoreStartRef.current = null;
      if (scrollControlRef) scrollControlRef.current = null;
      return;
    }
    let disposed = false;
    let restoring = false;
    let restoreAttempted = false;
    let hasPosition = false;
    let lastTop = el.scrollTop;
    let saveTimer: ReturnType<typeof setTimeout> | null = null;
    let restoreFrame: number | ReturnType<typeof setTimeout> | null = null;
    let restoreCancelListeners: Array<() => void> = [];

    const cancelFrame = (): void => {
      if (restoreFrame === null) return;
      if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(restoreFrame as number);
      } else {
        clearTimeout(restoreFrame as ReturnType<typeof setTimeout>);
      }
      restoreFrame = null;
    };
    const nextFrame = (fn: () => void): void => {
      if (typeof requestAnimationFrame === 'function') restoreFrame = requestAnimationFrame(fn);
      else restoreFrame = setTimeout(fn, 16);
    };
    const detachRestoreListeners = (): void => {
      for (const off of restoreCancelListeners) off();
      restoreCancelListeners = [];
    };

    const saveNow = (): void => {
      if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      if (!hasPosition || restoring) return;
      saveNoteScroll(noteId, lastTop);
    };
    const scheduleSave = (): void => {
      if (saveTimer !== null) return;
      saveTimer = setTimeout(() => {
        saveTimer = null;
        if (!disposed && hasPosition && !restoring) saveNoteScroll(noteId, lastTop);
      }, 120);
    };

    const onScroll = (): void => {
      if (disposed) return;
      const node = scrollRef.current ?? el;
      lastTop = node.scrollTop;
      if (restoring) return;
      hasPosition = true;
      scheduleSave();
    };
    el.addEventListener('scroll', onScroll, { passive: true });

    const finishRestore = (applied: boolean): void => {
      if (!restoring) return;
      restoring = false;
      cancelFrame();
      detachRestoreListeners();
      if (applied) {
        hasPosition = true;
        lastTop = (scrollRef.current ?? el).scrollTop;
      }
    };
    const cancelRestore = (): void => {
      restoreAttempted = true;
      if (!restoring) return;
      const node = scrollRef.current ?? el;
      finishRestore(false);
      hasPosition = true;
      lastTop = node.scrollTop;
    };

    const startRestoreIfNeeded = (): void => {
      if (disposed || restoreAttempted) return;
      restoreAttempted = true;
      if (skipScrollRestoreRef.current) return;
      const saved = readNoteScroll(noteId);
      if (saved <= 0) return;
      const node = scrollRef.current ?? el;
      if (!node) return;
      restoring = true;
      const stopOnUser = (): void => cancelRestore();
      const listen = (target: EventTarget, type: string, opts?: AddEventListenerOptions): void => {
        target.addEventListener(type, stopOnUser, opts);
        restoreCancelListeners.push(() => target.removeEventListener(type, stopOnUser, opts));
      };
      listen(window, 'wheel', { passive: true });
      listen(window, 'touchstart', { passive: true });
      listen(window, 'pointerdown', { passive: true, capture: true });
      listen(window, 'keydown', { capture: true });

      let frames = 0;
      const step = (): void => {
        restoreFrame = null;
        if (disposed || !restoring) return;
        const scroller = scrollRef.current ?? node;
        const { top, done } = restoreScrollStep(saved, scroller.scrollHeight, scroller.clientHeight);
        if (Math.abs(scroller.scrollTop - top) > 1) scroller.scrollTop = top;
        frames += 1;
        if (done && Math.abs(scroller.scrollTop - top) <= 1) {
          finishRestore(true);
          return;
        }
        if (frames >= SCROLL_RESTORE_MAX_FRAMES) {
          if (Math.abs(scroller.scrollTop - top) > 1) scroller.scrollTop = top;
          finishRestore(true);
          return;
        }
        nextFrame(step);
      };
      step();
    };
    restoreStartRef.current = startRestoreIfNeeded;

    const control: EditorScrollControl = {
      cancelRestore,
      flushSave: () => {
        const node = scrollRef.current ?? el;
        if (node && hasPosition && !restoring) lastTop = node.scrollTop;
        saveNow();
      },
    };
    if (scrollControlRef) scrollControlRef.current = control;

    const onVisibility = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') saveNow();
    };
    window.addEventListener('pagehide', saveNow);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      disposed = true;
      if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      if (!restoring && hasPosition) saveNoteScroll(noteId, lastTop);
      restoring = false;
      cancelFrame();
      detachRestoreListeners();
      el.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', saveNow);
      document.removeEventListener('visibilitychange', onVisibility);
      restoreStartRef.current = null;
      if (scrollControlRef?.current === control) scrollControlRef.current = null;
    };
  }, [editorSessionKey, activeNote?.node.id, currentDoc !== null, scrollControlRef]);

  // Start restoring once the editor surface for this session is mounted, so
  // the scroller already has its real content height.
  useEffect(() => {
    if (!activeNote || !currentDoc || sourceView) return;
    if (!noteDirReady || !EditorComponent) return;
    restoreStartRef.current?.();
  }, [
    editorSessionKey,
    activeNote?.node.id,
    currentDoc !== null,
    noteDirReady,
    EditorComponent,
    sourceView,
  ]);

  const hasCurrentDoc = currentDoc !== null;
  const hasOutline = outlineItems.length > 0;
  useEffect(() => {
    if (!detailVisible || detailTab !== 'outline' || sourceView || !hasCurrentDoc || !hasOutline) {
      outlineTrackerRef.current = null;
      setActiveOutlineId(null);
      return;
    }
    const container = scrollRef.current;
    if (!container) return;
    let cancelled = false;
    let tracker: { refresh(): void; destroy(): void } | null = null;
    const onResize = (): void => {
      tracker?.refresh();
    };
    window.addEventListener('resize', onResize);
    void Promise.all([
      import('../editor/outline/active'),
      import('../editor/outline/headings'),
    ])
      .then(([active, headings]) => {
        if (cancelled) return;
        tracker = active.createOutlineTracker({
          container,
          headings: () => {
            const rows = headings.flattenOutline(outlineItemsRef.current);
            const elements = Array.from(
              container.querySelectorAll<HTMLElement>(
                '.znote-surface h1, .znote-surface h2, .znote-surface h3, .znote-surface h4, .znote-surface h5, .znote-surface h6',
              ),
            );
            return rows.map((row, index) => {
              const element = elements[index] ?? null;
              const visible =
                element !== null &&
                (typeof element.getClientRects !== 'function' ||
                  element.getClientRects().length > 0);
              return { id: row.item.id, element: visible ? element : null };
            });
          },
          onActive: (id) => {
            if (!cancelled) setActiveOutlineId(id);
          },
        });
        outlineTrackerRef.current = tracker;
        tracker.refresh();
      })
      .catch(() => {
        // Active-heading highlighting is an enhancement; never break the pane.
      });
    return () => {
      cancelled = true;
      window.removeEventListener('resize', onResize);
      tracker?.destroy();
      if (outlineTrackerRef.current === tracker) outlineTrackerRef.current = null;
    };
  }, [
    detailVisible,
    detailTab,
    sourceView,
    hasCurrentDoc,
    hasOutline,
    editorSessionKey,
    editorKey,
    EditorComponent,
    noteDirReady,
    activeNote?.node.id,
  ]);

  // The document changed: re-measure headings after the DOM update (the
  // tracker itself is reused so scrolling stays smooth while typing).
  useEffect(() => {
    outlineTrackerRef.current?.refresh();
  }, [outlineItems]);

  const saveIndicator = saveIndicatorFor(saveState);

  function handlePaneBlur(event: ReactFocusEvent<HTMLDivElement>): void {
    if (focusLeftContainer(event.currentTarget, event.relatedTarget)) {
      flushPendingSave(autosaveRef.current);
    }
  }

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

  const sharePopover = activeNote && (
    <ShareButton
      key={activeNote.node.id}
      docId={docIdForNote(activeNote.node.id)}
      noteTitle={activeNote.node.title || ''}
      serverUrl={shareAvailability.serverUrl}
      accessToken={accessToken}
      ensurePublished={publishNoteBeforeShare}
      retrySync={retryShareSync}
      resolveDocId={resolveDocId}
      disabled={!shareAvailability.available}
      disabledReason={shareAvailability.reason}
      showTrigger={false}
      open={shareOpenNoteId === activeNote.node.id}
      onOpenChange={(next) => {
        setShareOpenNote(next ? activeNote.node.id : null);
      }}
      mode={shareMode}
      tempShare={{
        noteId: activeNote.node.id,
        mapping: tempShareMapping,
        getMarkdown: tempShareGetMarkdown,
        onCreate: tempShareCreate,
        onRevoke: tempShareRevoke,
        onForget: tempShareForget,
      }}
    />
  );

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
                <OutlinePanelComponent items={outlineItems} activeId={activeOutlineId} key={activeNote.node.id} onselect={jumpToHeading} />
              )
            : dbPath &&
              activeNote &&
              (detailTab === 'backlinks'
                ? BacklinksPanelComponent && (
                    <BacklinksPanelComponent
                      dbPath={dbPath}
                      noteId={activeNote.node.id}
                      onopen={(id, target) =>
                        openWikiLink ? openWikiLink(id, target) : void openNoteById(id)
                      }
                    />
                  )
                : detailTab === 'metadata'
                  ? MetadataPanelComponent && (
                      <MetadataPanelComponent
                        key={activeNote.node.id}
                        dbPath={dbPath}
                        noteId={activeNote.node.id}
                        title={activeNote.node.title}
                        createdAt={activeNote.node.created_at}
                        updatedAt={activeNote.node.updated_at}
                        onRenameTitle={onRenameTitle}
                        onSetCreatedAt={(iso) => notes.setCreatedAt(activeNote.node.id, iso)}
                      />
                    )
                  : detailTab === 'history'
                    ? HistoryPanelComponent && (
                        <HistoryPanelComponent
                          key={activeNote.node.id}
                          noteUid={activeNote.node.uid}
                          onRolledBack={onHistoryRolledBack}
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

  return (
    <div className="editor-split" onBlur={handlePaneBlur}>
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
            onOpenShare={() => setShareOpenNote(activeNote.node.id)}
            onToggleFullWidth={toggleReadingFullWidth}
            onExportNote={onExportNote}
            exportDisabled={exportDisabled}
            exportDisabledReason={exportDisabledReason}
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
        {/* Title, meta row (folder · date · time) and body share one scroll
            container so the title scrolls away with the note instead of
            staying pinned. Keyed by the editor session so switching notes
            starts at the top. */}
        <div className="editor-scroll" key={editorSessionKey} ref={scrollRef}>
          <div className="editor-title-row">
            <input
              key={activeNote.node.id}
              className="editor-title"
              aria-label="笔记标题"
              spellCheck={false}
              title={activeNote.node.title || '未命名'}
              value={titleEditing ? titleDraft : activeNote.node.title}
              onFocus={(e) => handleTitleFocus(e.target.value)}
              onChange={(e) => handleTitleChange(e.target.value)}
              onBlur={() => void commitTitle()}
              onKeyDown={handleTitleKeydown}
            />
          </div>
          {/* One meta line under the title: folder pill → date → time, with the
              online presence chip pinned to the right edge of the same line. */}
          <div className="editor-meta-row">
            <EditorFolderPicker
              key={activeNote.node.id}
              tree={notes.tree}
              currentFolderId={activeNote.node.parent_id ?? null}
              onMove={onMoveToFolder}
            />
            <CreatedAtField
              key={activeNote.node.id}
              value={activeNote.node.created_at}
              onChange={(iso) => notes.setCreatedAt(activeNote.node.id, iso)}
            />
            <span
              className="save-status"
              role="status"
              aria-live="polite"
              data-state={saveIndicator.state}
              title={`保存状态：${saveIndicator.label}`}
            >
              {saveIndicator.label}
            </span>
            {!sourceView && people && (
              <span className="online-chip" role="status" title={people}>
                {people}
              </span>
            )}
          </div>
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
                      abandonControl.abandonDialog = true;
                    }}
                  >
                    {ABANDON_SAVE_ACTIONS.abandon}
                  </button>
                )}
              </div>
            </div>
          )}
          <div className="editor-body">
            <>
              {sourceMode}
              {!sourceView &&
                (EditorComponent && noteDirReady ? (
                  <EditorComponent
                    key={editorKey}
                    ref={bindEditor}
                    initialDoc={currentDoc}
                    firstLineIndent={firstLineIndent}
                    ariaLabel={(activeNote.node.title || '笔记') + ' 正文'}
                    noteTitle={activeNote.node.title || ''}
                    dbPath={dbPath ?? undefined}
                    noteId={activeNote.node.id}
                    noteDir={noteDir ?? undefined}
                    attachmentSizes={attachmentSizes}
                    resolveAssetUrl={resolveAssetUrl}
                    bodyBytes={docSize.bytes}
                    bodyLines={docSize.lines}
                    onswitchsource={() => void toggleSourceView()}
                    openUrl={handleOpenUrl}
                    revealUrl={handleRevealUrl}
                    exportAttachment={handleExportAttachment}
                    onopenlink={openWikiLink ?? openNoteById}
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

export interface VaultErrorPageProps {
  initError: string;
  vaultPathInput: string;
  onVaultPathInput: (value: string) => void;
  onOpenVault: () => void;
  onRetry: () => void;
}

export function VaultErrorPage({
  initError,
  vaultPathInput,
  onVaultPathInput,
  onOpenVault,
  onRetry,
}: VaultErrorPageProps) {
  return (
    <div className="vault-error" role="alert">
      <h2>无法打开笔记库</h2>
      <p>{initError}</p>
      <label className="vault-path-field">
        笔记库路径
        <input
          value={vaultPathInput}
          onChange={(e) => onVaultPathInput(e.target.value)}
          placeholder="例如 D:\Notes"
        />
      </label>
      <div className="vault-actions">
        <button onClick={onOpenVault}>打开笔记库</button>
        <button onClick={onRetry}>重试</button>
      </div>
    </div>
  );
}
