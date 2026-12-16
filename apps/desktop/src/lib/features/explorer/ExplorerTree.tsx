import { useState, useLayoutEffect, useReducer } from 'react';
import ContextMenu from '../../components/ContextMenu';
import { usePrompt } from '../../components/usePrompt';
import { useStore } from '../../stores/externalStore';
import './ExplorerTree.css';
import type { TreeEntryDto } from '../../ipc/bindings';
import type { NotesStore } from '../../stores/notes';
import { buildBatchMoveOptions } from './batch';
import { readBrowseMode, writeBrowseMode } from './browseMode';
import { buildMenuItems, buildBlankMenuItems, menuNodeFromEntry } from './contextMenu';
import { buildDeleteConfirm } from './deleteConfirm';
import ExplorerEmpty from './ExplorerEmpty';
import ExplorerHeader from './ExplorerHeader';
import ExplorerRootDrop from './ExplorerRootDrop';
import ExplorerRow from './ExplorerRow';
import { createExplorerActions } from './explorerActions';
import { createExplorerDrag } from './explorerDrag';
import {
  clearSelection,
  createSelection,
  pruneSelection,
  selectOnly,
  selectedInOrder,
  selectionCount,
  type SelectionState,
} from './selection';
import { handleTreeKeydown, type TreeKeyboardHost } from './treeKeyboard';
import { guideColumns, visibleEntries } from './treeLogic';

export { BROWSE_MODE_STORAGE_KEY } from './browseMode';

interface Props {
  store: NotesStore;
  onfolder: (id: number) => void;
  oncreate: (parent: number | null) => void;
  onselectnote?: (noteId: number) => void;
  /** Called after a mutation, so hosts can drop derived caches. */
  onmutate?: () => void;
}

