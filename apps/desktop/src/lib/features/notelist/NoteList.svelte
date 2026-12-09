<script lang="ts">
  // Cursor-paginated note list bound to `list_notes`.
  //
  // Items are selectable and expose rename / delete; the footer loads the next
  // page while the backend reports more rows. Sorting switches between
  // updated / title / created, ascending or descending.
  import { onMount } from 'svelte';

  import type { NoteSummaryDto } from '../../ipc/bindings';
  import {
    NotesStore,
    type NoteSortKey,
  } from '../../stores/notes.svelte';

  interface Props {
    dbPath: string;
    onselect?: (noteId: number) => void;
  }

  let { dbPath, onselect }: Props = $props();

  const store = new NotesStore();

  const sortOptions: { value: NoteSortKey; label: string }[] = [
    { value: 'updated', label: '最近更新' },
    { value: 'title', label: '标题' },
    { value: 'created', label: '创建时间' },
  ];

  onMount(() => {
    void store.setDbPath(dbPath);
  });

  function select(note: NoteSummaryDto): void {
    void store.openNote(note.id);
    if (onselect) {
      onselect(note.id);
    }
  }

  async function createNote(): Promise<void> {
    const title = window.prompt('新建笔记标题');
    if (title === null || title.trim() === '') {
      return;
    }
    const note = await store.createNote(null, title.trim());
    if (note && onselect) {
      onselect(note.node.id);
    }
  }

  async function renameNote(note: NoteSummaryDto): Promise<void> {
    const title = window.prompt('新标题', note.title);
    if (title === null || title.trim() === '') {
      return;
    }
    await store.updateNoteTitle(note.id, title.trim());
  }

  async function deleteNote(note: NoteSummaryDto): Promise<void> {
    if (!window.confirm(`删除「${note.title || '未命名'}」？`)) {
      return;
    }
    await store.deleteNode(note.id);
  }

  function changeSort(event: Event): void {
    const value = (event.currentTarget as HTMLSelectElement).value as NoteSortKey;
    void store.setSort(value, store.desc);
  }

  function toggleDirection(): void {
    void store.setSort(store.sort, !store.desc);
  }

  function formatDate(iso: string): string {
    return iso.slice(0, 10);
  }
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
  </div>

  {#if store.error}
    <p class="error" role="alert">{store.error}</p>
  {/if}

  <ul class="items" role="listbox" aria-label="笔记列表">
    {#each store.notes as note (note.id)}
      <li role="presentation">
        <button
          type="button"
          class="item"
          class:selected={store.selectedNoteId === note.id}
          role="option"
          aria-selected={store.selectedNoteId === note.id}
          onclick={() => select(note)}
        >
          <span class="title">{note.title || '未命名'}</span>
          <span class="meta">{formatDate(note.updated_at)}</span>
        </button>
        <span class="actions">
          <button type="button" onclick={() => void renameNote(note)}>改名</button>
          <button type="button" onclick={() => void deleteNote(note)}>删除</button>
        </span>
      </li>
    {/each}
  </ul>

  {#if store.hasMore}
    <button
      type="button"
      class="more"
      disabled={store.loadingNotes}
      onclick={() => void store.loadMore()}
    >
      {store.loadingNotes ? '加载中…' : '加载更多'}
    </button>
  {/if}
</div>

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
    gap: var(--space-2);
    padding: var(--space-2) var(--space-2) var(--space-1);
  }

  .controls select,
  .controls button {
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

  .error {
    flex: none;
    margin: 0;
    padding: 0 var(--space-2);
    color: var(--color-danger, #c0392b);
    font-size: var(--text-xs);
  }

  .items {
    flex: 1 1 auto;
    margin: 0;
    padding: var(--space-2);
    overflow-y: auto;
    list-style: none;
  }

  .items li {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }

  .item {
    display: flex;
    flex: 1 1 auto;
    min-width: 0;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: var(--space-2);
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
    visibility: hidden;
    display: flex;
    flex: none;
    gap: var(--space-1);
  }

  .items li:hover .actions {
    visibility: visible;
  }

  .actions button {
    padding: 0 var(--space-1);
    border: 0;
    background: transparent;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .more {
    flex: none;
    margin: var(--space-2);
    padding: var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-size: var(--text-sm);
    cursor: pointer;
  }
</style>
