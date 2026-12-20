import { copyNoteLink, reportOperationError, reportStoreError, runNoteBatch } from '../explorer/explorerActions';
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import ContextMenu from '../../components/ContextMenu';
import InlineRename from '../../components/InlineRename';
import Select from '../../components/Select';
import { usePrompt } from '../../components/usePrompt';
import { parseMoveTarget } from '../../components/promptDialog';
import Glyph from '../../design/Glyph';
import type { NoteSummaryDto } from '../../ipc/bindings';
import type { NotesStore } from '../../stores/notes';
import { useStore } from '../../stores/externalStore';
import { tagsApi } from '../tags/tagsApi';
import { buildBatchMoveTree } from '../explorer/batch';
import type { ExportScope } from '../export/transferFlow';
import { buildCopyLink, buildMenuItems, menuNodeFromNote, type ContextActionId } from '../explorer/contextMenu';
import { buildDeleteConfirm } from '../explorer/deleteConfirm';
import { planReorder } from '../explorer/dnd';
import { explorerApi } from '../explorer/treeApi';
import { navigationKey, nextSelectedIndex } from './listSelection';
import { applyNoteClick, clearSelection, createSelection, pruneSelection, selectAllNotes, selectOnly, selectedInOrder, selectionCount } from './selection';
import { computeVirtualWindow, OVERSCAN, ROW_HEIGHT } from './virtualList';
import './NoteList.css';

interface Props {
  store: NotesStore;
  onselect: (noteId: number) => void;
  /** Import into a folder (`null` = the vault's default folder). */
  onimport?: (parentId: number | null) => void | Promise<void>;
  /** Export a note / selection / the whole library. */
  onexport?: (scope: ExportScope) => void | Promise<void>;
}