function createTree(refresh: () => void) {
  let treeEl: HTMLUListElement | null = null;
  let rootDropEl: HTMLDivElement | null = null;
  let collapsed = new Set<number>();
  let selection: SelectionState = createSelection();
  let menu: { x: number; y: number; ids: number[]; blank?: boolean } | null = null;
  /** Row currently being renamed in place (null when not editing). */
  let editingId: number | null = null;
  /** Browse tab middle pane has two persistent modes, remembered across launches. */
  let browseMode: 'tree' | 'directory' = readBrowseMode();
  let currentDir: number | null = null;
  let dirHistory: Array<number | null> = [];
  let dirForward: Array<number | null> = [];
  /** Direction of a pending directory enter/back transition (played after render). */
  let pendingDirMotion: 'forward' | 'backward' | null = null;
  /** Last creation the tree revealed (highlights, expands and scrolls to it). */
  let handledRevealToken = -1;
  /** Newly created row waiting to be scrolled into view after render. */
  let pendingScrollId: number | null = null;
  let visible: TreeEntryDto[] = [];
  let visibleIds: number[] = [];
  let parentIds = new Set<number>();
  let parentId: number | null = null;
  let positions = new Map<string, number>();
  let currentStore: NotesStore | null = null;
  let currentOnMutate: (() => void) | undefined;

  function hasChildren(id: number): boolean {
    return parentIds.has(id);
  }

  function toggle(id: number): void {
    const next = new Set(collapsed);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    collapsed = next;
  }

  const drag = createExplorerDrag({
    refresh,
    getTreeEl: () => treeEl,
    getRootDropEl: () => rootDropEl,
    getCollapsed: () => collapsed,
    toggle,
    hasChildren,
    getVisible: () => visible,
    getVisibleIds: () => visibleIds,
    getBrowseMode: () => browseMode,
    getSelection: () => selection,
    clearSelection: () => {
      selection = clearSelection();
    },
    getStore: () => currentStore as NotesStore,
    getOnMutate: () => currentOnMutate,
  });
  const {
    dragTransform,
    onDragStart,
    onDragEnd,
    onTreeDragOver,
    onTreeDragLeave,
    onTreeDrop,
    onRootDragOver,
    onRootDragLeave,
    onRootDrop,
  } = drag;

  /** Expand every collapsed ancestor of `start` so its row becomes visible. */
  function expandAncestors(start: number | null): void {
    if (start === null) return;
    const byId = new Map((currentStore?.tree ?? []).map(({ node }) => [node.id, node]));
    let next: Set<number> | null = null;
    const seen = new Set<number>();
    let current: number | null = start;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      if (collapsed.has(current)) {
        next = next ?? new Set(collapsed);
        next.delete(current);
      }
      current = byId.get(current)?.parent_id ?? null;
    }
    if (next) collapsed = next;
  }

  function animateRows() {
    const next = new Map<string, number>();
    for (const row of treeEl?.querySelectorAll<HTMLElement>('[data-node]') ?? []) {
      const key = row.dataset.node!;
      const top = row.offsetTop;
      const old = positions.get(key);
      if (
        old != null &&
        old !== top &&
        !drag.isDragging() &&
        row.animate &&
        !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      ) {
        row.animate([{ translate: '0 ' + (old - top) + 'px' }, { translate: '0 0' }], {
          duration: 180,
          easing: 'ease-out',
        });
      }
      next.set(key, top);
    }
    positions = next;
    const direction = pendingDirMotion;
    if (direction && treeEl) {
      pendingDirMotion = null;
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (!reduce && typeof treeEl.animate === 'function') {
        const treeOffset = direction === 'forward' ? '16px 0' : '-16px 0';
        treeEl.animate(
          [
            { opacity: 0, translate: treeOffset },
            { opacity: 1, translate: '0 0' },
          ],
          { duration: 220, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' },
        );
      }
    }
    // Smoothly bring a freshly created row into view (after a directory switch
    // or ancestor expansion has rendered it). While the browse tab is hidden,
    // keep the request pending so it scrolls once the tab is shown again.
    if (pendingScrollId !== null && treeEl && !treeEl.closest('[hidden]')) {
      const id = pendingScrollId;
      pendingScrollId = null;
      const row = treeEl.querySelector<HTMLElement>(`[data-node="${id}"]`);
      if (row) {
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        if (typeof row.scrollIntoView === 'function') {
          row.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
        } else if (typeof treeEl.scrollTo === 'function') {
          const top = row.offsetTop - treeEl.clientHeight / 2 + row.offsetHeight / 2;
          treeEl.scrollTo({ top: Math.max(0, top), behavior: reduce ? 'auto' : 'smooth' });
        }
      }
    }
  }

  function render(
    { store, onfolder, oncreate, onselectnote, onmutate }: Props,
    { askPrompt, askConfirmAt, dialog }: ReturnType<typeof usePrompt>,
  ) {
    currentStore = store;
    currentOnMutate = onmutate;
    // A node was just created (note or folder): highlight it with the normal
    // selected-row pill, expand its ancestors in tree mode, or switch the
    // file-manager listing to the folder that owns it; then scroll to it.
    if (store.revealToken !== handledRevealToken && store.revealNodeId !== null) {
      handledRevealToken = store.revealToken;
      const revealEntry = store.tree.find(({ node }) => node.id === store.revealNodeId);
      if (revealEntry) {
        pendingScrollId = revealEntry.node.id;
        if (browseMode === 'tree') {
          expandAncestors(revealEntry.node.parent_id ?? null);
          selection = selectOnly(revealEntry.node.id);
        } else {
          const owner = revealEntry.node.parent_id ?? null;
          if (owner !== currentDir) {
            dirHistory = [...dirHistory, currentDir];
            dirForward = [];
            currentDir = owner;
            selection = selectOnly(revealEntry.node.id);
            editingId = null;
            menu = null;
            positions = new Map();
            pendingDirMotion = 'forward';
          } else {
            selection = selectOnly(revealEntry.node.id);
          }
        }
      }
    }
    if (browseMode === 'directory') {
      if (currentDir !== null) {
        const current = store.tree.find(({ node }) => node.id === currentDir)?.node;
        if (!current || current.node_type !== 'folder' || current.deleted) {
          currentDir = null;
          dirHistory = [];
          dirForward = [];
          pendingDirMotion = null;
        }
      }
      visible = store.tree
        .filter(({ node }) => (node.parent_id ?? null) === currentDir && !node.deleted)
        .map((entry) => ({ ...entry, depth: 0 }));
    } else {
      visible = visibleEntries(store.tree, collapsed);
    }
    visibleIds = visible.map((entry) => entry.node.id);
    if (editingId !== null && !visibleIds.includes(editingId)) {
      editingId = null;
    }
    selection = pruneSelection(selection, visibleIds);
    const selectedVisible = selectedInOrder(visibleIds, selection);
    const guides = guideColumns(visible);
    parentIds = new Set(store.tree.map((e) => e.node.parent_id).filter((id): id is number => id !== null));
    const selected = store.tree.find((e) => e.node.id === store.selectedNodeId)?.node;
    parentId = browseMode === 'directory'
      ? currentDir
      : selected?.node_type === 'folder'
        ? selected.id
        : (selected?.parent_id ?? null);
    const menuNodes = menu && !menu.blank
      ? store.tree.filter((e) => menu!.ids.includes(e.node.id)).map(menuNodeFromEntry)
      : [];
    const menuItems = menu?.blank ? buildBlankMenuItems() : buildMenuItems(menuNodes);
    const dragIds = drag.getDraggingIds();
    const dragRoots = drag.getDragRoots();
    const dragOver = drag.getDragOver();
    const dragBadge = drag.getDragBadge();
    const isDragging = dragIds.length > 0;
    function rowSelected(id: number): boolean {
      return selection.selected.size > 1 ? selection.selected.has(id) : store.selectedNodeId === id;
    }

    function titleOf(id: number): string {
      return store.tree.find((entry) => entry.node.id === id)?.node.title ?? '未命名';
    }

    /** Put keyboard focus back on the row after an inline rename ends. */
    function focusRowSoon(id: number): void {
      const focus = () => {
        // A newer inline rename (for example a freshly created folder) may
        // have started before this frame; never steal its focus.
        if (editingId !== null) {
          return;
        }
        treeEl
          ?.querySelector<HTMLButtonElement>(`[data-node="${id}"] .label`)
          ?.focus();
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(focus);
      } else {
        setTimeout(focus, 0);
      }
    }

    /** Turn a row's label into the in-place rename input. */
    function startRename(entry: TreeEntryDto): void {
      editingId = entry.node.id;
      refresh();
    }

    function cancelRename(id: number): void {
      editingId = null;
      refresh();
      focusRowSoon(id);
    }

    function commitRename(id: number, title: string): void {
      editingId = null;
      refresh();
      focusRowSoon(id);
      void (async () => {
        try {
          await store.renameNode(id, title);
          onmutate?.();
        } catch (reason) {
          store.error = reason instanceof Error ? reason.message : String(reason);
        } finally {
          refresh();
        }
      })();
    }

    function directoryCrumbs(id: number | null): Array<{ id: number | null; title: string }> {
      const crumbs: Array<{ id: number | null; title: string }> = [
        { id: null, title: '主目录' },
      ];
      if (id === null) return crumbs;
      const byId = new Map(store.tree.map(({ node }) => [node.id, node]));
      const chain: Array<{ id: number; title: string }> = [];
      let current: number | null = id;
      const seen = new Set<number>();
      while (current !== null && !seen.has(current)) {
        seen.add(current);
        const node = byId.get(current);
        if (!node) break;
        chain.unshift({ id: node.id, title: node.title || '未命名' });
        current = node.parent_id ?? null;
      }
      return [...crumbs, ...chain];
    }

    function renameCurrentFolder(title: string): void {
      if (currentDir === null) return;
      const id = currentDir;
      void (async () => {
        await store.renameNode(id, title);
        onmutate?.();
        refresh();
      })();
    }

    function resetDirectorySelection(): void {
      selection = clearSelection();
      editingId = null;
      menu = null;
      positions = new Map();
      pendingDirMotion = null;
    }

    function enterDirectory(id: number): void {
      dirHistory = [...dirHistory, currentDir];
      dirForward = [];
      currentDir = id;
      resetDirectorySelection();
      pendingDirMotion = 'forward';
      store.selectNode(id);
      onfolder(id);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function goBackDirectory(): void {
      if (dirHistory.length === 0) return;
      const previous = dirHistory[dirHistory.length - 1];
      dirHistory = dirHistory.slice(0, -1);
      dirForward = [...dirForward, currentDir];
      currentDir = previous;
      resetDirectorySelection();
      pendingDirMotion = 'backward';
      store.selectNode(previous);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function goForwardDirectory(): void {
      if (dirForward.length === 0) return;
      const next = dirForward[dirForward.length - 1];
      dirForward = dirForward.slice(0, -1);
      dirHistory = [...dirHistory, currentDir];
      currentDir = next;
      resetDirectorySelection();
      pendingDirMotion = 'forward';
      store.selectNode(next);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function goUpDirectory(): void {
      if (currentDir === null) return;
      const current = store.tree.find(({ node }) => node.id === currentDir)?.node;
      const parent = current?.parent_id ?? null;
      dirHistory = [...dirHistory, currentDir];
      dirForward = [];
      currentDir = parent;
      resetDirectorySelection();
      pendingDirMotion = 'backward';
      store.selectNode(parent);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function navigateToDirectory(target: number | null): void {
      if (target === currentDir) return;
      dirHistory = [...dirHistory, currentDir];
      dirForward = [];
      currentDir = target;
      resetDirectorySelection();
      pendingDirMotion = 'backward';
      store.selectNode(target);
      if (treeEl) treeEl.scrollTop = 0;
      refresh();
    }

    function setBrowseMode(next: 'tree' | 'directory'): void {
      if (browseMode === next) return;
      browseMode = next;
      writeBrowseMode(next);
      selection = clearSelection();
      editingId = null;
      menu = null;
      drag.clearDropTarget();
      refresh();
    }

    const keyboardHost: TreeKeyboardHost = {
      store,
      getVisible: () => visible,
      getVisibleIds: () => visibleIds,
      getBrowseMode: () => browseMode,
      getCollapsed: () => collapsed,
      getDirHistory: () => dirHistory,
      getTreeEl: () => treeEl,
      getSelection: () => selection,
      setSelection: (next) => {
        selection = next;
      },
      hasChildren,
      toggle,
      goBackDirectory,
      enterDirectory,
      startRename,
    };
    const {
      selectEntry,
      newFolderIn,
      newFolder,
      moveIds,
      deleteIds,
      tagIds,
      openMenu,
      openBlankMenu,
      handleMenuAction,
    } = createExplorerActions({
      store,
      onfolder,
      oncreate,
      onselectnote,
      onmutate,
      refresh,
      askDeleteConfirm: (input, point) => {
        const copy = buildDeleteConfirm(input);
        return askConfirmAt(copy.heading, { x: point.x, y: point.y, detail: copy.detail });
      },
      askMove: (moving) =>
        askPrompt({
          title: moving.length === 1 ? `移动「${titleOf(moving[0])}」` : `移动选中的 ${moving.length} 项`,
          label: '目标文件夹',
          confirmLabel: '移动',
          options: buildBatchMoveOptions(store.tree, moving),
        }),
      askTag: (noteIds) =>
        askPrompt({
          title: `给 ${noteIds.length} 条笔记加标签`,
          label: '标签',
          confirmLabel: '添加',
          placeholder: '例如 项目/计划',
        }),
      getSelection: () => selection,
      setSelection: (next) => {
        selection = next;
      },
      getEditingId: () => editingId,
      setEditingId: (next) => {
        editingId = next;
      },
      getCollapsed: () => collapsed,
      toggle,
      getVisibleIds: () => visibleIds,
      getBrowseMode: () => browseMode,
      getMenu: () => menu,
      setMenu: (next) => {
        menu = next;
      },
      getParentId: () => parentId,
      getCurrentDir: () => currentDir,
      startRename,
      enterDirectory,
    });

    function run(task: Promise<void>) {
      refresh();
      void task.finally(refresh);
    }
    return (
      <>
        <div
          className="explorer"
          onContextMenu={(event) => {
            const target = event.target as HTMLElement;
            if (target.closest('.row, input, button')) {
              return;
            }
            openBlankMenu(event);
            refresh();
          }}
        >
          <ExplorerHeader
            browseMode={browseMode}
            canGoBack={dirHistory.length > 0}
            canGoForward={dirForward.length > 0}
            canGoUp={currentDir !== null}
            crumbs={browseMode === 'directory' ? directoryCrumbs(currentDir) : []}
            onBack={() => {
              goBackDirectory();
              refresh();
            }}
            onForward={() => {
              goForwardDirectory();
              refresh();
            }}
            onUp={() => {
              goUpDirectory();
              refresh();
            }}
            onNavigate={(id) => {
              navigateToDirectory(id);
            }}
            onRenameCurrent={renameCurrentFolder}
            onNewFolder={() => run(newFolder())}
            onNewNote={() => {
              const target = browseMode === 'directory' ? currentDir : parentId;
              if (browseMode === 'tree' && target != null && collapsed.has(target)) toggle(target);
              oncreate(target);
              refresh();
            }}
            onModeChange={(next) => {
              pendingDirMotion = null;
              setBrowseMode(next);
              refresh();
            }}
          />
          {selectionCount(selection) >= 2 && (
            <div className="batch-bar" role="toolbar" aria-label="批量操作">
              <span className="batch-count">已选 {selectionCount(selection)} 项</span>
              <button onClick={() => run(moveIds(selectedVisible))}>移动</button>
              <button onClick={() => run(tagIds(selectedVisible))}>加标签</button>
              <button
                className="danger"
                onClick={(event) => {
                  const box = event.currentTarget.getBoundingClientRect();
                  run(
                    deleteIds(selectedVisible, {
                      x: event.clientX || box.left + box.width / 2,
                      y: event.clientY || box.bottom,
                    }),
                  );
                }}
              >
                删除
              </button>
            </div>
          )}
          {store.error && (
            <p className="error" role="alert">
              {store.error}
            </p>
          )}
          {browseMode === 'directory' && (
            <div className="file-columns" aria-hidden="true">
              <span className="col-name">名称</span>
              <span className="cell-created">创建时间</span>
              <span className="cell-updated">修改时间</span>
              <span className="col-actions" />
            </div>
          )}
          {!visible.length && !store.loadingTree && (
            <ExplorerEmpty
              browseMode={browseMode}
              onNewFolder={() => run(newFolder())}
              onNewNote={() => {
                oncreate(browseMode === 'directory' ? currentDir : parentId);
                refresh();
              }}
            />
          )}
          <ul
            className="tree"
            ref={(el) => {
              treeEl = el;
            }}
            role="tree"
            aria-label={browseMode === 'directory' ? '当前目录内容' : '全部目录树'}
            aria-multiselectable="true"
            tabIndex={0}
            onKeyDown={(e) => {
              handleTreeKeydown(e.nativeEvent, keyboardHost);
              refresh();
            }}
            onDragOver={(e) => {
              onTreeDragOver(e);
              refresh();
            }}
            onDrop={(e) => {
              onTreeDrop(e);
              refresh();
            }}
            onDragLeave={(e) => {
              onTreeDragLeave(e);
              refresh();
            }}
          >
            {visible.map((entry) => {
              const { node } = entry;
              const dragging = dragIds.includes(node.id);
              const expanded = !collapsed.has(node.id);
              const chosen = rowSelected(entry.node.id);
              const editing = editingId === node.id;
              return (
                <ExplorerRow
                  key={node.id}
                  entry={entry}
                  browseMode={browseMode}
                  chosen={chosen}
                  editing={editing}
                  dragging={dragging}
                  expanded={expanded}
                  showBadge={dragging && dragRoots.includes(node.id)}
                  dragBadge={dragBadge}
                  dropZone={dragOver?.targetId === node.id ? dragOver.zone : null}
                  guides={guides.get(node.id)}
                  dragTransform={dragTransform}
                  hasChildren={hasChildren}
                  onSelect={(rowEntry, event) => {
                    selectEntry(rowEntry, event);
                    refresh();
                  }}
                  startRename={startRename}
                  commitRename={commitRename}
                  cancelRename={cancelRename}
                  onMenu={(entry, event) => {
                    openMenu(entry, event);
                    refresh();
                  }}
                  onToggle={(id) => {
                    toggle(id);
                    refresh();
                  }}
                  newFolderIn={newFolderIn}
                  run={run}
                  onCreateNoteInFolder={(id) => {
                    if (collapsed.has(id)) toggle(id);
                    oncreate(id);
                    refresh();
                  }}
                  onselectnote={onselectnote}
                  enterDirectory={enterDirectory}
                  onDragStart={(rowEntry, event) => {
                    onDragStart(rowEntry, event);
                    refresh();
                  }}
                  onDragEnd={() => {
                    onDragEnd();
                    refresh();
                  }}
                />
              );
            })}
          </ul>
          <ExplorerRootDrop
            active={dragOver?.zone === 'root'}
            hidden={
              !isDragging ||
              browseMode === 'directory' ||
              dragRoots.some(
                (id) => store.tree.find((row) => row.node.id === id)?.node.node_type === 'note',
              )
            }
            dropRef={(el) => {
              rootDropEl = el;
            }}
            onDragOver={(e) => {
              onRootDragOver(e);
              refresh();
            }}
            onDragLeave={(e) => {
              onRootDragLeave(e);
              refresh();
            }}
            onDrop={(e) => {
              onRootDrop(e);
              refresh();
            }}
          />
        </div>
        {dialog}
        {menu && (
          <ContextMenu
            x={menu.x}
            y={menu.y}
            items={menuItems}
            onaction={(id) => run(handleMenuAction(id))}
            onclose={() => {
              menu = null;
              refresh();
            }}
          />
        )}
      </>
    );
  }
  return {
    render,
    animateRows,
    dispose: () => drag.dispose(),
  };
}
export default function ExplorerTree(props: Props) {
  useStore(props.store);
  const prompt = usePrompt();
  const [, refresh] = useReducer((n) => n + 1, 0);
  const [tree] = useState(() => createTree(refresh));
  useLayoutEffect(tree.animateRows);
  useLayoutEffect(() => tree.dispose, [tree]);
  return tree.render(props, prompt);
}
