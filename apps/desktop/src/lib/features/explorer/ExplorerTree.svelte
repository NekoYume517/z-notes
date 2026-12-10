<script lang="ts">
  // Folder / page tree bound to the shared `NotesStore`.
  //
  // The shell owns the store (the note list and editor read the same one), so
  // this component is a pure view over it. Rows are selectable; each row offers
  // rename / move / delete, and the toolbar creates folders and notes under the
  // current selection (root when nothing is selected).
  import Dialog from '../../components/Dialog.svelte';
  import {
    buildMoveOptions,
    createPromptRequest,
    parseMoveTarget,
    ROOT_OPTION_LABEL,
    type PromptDialogConfig,
    type PromptDialogRequest,
  } from '../../components/promptDialog';
  import type { TreeEntryDto } from '../../ipc/bindings';
  import type { NotesStore } from '../../stores/notes.svelte';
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

  const visible = $derived(visibleEntries(store.tree, collapsed));
  const parentIds = $derived(
    new Set(
      store.tree
        .map((entry) => entry.node.parent_id)
        .filter((id): id is number => id !== null),
    ),
  );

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

  function select(entry: TreeEntryDto): void {
    store.selectNode(entry.node.id);
    if (entry.node.node_type === 'note' && onselectnote) {
      onselectnote(entry.node.id);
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

  async function moveEntry(entry: TreeEntryDto): Promise<void> {
    const kind = entry.node.node_type === 'folder' ? '文件夹' : '笔记';
    const current = entry.node.parent_id === null ? '' : String(entry.node.parent_id);
    const raw = await askPrompt({
      title: `移动${kind}`,
      label: '目标文件夹',
      confirmLabel: '移动',
      initialValue: current,
      options: buildMoveOptions(store.tree, entry.node.id),
      hint: `选择「${entry.node.title || '未命名'}」要移动到的文件夹；「${ROOT_OPTION_LABEL}」表示放到最外层。`,
    });
    if (raw === null) {
      return;
    }
    const target = parseMoveTarget(raw);
    if (target === undefined) {
      return;
    }
    await store.moveNode(entry.node.id, target);
    onmutate?.();
  }

  async function removeEntry(entry: TreeEntryDto): Promise<void> {
    if (!window.confirm(`删除「${entry.node.title || '未命名'}」及其所有子节点？`)) {
      return;
    }
    await store.deleteNode(entry.node.id);
    onmutate?.();
  }
</script>

<div class="explorer">
  <div class="toolbar">
    <button type="button" onclick={() => void newFolder()}>新建文件夹</button>
    <button type="button" onclick={() => void newNote()}>新建笔记</button>
  </div>

  {#if store.error}
    <p class="error" role="alert">{store.error}</p>
  {/if}

  <ul class="tree" role="tree" aria-label="文件夹树">
    {#each visible as entry (entry.node.id)}
      <li
        class="row"
        style:padding-left="{entry.depth * 16}px"
        role="treeitem"
        aria-selected={store.selectedNodeId === entry.node.id}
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
          class:selected={store.selectedNodeId === entry.node.id}
          onclick={() => select(entry)}
        >
          <span class="icon" aria-hidden="true">
            {entry.node.node_type === 'folder' ? '📁' : '📝'}
          </span>
          <span class="title">{entry.node.title || '未命名'}</span>
        </button>

        <span class="actions">
          <button type="button" onclick={() => void renameEntry(entry)}>改名</button>
          <button type="button" onclick={() => void moveEntry(entry)}>移动</button>
          <button type="button" onclick={() => void removeEntry(entry)}>删除</button>
        </span>
      </li>
    {/each}
  </ul>
</div>

{#if promptRequest}
  <Dialog
    config={promptRequest.config}
    onconfirm={(value) => settlePrompt(value)}
    oncancel={() => settlePrompt(null)}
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

  .toolbar button {
    flex: 1 1 auto;
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-size: var(--text-xs);
    cursor: pointer;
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
    padding: var(--space-1) var(--space-1) var(--space-4);
    overflow-y: auto;
    list-style: none;
  }

  .row {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    min-height: var(--control-height-md);
  }

  .row:hover .actions {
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

  .actions {
    visibility: hidden;
    display: flex;
    flex: none;
    gap: var(--space-1);
  }

  .actions button {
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
</style>
