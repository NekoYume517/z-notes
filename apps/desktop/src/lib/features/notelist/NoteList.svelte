<script lang="ts">
  // Virtualized, cursor-paginated note list (N9/N43, multi-select and drag added
  // in N22).
  //
  // The list is a fixed-row-height windowed scroller: only the rows that
  // intersect the viewport (plus an overscan buffer) are ever mounted, so a
  // vault with thousands of notes scrolls smoothly. Data and selection come
  // from the shell's single `NotesStore`, so the explorer, list and editor all
  // describe the same vault state. Multi-row selection, the right-click menu and
  // drag reordering reuse the same pure helpers as the tree (`../explorer/*`).
  import { onMount } from 'svelte';

  import Dialog from '../../components/Dialog.svelte';
  import ContextMenu from '../../components/ContextMenu.svelte';
  import {
    createPromptRequest,
    parseMoveTarget,
    type PromptDialogConfig,
    type PromptDialogRequest,
  } from '../../components/promptDialog';
  import type { NoteSummaryDto } from '../../ipc/bindings';
  import type { NotesStore } from '../../stores/notes.svelte';
  import { tagsApi } from '../tags/tagsApi';
  import { buildBatchMoveOptions } from '../explorer/batch';
  import { buildConfirmConfig, isConfirmed } from '../explorer/confirm';
  import {
    buildCopyLink,
    buildMenuItems,
    menuNodeFromNote,
    type ContextActionId,
  } from '../explorer/contextMenu';
  import { planReorder } from '../explorer/dnd';
  import { explorerApi } from '../explorer/treeApi';
  import { navigationKey, nextSelectedIndex } from './listSelection';
  import {
    applyNoteClick,
    clearSelection,
    createSelection,
    pruneSelection,
    selectAllNotes,
    selectOnly,
    selectedInOrder,
    selectionCount,
    type SelectionState,
  } from './selection';
  import { computeVirtualWindow, OVERSCAN, ROW_HEIGHT } from './virtualList';

  type SortKey = 'updated' | 'title' | 'created';

  interface Props {
    store: NotesStore;
    onselect?: (noteId: number) => void;
    /** Called after a mutation, so hosts can drop derived caches. */
    onmutate?: () => void;
  }

  let { store, onselect, onmutate }: Props = $props();

  const sortOptions: { value: SortKey; label: string }[] = [
    { value: 'updated', label: '最近更新' },
    { value: 'title', label: '标题' },
    { value: 'created', label: '创建时间' },
  ];

  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let viewportEl = $state<HTMLDivElement>();

  /** The prompt currently on screen, or `null`. The caller awaits its value. */
  let promptRequest = $state<PromptDialogRequest | null>(null);
  /** The confirmation dialog currently on screen, or `null`. */
  let confirmRequest = $state<PromptDialogRequest | null>(null);

  /** Multi-row selection over the loaded notes. */
  let selection = $state<SelectionState>(createSelection());

  /** Note currently being dragged, or `null`. */
  let dragId = $state<number | null>(null);
  /** The hover gap: before/after a row. */
  let dropHint = $state<{ targetId: number; zone: 'before' | 'after' } | null>(null);
  /** Open context menu: position plus the ids it acts on. */
  let menu = $state<{ x: number; y: number; ids: number[] } | null>(null);

  /**
   * Open the in-app dialog and resolve with the submitted value
   * (`null` on cancel / Escape / backdrop).
   */
  function askPrompt(config: PromptDialogConfig): Promise<string | null> {
    return new Promise((resolve) => {
      promptRequest = createPromptRequest(config, resolve);
    });
  }

  function settlePrompt(value: string | null): void {
    const request = promptRequest;
    promptRequest = null;
    request?.resolve(value);
  }

  function askConfirm(title: string, confirmLabel: string): Promise<boolean> {
    return new Promise((resolve) => {
      confirmRequest = createPromptRequest(buildConfirmConfig(title, confirmLabel), (value) =>
        resolve(isConfirmed(value)),
      );
    });
  }

  function settleConfirm(value: string | null): void {
    const request = confirmRequest;
    confirmRequest = null;
    request?.resolve(value);
  }

  /**
   * The rows actually rendered: the loaded page narrowed by the active tag
   * cross-filter. `filteredNotes` returns the same array reference when no
   * filter is set, so pagination and selection stay cheap in the common case.
   */
  const listNotes = $derived(store.filteredNotes);

  const win = $derived(
    computeVirtualWindow({
      scrollTop,
      viewportHeight,
      rowHeight: ROW_HEIGHT,
      itemCount: listNotes.length,
      overscan: OVERSCAN,
    }),
  );
  const visible = $derived(listNotes.slice(win.start, win.end));

  /** The ids of the current filtered page — the set batch actions may touch. */
  const listIds = $derived(listNotes.map((note) => note.id));
  /** Selected ids that are still in the current page, in list order. */
  const selectedVisible = $derived(selectedInOrder(listIds, selection));

  // Keep the selection anchored to what is actually visible: when the tag filter
  // changes the list, or a refresh/pagination swaps the loaded page, ids that
  // dropped out must not linger in `selection` (they would overstate the batch
  // count and get swept into batch delete/move). `pruneSelection` returns the
  // same object when nothing changes, so this effect settles immediately.
  $effect(() => {
    selection = pruneSelection(selection, listIds);
  });

  const menuNodes = $derived(
    menu
      ? store.notes.filter((note) => menu!.ids.includes(note.id)).map(menuNodeFromNote)
      : [],
  );
  const menuItems = $derived(buildMenuItems(menuNodes));

  /**
   * The id for `aria-activedescendant`, only while that row is rendered.
   */
  const activeDescendant = $derived.by(() => {
    const id = store.selectedNoteId;
    if (id === null) return undefined;
    const index = listNotes.findIndex((note) => note.id === id);
    if (index < 0 || index < win.start || index >= win.end) return undefined;
    return `note-option-${id}`;
  });

  let scrolledSelection: number | null = null;

  $effect(() => {
    const id = store.selectedNoteId;
    const index = id === null ? -1 : listNotes.findIndex((note) => note.id === id);
    if (id === null) {
      scrolledSelection = null;
      return;
    }
    if (id === scrolledSelection) return;
    if (index < 0) return;
    scrolledSelection = id;
    scrollRowIntoView(index);
  });

  function rowSelected(id: number): boolean {
    return selection.selected.has(id) || (selection.selected.size === 0 && store.selectedNoteId === id);
  }

  function noteTitle(id: number): string {
    return store.notes.find((note) => note.id === id)?.title || '未命名';
  }

  function measure(): void {
    if (viewportEl) {
      viewportHeight = viewportEl.clientHeight;
    }
  }

  function handleScroll(event: Event): void {
    const el = event.currentTarget as HTMLDivElement;
    scrollTop = el.scrollTop;
    viewportHeight = el.clientHeight;
    if (!store.hasMore || store.loadingNotes) {
      return;
    }
    if (el.scrollTop + el.clientHeight >= listNotes.length * ROW_HEIGHT - ROW_HEIGHT * 6) {
      void store.loadMore();
    }
  }

  function select(note: NoteSummaryDto, event?: MouseEvent): void {
    if (event) {
      const mods = { ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey };
      const plain = !mods.ctrl && !mods.meta && !mods.shift;
      selection = applyNoteClick(selection, listNotes, note.id, mods);
      store.selectNote(note.id);
      if (plain) onselect?.(note.id);
      return;
    }
    selection = selectOnly(note.id);
    store.selectNote(note.id);
    onselect?.(note.id);
  }

  /** Keep the selected row inside the scroller as the keyboard cursor moves. */
  function scrollRowIntoView(index: number): void {
    const el = viewportEl;
    if (!el) return;
    const top = index * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    if (top < el.scrollTop) {
      el.scrollTop = top;
    } else if (bottom > el.scrollTop + el.clientHeight) {
      el.scrollTop = bottom - el.clientHeight;
    }
  }

  /**
   * Listbox keyboard cursor plus the selection shortcuts: Ctrl+A selects the
   * loaded page, Esc clears. Arrow keys still move a single cursor.
   */
  function handleListKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      selection = selectAllNotes(listNotes);
      return;
    }
    if (event.key === 'Escape') {
      selection = clearSelection();
      return;
    }
    const key = navigationKey(event.key);
    if (key === null) return;
    const current =
      store.selectedNoteId === null
        ? -1
        : listNotes.findIndex((note) => note.id === store.selectedNoteId);
    const next = nextSelectedIndex(current, listNotes.length, key);
    if (next === null) return;
    const note = listNotes[next];
    if (!note) return;
    event.preventDefault();
    select(note);
    scrollRowIntoView(next);
  }

  function changeSort(event: Event): void {
    const sort = (event.currentTarget as HTMLSelectElement).value as SortKey;
    void store.setSort(sort, store.desc);
  }

  function toggleDirection(): void {
    void store.setSort(store.sort, !store.desc);
  }

  async function createNote(): Promise<void> {
    const title = await askPrompt({
      title: '新建笔记',
      label: '笔记标题',
      confirmLabel: '创建',
      placeholder: '未命名',
    });
    if (title === null || title.trim() === '') {
      return;
    }
    const note = await store.createNote(null, title.trim());
    onmutate?.();
    if (note) {
      onselect?.(note.node.id);
    }
  }

  async function renameNote(note: NoteSummaryDto): Promise<void> {
    const title = await askPrompt({
      title: '重命名笔记',
      label: '新标题',
      initialValue: note.title,
      confirmLabel: '重命名',
    });
    if (title === null || title.trim() === '') {
      return;
    }
    await store.renameNode(note.id, title.trim());
    onmutate?.();
  }

  async function deleteIds(ids: number[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    const message =
      ids.length === 1
        ? `删除「${noteTitle(ids[0])}」？它会移入回收站。`
        : `删除选中的 ${ids.length} 条笔记？它们会移入回收站。`;
    const ok = await askConfirm(message, '删除');
    if (!ok) {
      return;
    }
    for (const id of ids) {
      await store.deleteNode(id);
    }
    selection = clearSelection();
    onmutate?.();
  }

  async function moveIds(ids: number[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    const raw = await askPrompt({
      title: ids.length === 1 ? `移动「${noteTitle(ids[0])}」` : `移动选中的 ${ids.length} 条笔记`,
      label: '目标文件夹',
      confirmLabel: '移动',
      options: buildBatchMoveOptions(store.tree, ids),
    });
    if (raw === null) {
      return;
    }
    const target = parseMoveTarget(raw);
    if (target === undefined) {
      return;
    }
    for (const id of ids) {
      await store.moveNode(id, target);
    }
    await store.reloadNotes();
    selection = clearSelection();
    onmutate?.();
  }

  async function tagIds(ids: number[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    const raw = await askPrompt({
      title: `给 ${ids.length} 条笔记加标签`,
      label: '标签',
      confirmLabel: '添加',
      placeholder: '例如 项目/计划',
    });
    if (raw === null || raw.trim() === '') {
      return;
    }
    const dbPath = store.dbPath;
    if (!dbPath) {
      return;
    }
    const tag = raw.trim();
    for (const id of ids) {
      await tagsApi.assignTag(dbPath, id, tag);
    }
    await store.reloadNotes();
    store.revision += 1;
    selection = clearSelection();
    onmutate?.();
  }

  async function copyLink(note: NoteSummaryDto): Promise<void> {
    const link = buildCopyLink(menuNodeFromNote(note));
    if (!link) {
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      // Clipboard access can be denied; the action simply does nothing.
    }
  }

  function openMenu(note: NoteSummaryDto, event: MouseEvent): void {
    event.preventDefault();
    if (!selection.selected.has(note.id)) {
      selection = selectOnly(note.id);
      store.selectNote(note.id);
    }
    const ids = selectedVisible;
    menu = {
      x: event.clientX,
      y: event.clientY,
      ids: ids.length > 0 ? ids : [note.id],
    };
  }

  async function handleMenuAction(action: ContextActionId): Promise<void> {
    const ids = menu?.ids ?? [];
    menu = null;
    if (ids.length === 0) {
      return;
    }
    const note = store.notes.find((row) => row.id === ids[0]);
    if (!note) {
      return;
    }
    switch (action) {
      case 'open':
        select(note);
        break;
      case 'rename':
        await renameNote(note);
        break;
      case 'move':
        await moveIds(ids);
        break;
      case 'delete':
        await deleteIds(ids);
        break;
      case 'copy-link':
        await copyLink(note);
        break;
    }
  }

  // ---- Drag reorder --------------------------------------------------------

  function onDragStart(note: NoteSummaryDto, event: DragEvent): void {
    dragId = note.id;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(note.id));
    }
  }

  function onDragEnd(): void {
    dragId = null;
    dropHint = null;
  }

  function onDragOver(note: NoteSummaryDto, event: DragEvent): void {
    if (dragId === null || dragId === note.id) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    const el = event.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    const y = event.clientY - rect.top;
    dropHint = { targetId: note.id, zone: y < rect.height / 2 ? 'before' : 'after' };
  }

  function onDrop(note: NoteSummaryDto, event: DragEvent): void {
    event.preventDefault();
    const dragged = dragId;
    const hint = dropHint;
    dragId = null;
    dropHint = null;
    if (dragged === null || dragged === note.id) {
      return;
    }
    const zone = hint && hint.targetId === note.id ? hint.zone : 'after';
    void reorderOrMove(dragged, note.id, zone);
  }

  /** Drop a note into a sibling gap (reorder) or a different parent (move). */
  async function reorderOrMove(
    draggedId: number,
    targetId: number,
    zone: 'before' | 'after',
  ): Promise<void> {
    const dragged = store.notes.find((note) => note.id === draggedId);
    const target = store.notes.find((note) => note.id === targetId);
    if (!dragged || !target) {
      return;
    }
    const dbPath = store.dbPath;
    if (!dbPath) {
      return;
    }
    if ((dragged.parent_id ?? null) !== (target.parent_id ?? null)) {
      const moved = await store.moveNode(draggedId, target.parent_id ?? null);
      if (moved) {
        await store.reloadNotes();
      }
      return;
    }
    const siblings = store.notes
      .filter((note) => (note.parent_id ?? null) === (dragged.parent_id ?? null))
      .map((note) => ({ id: note.id, sort: note.sort }));
    const plan = planReorder(siblings, draggedId, targetId, zone);
    if (!plan.ok) {
      return;
    }
    for (const update of plan.sorts) {
      await explorerApi.reorderNode(dbPath, update.id, update.sort);
    }
    await store.refreshTree();
    store.revision += 1;
    onmutate?.();
  }

  function formatDate(iso: string): string {
    return iso.slice(0, 10);
  }

  onMount(() => {
    measure();
    const el = viewportEl;
    let observer: ResizeObserver | undefined;
    if (el && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => measure());
      observer.observe(el);
    }
    if (store.dbPath && store.notes.length === 0 && !store.loadingNotes) {
      void store.reloadNotes();
    }
    return () => observer?.disconnect();
  });
