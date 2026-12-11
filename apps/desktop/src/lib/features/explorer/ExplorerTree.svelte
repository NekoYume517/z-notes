<script lang="ts">
  // Folder / page tree bound to the shared `NotesStore` (multi-select, context
  // menu and drag-and-drop added in N22).
  //
  // The shell owns the store (the note list and editor read the same one), so
  // this component is a pure view over it. Rows are selectable; the selection can
  // hold many rows (Ctrl/Cmd+click toggles, Shift+click ranges, Ctrl+A selects
  // all, Esc clears). A right-click opens a token-styled context menu, and rows
  // can be dragged onto a folder (move) or into a neighbouring gap (reorder).
  // Every non-DOM decision lives in the sibling modules (`selection.ts`,
  // `dnd.ts`, `contextMenu.ts`, `batch.ts`), which are unit-tested.
  import Dialog from '../../components/Dialog.svelte';
  import ContextMenu from '../../components/ContextMenu.svelte';
  import {
    createPromptRequest,
    parseMoveTarget,
    type PromptDialogConfig,
    type PromptDialogRequest,
  } from '../../components/promptDialog';
  import type { TreeEntryDto } from '../../ipc/bindings';
  import type { NotesStore } from '../../stores/notes.svelte';
  import { tagsApi } from '../tags/tagsApi';
  import {
    buildBatchMoveOptions,
    dropNestedIds,
    noteIdsFrom,
    selectedEntries,
  } from './batch';
  import {
    buildConfirmConfig,
    isConfirmed,
  } from './confirm';
  import {
    buildMenuItems,
    buildCopyLink,
    menuNodeFromEntry,
    type ContextActionId,
  } from './contextMenu';
  import { planDrop, type DropZone } from './dnd';
  import {
    applyClick,
    clearSelection,
    createSelection,
    pruneSelection,
    selectAll,
    selectOnly,
    selectedInOrder,
    selectionCount,
    type SelectionState,
  } from './selection';
  import { explorerApi } from './treeApi';
  import { visibleEntries } from './treeLogic';

  interface Props {
    store: NotesStore;
    onselectnote?: (noteId: number) => void;
    /** Called after a mutation, so hosts can drop derived caches. */
    onmutate?: () => void;
  }

  let { store, onselectnote, onmutate }: Props = $props();

  let collapsed = $state<Set<number>>(new Set());

  /** The prompt currently on screen, or `null`. The caller awaits its value. */
  let promptRequest = $state<PromptDialogRequest | null>(null);
  /** The confirmation dialog currently on screen, or `null`. */
  let confirmRequest = $state<PromptDialogRequest | null>(null);

  /** Multi-row selection; a plain click narrows it to one row. */
  let selection = $state<SelectionState>(createSelection());

  /** Rows being dragged (the whole selection, or the single grabbed row). */
  let dragIds = $state<number[]>([]);
  /** The hover drop hint: a row + zone, or the root strip (`targetId: null`). */
  let dragOver = $state<{ targetId: number | null; zone: DropZone | 'root' } | null>(null);

  /** Open context menu: screen position plus the ids it acts on. */
  let menu = $state<{ x: number; y: number; ids: number[] } | null>(null);

  /**
   * Open the in-app prompt dialog and resolve with the submitted value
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

  /** Open a yes/no confirmation through the same `Dialog` and resolve its answer. */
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

  const visible = $derived(visibleEntries(store.tree, collapsed));
  const visibleIds = $derived(visible.map((entry) => entry.node.id));
  /** Selected ids that are still visible, in tree order — the batch action set. */
  const selectedVisible = $derived(selectedInOrder(visibleIds, selection));

  // When the tree data changes (create/delete/rename/reload) or a folder is
  // collapsed, ids can drop out of the visible set. Prune them so the batch
  // count and batch delete/move never touch a row the user cannot see.
  // `pruneSelection` returns the same object when nothing changes.
  $effect(() => {
    selection = pruneSelection(selection, visibleIds);
  });

  const parentIds = $derived(
    new Set(
      store.tree
        .map((entry) => entry.node.parent_id)
        .filter((id): id is number => id !== null),
    ),
  );

  const menuNodes = $derived(
    menu
      ? store.tree
          .filter((entry) => menu!.ids.includes(entry.node.id))
          .map(menuNodeFromEntry)
      : [],
  );
  const menuItems = $derived(buildMenuItems(menuNodes));

  function hasChildren(id: number): boolean {
    return parentIds.has(id);
  }

  function rowSelected(id: number): boolean {
    return selection.selected.has(id) || (selection.selected.size === 0 && store.selectedNodeId === id);
  }

  function titleOf(id: number): string {
    return store.tree.find((entry) => entry.node.id === id)?.node.title ?? '未命名';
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

  function selectEntry(entry: TreeEntryDto, event: MouseEvent): void {
    const mods = { ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey };
    const plain = !mods.ctrl && !mods.meta && !mods.shift;
    selection = applyClick(selection, visibleIds, entry.node.id, mods);
    store.selectNode(entry.node.id);
    if (plain && entry.node.node_type === 'note' && onselectnote) {
      onselectnote(entry.node.id);
    }
  }

  function openEntry(entry: TreeEntryDto): void {
    selection = selectOnly(entry.node.id);
    store.selectNode(entry.node.id);
    if (entry.node.node_type === 'folder') {
      if (collapsed.has(entry.node.id)) {
        toggle(entry.node.id);
      }
    } else {
      onselectnote?.(entry.node.id);
    }
  }

  function handleTreeKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      selection = selectAll(visibleIds);
      return;
    }
    if (event.key === 'Escape') {
      selection = clearSelection();
      store.selectNode(null);
    }
  }

  async function newFolder(): Promise<void> {
    const title = await askPrompt({
      title: '新建文件夹',
      label: '文件夹名称',
      confirmLabel: '创建',
      placeholder: '未命名',
    });
    if (title === null || title.trim() === '') {
      return;
    }
    await store.createNode(store.selectedNodeId, 'folder', title.trim());
    onmutate?.();
  }

  async function newNote(): Promise<void> {
    const title = await askPrompt({
      title: '新建笔记',
      label: '笔记标题',
      confirmLabel: '创建',
      placeholder: '未命名',
    });
    if (title === null || title.trim() === '') {
      return;
    }
    const note = await store.createNote(store.selectedNodeId, title.trim());
    onmutate?.();
    if (note && onselectnote) {
      onselectnote(note.node.id);
    }
  }

  async function renameEntry(entry: TreeEntryDto): Promise<void> {
    const kind = entry.node.node_type === 'folder' ? '文件夹' : '笔记';
    const title = await askPrompt({
      title: `重命名${kind}`,
      label: '新名称',
      initialValue: entry.node.title,
      confirmLabel: '重命名',
    });
    if (title === null || title.trim() === '') {
      return;
    }
    await store.renameNode(entry.node.id, title.trim());
    onmutate?.();
  }

  /** Move a batch of rows under `parentId` (`null` = root). */
  async function performMove(ids: number[], parentId: number | null): Promise<void> {
    for (const id of ids) {
      const moved = await store.moveNode(id, parentId);
      if (!moved) {
        break;
      }
    }
    onmutate?.();
  }

  /** Move the given rows, asking for a destination folder when more than one. */
  async function moveIds(ids: number[]): Promise<void> {
    const moving = dropNestedIds(store.tree, ids);
    if (moving.length === 0) {
      return;
    }
    const raw = await askPrompt({
      title: moving.length === 1 ? `移动「${titleOf(moving[0])}」` : `移动选中的 ${moving.length} 项`,
      label: '目标文件夹',
      confirmLabel: '移动',
      options: buildBatchMoveOptions(store.tree, moving),
    });
    if (raw === null) {
      return;
    }
    const target = parseMoveTarget(raw);
    if (target === undefined) {
      return;
    }
    await performMove(moving, target);
    selection = clearSelection();
  }

  /** Soft-delete the given rows (into the vault trash), after confirming. */
  async function deleteIds(ids: number[]): Promise<void> {
    const roots = dropNestedIds(store.tree, ids);
    if (roots.length === 0) {
      return;
    }
    const message =
      roots.length === 1
        ? `删除「${titleOf(roots[0])}」及其所有子节点？它们会移入回收站。`
        : `删除选中的 ${roots.length} 项？它们会移入回收站。`;
    const ok = await askConfirm(message, '删除');
    if (!ok) {
      return;
    }
    for (const id of roots) {
      await store.deleteNode(id);
    }
    selection = clearSelection();
    onmutate?.();
  }

  /** Batch-add a tag to every selected note (folders are skipped). */
  async function tagIds(ids: number[]): Promise<void> {
    const noteIds = noteIdsFrom(selectedEntries(store.tree, new Set(ids)));
    if (noteIds.length === 0) {
      return;
    }
    const raw = await askPrompt({
      title: `给 ${noteIds.length} 条笔记加标签`,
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
    for (const id of noteIds) {
      await tagsApi.assignTag(dbPath, id, tag);
    }
    await store.reloadNotes();
    store.revision += 1;
    selection = clearSelection();
    onmutate?.();
  }

  async function copyLink(entry: TreeEntryDto): Promise<void> {
    const link = buildCopyLink(menuNodeFromEntry(entry));
    if (!link) {
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      // Clipboard access can be denied; the menu action simply does nothing.
    }
  }

  function openMenu(entry: TreeEntryDto, event: MouseEvent): void {
    event.preventDefault();
    if (!selection.selected.has(entry.node.id)) {
      selection = selectOnly(entry.node.id);
      store.selectNode(entry.node.id);
    }
    const ids = selectedVisible;
    menu = {
      x: event.clientX,
      y: event.clientY,
      ids: ids.length > 0 ? ids : [entry.node.id],
    };
  }

  async function handleMenuAction(action: ContextActionId): Promise<void> {
    const ids = menu?.ids ?? [];
    menu = null;
    if (ids.length === 0) {
      return;
    }
    const entry = store.tree.find((row) => row.node.id === ids[0]);
    if (!entry) {
      return;
    }
    switch (action) {
      case 'open':
        openEntry(entry);
        break;
      case 'rename':
        await renameEntry(entry);
        break;
      case 'move':
        await moveIds(ids);
        break;
      case 'delete':
        await deleteIds(ids);
        break;
      case 'copy-link':
        await copyLink(entry);
        break;
      case 'tag':
        await tagIds(ids);
        break;
    }
  }

  // ---- Drag and drop -------------------------------------------------------

  function onDragStart(entry: TreeEntryDto, event: DragEvent): void {
    dragIds = selection.selected.has(entry.node.id)
      ? selectedInOrder(visibleIds, selection)
      : [entry.node.id];
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', dragIds.join(','));
    }
  }

  function onDragEnd(): void {
    dragIds = [];
    dragOver = null;
  }

  function zoneFor(entry: TreeEntryDto, event: DragEvent): DropZone {
    const el = event.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    const y = event.clientY - rect.top;
    if (entry.node.node_type === 'folder' && y > rect.height * 0.25 && y < rect.height * 0.75) {
      return 'into';
    }
    return y < rect.height / 2 ? 'before' : 'after';
  }

  function onDragOver(entry: TreeEntryDto, event: DragEvent): void {
    if (dragIds.length === 0) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    dragOver = { targetId: entry.node.id, zone: zoneFor(entry, event) };
  }

  function onRowDrop(entry: TreeEntryDto, event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    const hint = dragOver;
    const ids = [...dragIds];
    dragIds = [];
    dragOver = null;
    if (ids.length === 0) {
      return;
    }
    const zone = hint && hint.targetId === entry.node.id ? hint.zone : zoneFor(entry, event);
    if (zone === 'root') {
      void performMove(ids, null);
      return;
    }
    void applyDrop(ids, entry.node.id, zone);
  }

  function onRootDragOver(event: DragEvent): void {
    if (dragIds.length === 0) {
      return;
    }
    event.preventDefault();
    dragOver = { targetId: null, zone: 'root' };
  }

  function onRootDrop(event: DragEvent): void {
    event.preventDefault();
    const ids = [...dragIds];
    dragIds = [];
    dragOver = null;
    if (ids.length > 0) {
      void performMove(ids, null);
    }
  }

  /** Apply a tree drop: batch into-moves go through `move_node`, single gaps reorder. */
  async function applyDrop(ids: number[], targetId: number, zone: DropZone): Promise<void> {
    if (zone === 'into') {
      await performMove(ids, targetId);
      selection = clearSelection();
      return;
    }
    if (ids.length !== 1) {
      // Multi-row gap drops are treated as "move into the target's parent".
      const target = store.tree.find((row) => row.node.id === targetId);
      await performMove(ids, target?.node.parent_id ?? null);
      selection = clearSelection();
      return;
    }
    const plan = planDrop(store.tree, ids[0], { targetId, zone });
    if (!plan.ok) {
      return;
    }
    const dbPath = store.dbPath;
    if (!dbPath) {
      return;
    }
    if (plan.movesParent) {
      const moved = await store.moveNode(ids[0], plan.parentId);
      if (!moved) {
        return;
      }
    }
    for (const update of plan.sorts) {
      await explorerApi.reorderNode(dbPath, update.id, update.sort);
    }
    await store.refreshTree();
    store.revision += 1;
    selection = clearSelection();
    onmutate?.();
  }
</script>

<div class="explorer">
  <div class="toolbar">
    <button type="button" onclick={() => void newFolder()}>新建文件夹</button>
    <button type="button" onclick={() => void newNote()}>新建笔记</button>
  </div>

  {#if selectionCount(selection) >= 2}
    <div class="batch-bar" role="toolbar" aria-label="批量操作">
      <span class="batch-count">已选 {selectionCount(selection)} 项</span>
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

  <ul
    class="tree"
    role="tree"
    aria-label="文件夹树"
    aria-multiselectable="true"
    tabindex="0"
    onkeydown={handleTreeKeydown}
  >
    {#each visible as entry (entry.node.id)}
      <li
        class="row"
        class:drop-before={dragOver?.targetId === entry.node.id && dragOver?.zone === 'before'}
        class:drop-after={dragOver?.targetId === entry.node.id && dragOver?.zone === 'after'}
        class:drop-into={dragOver?.targetId === entry.node.id && dragOver?.zone === 'into'}
        style:padding-left="calc({entry.depth} * var(--space-3))"
        role="treeitem"
        aria-selected={rowSelected(entry.node.id)}
        draggable="true"
        ondragstart={(event) => onDragStart(entry, event)}
        ondragend={onDragEnd}
        ondragover={(event) => onDragOver(entry, event)}
        ondrop={(event) => onRowDrop(entry, event)}
      >
        {#if hasChildren(entry.node.id)}
          <button
            type="button"
            class="toggle"
            aria-label={collapsed.has(entry.node.id) ? '展开' : '折叠'}
            onclick={() => toggle(entry.node.id)}
          >
            {collapsed.has(entry.node.id) ? '▸' : '▾'}
          </button>
        {:else}
          <span class="toggle-spacer"></span>
        {/if}

        <button
          type="button"
          class="label"
          class:selected={rowSelected(entry.node.id)}
          onclick={(event) => selectEntry(entry, event)}
          oncontextmenu={(event) => openMenu(entry, event)}
        >
          <span class="icon" aria-hidden="true">
            {entry.node.node_type === 'folder' ? '📁' : '📝'}
          </span>
          <span class="title">{entry.node.title || '未命名'}</span>
        </button>

        <span class="actions">
          <button type="button" onclick={(event) => { event.stopPropagation(); void renameEntry(entry); }}>改名</button>
          <button type="button" onclick={(event) => { event.stopPropagation(); void moveIds([entry.node.id]); }}>移动</button>
          <button type="button" onclick={(event) => { event.stopPropagation(); void deleteIds([entry.node.id]); }}>删除</button>
        </span>
      </li>
    {/each}
  </ul>

  <div
    class="root-drop"
    class:active={dragOver?.zone === 'root'}
    role="presentation"
    ondragover={onRootDragOver}
    ondrop={onRootDrop}
  >
    拖到这里移到顶层
  </div>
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
  .explorer {
    display: flex;
    height: 100%;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }

  .toolbar {
    display: flex;
    flex: none;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-2) var(--space-1);
  }

  .toolbar button,
  .batch-bar button {
    flex: 1 1 auto;
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .batch-bar {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-1);
    padding: 0 var(--space-2) var(--space-1);
  }

  .batch-count {
    flex: none;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }

  .batch-bar button.danger {
    color: var(--color-danger, #c0392b);
  }

  .error {
    flex: none;
    margin: 0;
    padding: 0 var(--space-2);
    color: var(--color-danger, #c0392b);
    font-size: var(--text-xs);
  }

  .tree {
    flex: 1 1 auto;
    margin: 0;
    padding: var(--space-1) var(--space-1) var(--space-2);
    overflow-y: auto;
    list-style: none;
    outline: none;
  }

  .tree:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring);
    outline-offset: -2px;
  }

  .row {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    min-height: var(--control-height-md);
    border-radius: var(--radius-control);
  }

  .row.drop-before {
    box-shadow: inset 0 2px 0 0 var(--color-accent);
  }

  .row.drop-after {
    box-shadow: inset 0 -2px 0 0 var(--color-accent);
  }

  .row.drop-into {
    background: var(--color-accent-soft);
    outline: var(--border-width) dashed var(--color-accent);
  }

  .row:hover .actions, .row:focus-within .actions {
    visibility: visible;
  }

  .toggle,
  .toggle-spacer {
    flex: none;
    width: 18px;
    height: 18px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .label {
    display: flex;
    flex: 1 1 auto;
    min-width: 0;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid transparent;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text);
    font-size: var(--text-sm);
    text-align: left;
    cursor: pointer;
  }

  .label.selected {
    background: var(--color-accent-soft);
  }

  .title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .row { position: relative; }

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

  .actions button:hover {
    color: var(--color-text);
  }

  .root-drop {
    flex: none;
    margin: 0 var(--space-2) var(--space-2);
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) dashed var(--color-border);
    border-radius: var(--radius-control);
    color: var(--color-text-subtle);
    font-size: var(--text-xs);
    text-align: center;
    opacity: 0;
    transition: opacity var(--duration-base, 160ms) var(--ease-standard);
  }

  .root-drop.active {
    opacity: 1;
    border-color: var(--color-accent);
    color: var(--color-text);
    background: var(--color-accent-soft);
  }
</style>