export default function NoteList({ store, onselect, onimport, onexport }: Props) {
  useStore(store);
  const { askPrompt, askConfirmAt, dialog } = usePrompt();
  const viewport = useRef<HTMLDivElement>(null);
  const [scrollTop, setTop] = useState(0);
  const [viewportHeight, setHeight] = useState(0);
  const [selection, setSelection] = useState(createSelection);
  const [menu, setMenu] = useState<{ x: number; y: number; ids: number[] }>();
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [hint, setHint] = useState<{ id: number; zone: 'before' | 'after' }>();
  const drag = useRef<number | null>(null);
  const loadVersion = useRef(0);
  const listNotes = useMemo(() => store.filteredNotes,
    [store, store.notes, store.tree, store.folderId, store.filterNoteIds, store.sort, store.desc, store.revision]);
  const folderNames = useMemo(() => new Map(store.tree.map(({ node }) => [node.id, node.title])), [store.tree]);
  const listIds = useMemo(() => listNotes.map(note => note.id), [listNotes]);
  const selectedVisible = useMemo(() => selectedInOrder(listIds, selection), [listIds, selection]);
  const canLoadMore = !store.folder && store.hasMore;
  const win = computeVirtualWindow({ scrollTop, viewportHeight, rowHeight: ROW_HEIGHT, itemCount: listNotes.length, overscan: OVERSCAN });
  const visible = listNotes.slice(win.start, win.end);
  const index = store.selectedNoteId == null ? -1 : listIds.indexOf(store.selectedNoteId);
  const activeDescendant = index < win.start || index >= win.end ? undefined : 'note-option-' + store.selectedNoteId;
  const menuNotes = menu ? listNotes.filter(note => menu.ids.includes(note.id)) : [];

  useLayoutEffect(() => {
    const el = viewport.current!;
    const measure = () => setHeight(el.clientHeight);
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    if (store.dbPath && !store.notes.length && !store.loadingNotes) void load(store.reloadNotes());
    return () => { loadVersion.current++; observer?.disconnect(); };
  }, [store]);

  useLayoutEffect(() => {
    viewport.current!.scrollTop = 0;
    setTop(0);
    setMenu(undefined);
    setRenamingId(null);
    setSelection(clearSelection());
  }, [store.folderId, store.filterNoteIds, store.sort, store.desc]);

  useLayoutEffect(() => {
    setSelection(current => pruneSelection(current, listIds));
  }, [listIds]);

  function scrollRowIntoView(position: number) {
    const el = viewport.current;
    if (!el || !el.clientHeight || position < 0) return;
    const top = position * ROW_HEIGHT;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_HEIGHT > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_HEIGHT - el.clientHeight;
    setTop(el.scrollTop);
  }

  useLayoutEffect(() => {
    scrollRowIntoView(index);
  }, [store.selectedNoteId]);

  function rowSelected(id: number) {
    return selection.selected.size > 1 ? selection.selected.has(id) : id === store.selectedNoteId;
  }

  function select(note: NoteSummaryDto, event?: MouseEvent) {
    const mods = { ctrl: !!event?.ctrlKey, meta: !!event?.metaKey, shift: !!event?.shiftKey };
    setSelection(event ? applyNoteClick(selection, listNotes, note.id, mods) : selectOnly(note.id));
    store.selectNote(note.id);
    if (!mods.ctrl && !mods.meta && !mods.shift) onselect(note.id);
  }

  function handleListKeydown(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      setSelection(selectAllNotes(listNotes));
      return;
    }
    if (event.key === 'F2') {
      const note = listNotes.find((item) => item.id === store.selectedNoteId);
      if (note) {
        event.preventDefault();
        startRename(note);
      }
      return;
    }
    if (event.key === 'Escape') {
      setSelection(clearSelection());
      return;
    }
    const key = navigationKey(event.key);
    if (!key) return;
    const current = index;
    const next = nextSelectedIndex(current, listNotes.length, key);
    if (next === null || !listNotes[next]) return;
    event.preventDefault();
    select(listNotes[next]);
    scrollRowIntoView(next);
  }

  async function load(request: Promise<void>) {
    const version = ++loadVersion.current;
    const path = store.dbPath;
    try {
      await request;
      if (version === loadVersion.current && path && path === store.dbPath && !store.loadingNotes) {
        reportStoreError(store);
      }
    } catch (reason) {
      if (version === loadVersion.current) reportOperationError(reason);
    }
  }

  async function run(task: () => Promise<void>) {
    try { await task(); }
    catch (reason) { reportOperationError(reason); }
  }

  function subject(ids: number[]) {
    return ids.length === 1 ? '「' + (listNotes.find(note => note.id === ids[0])?.title || '未命名') + '」' : '选中的 ' + ids.length + ' 条笔记';
  }

  async function moveIds(ids: number[]) {
    const result = await askPrompt({ title: '移动' + subject(ids), label: '目标文件夹', confirmLabel: '移动',
      tree: buildBatchMoveTree(store.tree, ids) });
    if (result === null) return;
    const target = parseMoveTarget(result);
    if (target === undefined) return;
    await runNoteBatch(store, ids, id => store.moveNode(id, target));
    await store.reloadNotes();
    reportStoreError(store);
    setSelection(clearSelection());
  }

  async function deleteIds(ids: number[], point?: { x: number; y: number }) {
    const input =
      ids.length === 1
        ? { kind: 'note' as const, title: listNotes.find((note) => note.id === ids[0])?.title }
        : { kind: 'notes' as const, count: ids.length };
    const copy = buildDeleteConfirm(input);
    const anchor = point ?? { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    const confirmed = await askConfirmAt(copy.heading, {
      x: anchor.x,
      y: anchor.y,
      detail: copy.detail,
    });
    if (!confirmed) return;
    await runNoteBatch(store, ids, id => store.deleteNode(id));
    setSelection(clearSelection());
  }

  async function tagIds(ids: number[]) {
    const tag = (await askPrompt({ title: '给 ' + ids.length + ' 条笔记加标签', label: '标签', confirmLabel: '添加', placeholder: '例如 项目/计划' }))?.trim();
    if (!tag || !store.dbPath) return;
    for (const id of ids) await tagsApi.assignTag(store.dbPath, id, tag);
    await store.reloadNotes();
    reportStoreError(store);
    store.revision++;
    setSelection(clearSelection());
  }

  function focusRowSoon(id: number): void {
    const focus = () => document.getElementById('note-option-' + id)?.focus();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus);
    else setTimeout(focus, 0);
  }

  function startRename(note: NoteSummaryDto) {
    setMenu(undefined);
    setRenamingId(note.id);
  }

  function cancelRename(id: number) {
    setRenamingId(null);
    focusRowSoon(id);
  }

  function commitRename(note: NoteSummaryDto, title: string) {
    setRenamingId(null);
    focusRowSoon(note.id);
    void run(async () => { await store.renameNode(note.id, title); reportStoreError(store); });
  }

  function openMenu(note: NoteSummaryDto, event: MouseEvent) {
    event.preventDefault();
    const group = selection.selected.has(note.id);
    if (!group) {
      setSelection(selectOnly(note.id));
      store.selectNote(note.id);
    }
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({ x: event.clientX || rect.left, y: event.clientY || rect.bottom, ids: group ? selectedVisible : [note.id] });
  }

  async function act(action: ContextActionId) {
    const note = menuNotes[0];
    const ids = menuNotes.map(item => item.id);
    // Capture the menu anchor before closing it so the delete confirmation
    // popover opens at the cursor position.
    const anchor = menu ? { x: menu.x, y: menu.y } : undefined;
    setMenu(undefined);
    if (!note) return;
    switch (action) {
      case 'open': return select(note);
      case 'rename':
        startRename(note);
        break;
      case 'move': return moveIds(ids);
      case 'import': {
        await onimport?.(note.parent_id ?? null);
        return;
      }
      case 'export': {
        // A single note exports through the save dialog; several selected
        // notes export each into the chosen directory.
        if (ids.length > 1) {
          await onexport?.({ kind: 'nodes', nodeIds: ids });
        } else {
          await onexport?.({ kind: 'note-file', nodeId: note.id, title: note.title });
        }
        return;
      }
      case 'delete': return deleteIds(ids, anchor);
      case 'copy-link': {
        const link = buildCopyLink(menuNodeFromNote(note));
        if (link) await copyNoteLink(link);
      }
    }
  }

  async function drop(target: NoteSummaryDto) {
    const dragged = listNotes.find(note => note.id === drag.current);
    drag.current = null;
    setHint(undefined);
    if (!store.dbPath || !dragged || dragged.id === target.id) return;
    if (dragged.parent_id !== target.parent_id) {
      if (await store.moveNode(dragged.id, target.parent_id ?? null)) await store.reloadNotes();
      reportStoreError(store);
      return;
    }
    const siblings = (store.folderNotes ?? store.notes).filter(note => note.parent_id === dragged.parent_id);
    const plan = planReorder(siblings, dragged.id, target.id, hint?.id === target.id ? hint.zone : 'after');
    if (!plan.ok) return;
    for (const update of plan.sorts) await explorerApi.reorderNode(store.dbPath, update.id, update.sort);
    await store.refreshTree();
    reportStoreError(store);
    store.revision++;
  }

  return <div className="note-list">
    <div className="list-heading">
      {store.folder ? <button onClick={() => { store.folderId = null; }} title="返回全部笔记">
        <Glyph name="folder" /><strong>{store.folder.title}</strong><Glyph name="close" size={14} />
      </button> : <strong>{store.filterActive ? '筛选结果' : '全部笔记'}</strong>}
      <small aria-live="polite">{store.filterActive && !store.folder ?
        <>已加载 {store.notes.length} 条中 {listNotes.length} 条匹配</> :
        <>{canLoadMore ? '已加载' : '共'} {listNotes.length} 条</>}</small>
    </div>
    <div className="controls">
      <Select
        className="note-list-sort-select"
        aria-label="排序字段"
        listLabel="排序字段"
        value={store.sort}
        options={[
          { value: 'updated', label: '最近更新' },
          { value: 'created', label: '创建时间' },
          { value: 'title', label: '标题' },
        ]}
        onChange={next => void load(store.setSort(next as NotesStore['sort'], store.desc))}
      />
      <button aria-label="切换排序方向" onClick={() => void load(store.setSort(store.sort, !store.desc))}>{store.desc ? '↓ 降序' : '↑ 升序'}</button>
    </div>
    {selectionCount(selection) >= 2 && <div role="toolbar" aria-label="批量操作">
      已选 {selectedVisible.length} 条
      <button onClick={() => void run(() => moveIds(selectedVisible))}>移动</button>
      <button onClick={() => void run(() => tagIds(selectedVisible))}>加标签</button>
      <button className="danger" onClick={(event) => {
        const box = event.currentTarget.getBoundingClientRect();
        const point = { x: event.clientX || box.left + box.width / 2, y: event.clientY || box.bottom };
        void run(() => deleteIds(selectedVisible, point));
      }}>删除</button>
      <button aria-label="取消选择" onClick={() => setSelection(clearSelection())}><Glyph name="close" size={14} /></button>
    </div>}
    <div className="note-viewport" ref={viewport} onScroll={({ currentTarget: el }) => {
      setTop(el.scrollTop);
      if (canLoadMore && !store.loadingNotes && el.scrollTop + el.clientHeight >= (listNotes.length - 6) * ROW_HEIGHT) void load(store.loadMore());
    }}>
      {!listNotes.length && !store.loadingNotes ? <p>{store.filterActive && canLoadMore ?
        `当前已加载 ${store.notes.length} 条无匹配，可加载更多` : store.filterActive ? '没有匹配此标签的笔记' : '暂无笔记'}</p> :
        <div role="listbox" aria-label="笔记列表" aria-multiselectable="true" aria-activedescendant={activeDescendant}
          tabIndex={0} onKeyDown={handleListKeydown} style={{ position: 'relative', height: win.totalHeight }}>
          {visible.map((note, offset) => {
            const editing = renamingId === note.id;
            const meta = <>
              <Glyph name="file" size={16} />
              <span>{note.parent_id == null ? '根目录' : folderNames.get(note.parent_id)}</span>
              <time>{(store.sort === 'created' ? note.created_at : note.updated_at).slice(0, 10)}</time>
            </>;
            return <div className="row" key={note.id}
              style={{ top: (win.start + offset) * ROW_HEIGHT, height: ROW_HEIGHT }}
              draggable={!editing} data-drop={hint?.id === note.id ? hint.zone : undefined}
              onContextMenu={event => {
                if ((event.target as HTMLElement).closest('input')) return;
                openMenu(note, event);
              }}
              onDragStart={event => {
                if (editing) { event.preventDefault(); return; }
                drag.current = note.id;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', String(note.id));
              }}
              onDragEnd={() => { drag.current = null; setHint(undefined); }}
              onDragOver={event => {
                if (drag.current === null || drag.current === note.id) return;
                event.preventDefault();
                const box = event.currentTarget.getBoundingClientRect();
                setHint({ id: note.id, zone: event.clientY < box.top + box.height / 2 ? 'before' : 'after' });
              }}
              onDrop={event => { event.preventDefault(); void run(() => drop(note)); }}>
              {editing ? (
                <div className="item editing" role="option" id={'note-option-' + note.id} aria-selected={rowSelected(note.id)}>
                  <Glyph name="file" size={16} />
                  <InlineRename key={note.id}
                    initialValue={note.title || '未命名'}
                    ariaLabel={'重命名笔记「' + (note.title || '未命名') + '」'}
                    onCommit={title => commitRename(note, title)}
                    onCancel={() => cancelRename(note.id)} />
                  {meta}
                </div>
              ) : (
                <button className="item" role="option" id={'note-option-' + note.id} aria-selected={rowSelected(note.id)}
                  onClick={event => select(note, event)}>
                  <Glyph name="file" size={16} />
                  <strong onDoubleClick={event => {
                    event.preventDefault();
                    event.stopPropagation();
                    startRename(note);
                  }}>{note.title || '未命名'}</strong>
                  <span>{note.parent_id == null ? '根目录' : folderNames.get(note.parent_id)}</span>
                  <time>{(store.sort === 'created' ? note.created_at : note.updated_at).slice(0, 10)}</time>
                </button>
              )}
              <button className="note-actions" aria-haspopup="menu" aria-label={'更多操作：' + (note.title || '未命名')}
                onClick={event => openMenu(note, event)}><Glyph name="more" /></button>
            </div>;
          })}
        </div>}
      {store.loadingNotes && <p role="status">加载中…</p>}
    </div>
    {canLoadMore && <button disabled={store.loadingNotes} onClick={() => void load(store.loadMore())}>加载更多</button>}
    {menu && menuNotes.length > 0 && <ContextMenu x={menu.x} y={menu.y} items={buildMenuItems(menuNotes.map(menuNodeFromNote))}
      onaction={action => void run(() => act(action))} onclose={() => setMenu(undefined)} />}
    {dialog}
  </div>;
}