</script>

<div class="note-list">
  <div class="controls">
    <select value={store.sort} onchange={changeSort} aria-label="排序字段">
      {#each sortOptions as option (option.value)}
        <option value={option.value}>{option.label}</option>
      {/each}
    </select>
    <button type="button" onclick={toggleDirection} aria-label="切换排序方向">
      {store.desc ? '降序' : '升序'}
    </button>
    <button type="button" onclick={() => void createNote()}>新建</button>
    {#if store.filterActive}
      <span class="count" aria-live="polite">
        已加载 {store.notes.length} 条中 {listNotes.length} 条匹配
      </span>
    {:else}
      <span class="count" aria-live="polite">
        共 {store.notes.length}{store.hasMore ? '+' : ''} 条
      </span>
    {/if}
  </div>

  {#if selectionCount(selection) >= 2}
    <div class="batch-bar" role="toolbar" aria-label="批量操作">
      <span class="batch-count">已选 {selectionCount(selection)} 条</span>
      <button type="button" onclick={() => void moveIds(selectedVisible)}>移动</button>
      <button type="button" onclick={() => void tagIds(selectedVisible)}>加标签</button>
      <button type="button" class="danger" onclick={() => void deleteIds(selectedVisible)}>
        删除
      </button>
    </div>
  {/if}

  {#if store.error}
    <p class="error" role="alert">{store.error}</p>
  {/if}

  <div class="viewport" bind:this={viewportEl} onscroll={handleScroll}>
    {#if listNotes.length === 0 && !store.loadingNotes}
      {#if store.filterActive && store.hasMore}
        <p class="empty">{`当前已加载 ${store.notes.length} 条无匹配，可加载更多`}</p>
      {:else}
        <p class="empty">{store.filterActive ? '没有匹配此标签的笔记' : '暂无笔记'}</p>
      {/if}
    {:else}
      <div
        class="canvas"
        style="height: {win.totalHeight}px"
        role="listbox"
        aria-label="笔记列表"
        aria-multiselectable="true"
        aria-activedescendant={activeDescendant}
        tabindex="0"
        onkeydown={handleListKeydown}
      >
        {#each visible as note, index (note.id)}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="row"
            class:drop-before={dropHint?.targetId === note.id && dropHint?.zone === 'before'}
            class:drop-after={dropHint?.targetId === note.id && dropHint?.zone === 'after'}
            style="transform: translateY({(win.start + index) * ROW_HEIGHT}px); height: {ROW_HEIGHT}px"
            draggable="true"
            ondragstart={(event) => onDragStart(note, event)}
            ondragend={onDragEnd}
            ondragover={(event) => onDragOver(note, event)}
            ondrop={(event) => onDrop(note, event)}
          >
            <button
              type="button"
              id={`note-option-${note.id}`}
              role="option"
              aria-selected={rowSelected(note.id)}
              class="item"
              class:selected={rowSelected(note.id)}
              onclick={(event) => select(note, event)}
              oncontextmenu={(event) => openMenu(note, event)}
            >
              <span class="title">{note.title || '未命名'}</span>
              <span class="meta">{formatDate(note.updated_at)}</span>
            </button>
            <span class="actions">
              <button type="button" onclick={(event) => { event.stopPropagation(); void renameNote(note); }}>改名</button>
              <button type="button" onclick={(event) => { event.stopPropagation(); void deleteIds([note.id]); }}>删除</button>
            </span>
          </div>
        {/each}
      </div>
    {/if}

    {#if store.loadingNotes}
      <p class="loading">加载中…</p>
    {/if}
  </div>

  {#if store.hasMore}
    <button
      type="button"
      class="load-more"
      onclick={() => void store.loadMore()}
      disabled={store.loadingNotes}
    >
      加载更多
    </button>
  {/if}
</div>

{#if promptRequest}
  <Dialog
    config={promptRequest.config}
    onconfirm={(value) => settlePrompt(value)}
    oncancel={() => settlePrompt(null)}
  />
{/if}

{#if confirmRequest}
  <Dialog
    config={confirmRequest.config}
    onconfirm={(value) => settleConfirm(value)}
    oncancel={() => settleConfirm(null)}
  />
{/if}

{#if menu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    items={menuItems}
    onaction={(id) => void handleMenuAction(id)}
    onclose={() => (menu = null)}
  />
{/if}

<style>
  .note-list {
    display: flex;
    height: 100%;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }

  .controls {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-2) var(--space-1);
  }

  .controls select,
  .controls button,
  .batch-bar button {
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .controls select {
    flex: 1 1 auto;
  }

  .batch-bar {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-1);
    padding: 0 var(--space-2) var(--space-1);
  }

  .batch-bar button {
    flex: 1 1 auto;
  }

  .batch-bar button.danger {
    color: var(--color-danger, #c0392b);
  }

  .batch-count {
    flex: none;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }

  .count {
    flex: none;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }

  .error {
    flex: none;
    margin: 0;
    padding: 0 var(--space-2);
    color: var(--color-danger, #c0392b);
    font-size: var(--text-xs);
  }

  .viewport {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 0 var(--space-2);
  }

  .canvas {
    position: relative;
    width: 100%;
    outline: none;
  }

  .canvas:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring);
    outline-offset: -2px;
  }

  .row {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    display: flex;
    align-items: center;
    gap: var(--space-1);
    box-sizing: border-box;
    padding: 0 var(--space-2);
  }

  .row.drop-before {
    box-shadow: inset 0 2px 0 0 var(--color-accent);
  }

  .row.drop-after {
    box-shadow: inset 0 -2px 0 0 var(--color-accent);
  }

  .item {
    display: flex;
    flex: 1 1 auto;
    min-width: 0;
    height: calc(100% - var(--space-1));
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: 0 var(--space-2);
    border: var(--border-width) solid transparent;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text);
    font-size: var(--text-sm);
    text-align: left;
    cursor: pointer;
  }

  .item:hover {
    background: var(--color-surface-muted);
  }

  .item.selected {
    background: var(--color-accent-soft);
  }

  .title {
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .meta {
    flex: none;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }

  .actions {
    position: absolute;
    inset-inline-end: var(--space-2);
    visibility: hidden;
    display: flex;
    background: var(--color-surface);
    border-radius: var(--radius-control);
    box-shadow: var(--shadow-sm);
    flex: none;
    gap: var(--space-1);
  }

  .row:hover .actions, .row:focus-within .actions {
    visibility: visible;
  }

  .actions button {
    min-height: var(--control-height-sm);
    border-radius: var(--radius-control);
    padding: 0 var(--space-1);
    border: 0;
    background: transparent;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .empty,
  .loading {
    margin: 0;
    padding: var(--space-3) var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }

  .load-more {
    flex: none;
    margin: 0 var(--space-2) var(--space-2);
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .load-more:hover:not(:disabled) {
    background: var(--color-surface-muted);
  }

  .load-more:disabled {
    color: var(--color-text-muted);
    cursor: not-allowed;
  }
</style>
