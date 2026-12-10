<script lang="ts">
  // Virtualized, cursor-paginated note list (N9, shared-store wiring N43).
  //
  // The list is a fixed-row-height windowed scroller: only the rows that
  // intersect the viewport (plus an overscan buffer) are ever mounted, so a
  // vault with thousands of notes scrolls smoothly. Data and selection come
  // from the shell's single `NotesStore`, so the explorer, list and editor all
  // describe the same vault state. See `virtualList.ts` for the window math.
  import { onMount } from 'svelte';

  import Dialog from '../../components/Dialog.svelte';
  import {
    createPromptRequest,
    type PromptDialogConfig,
    type PromptDialogRequest,
  } from '../../components/promptDialog';
  import type { NoteSummaryDto } from '../../ipc/bindings';
  import type { NotesStore } from '../../stores/notes.svelte';
  import { navigationKey, nextSelectedIndex } from './listSelection';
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

  /**
   * The rows actually rendered: the loaded page narrowed by the active tag
   * cross-filter. `filteredNotes` returns the same array reference when no
   * filter is set, so pagination and selection stay cheap in the common case.
   *
   * Only the loaded page is filtered — "load more" keeps appending new pages to
   * `store.notes` (and this re-derives), so a tag match beyond the first page
   * is never lost.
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

  /**
   * The id for `aria-activedescendant`, only while that row is rendered.
   *
   * The list is virtualized, so the selected note can sit outside the window
   * (e.g. after loading a saved selection). Pointing the listbox at a row id
   * that is not in the DOM is an accessibility error; the effect below then
   * scrolls the row into the window, which makes the id valid again.
   */
  const activeDescendant = $derived.by(() => {
    const id = store.selectedNoteId;
    if (id === null) return undefined;
    const index = listNotes.findIndex((note) => note.id === id);
    if (index < 0 || index < win.start || index >= win.end) return undefined;
    return `note-option-${id}`;
  });

  /**
   * Selection we already brought into view. Plain (non-reactive) state: it
   * only stops the effect from fighting a user who scrolled away from the
   * selected row, and from re-scrolling when a page of rows loads.
   */
  let scrolledSelection: number | null = null;

  /** Keep the keyboard cursor (and any restored selection) inside the window. */
  $effect(() => {
    const id = store.selectedNoteId;
    const index = id === null ? -1 : listNotes.findIndex((note) => note.id === id);
    if (id === null) {
      scrolledSelection = null;
      return;
    }
    if (id === scrolledSelection) return;
    if (index < 0) return; // rows not loaded yet; reruns when they arrive
    scrolledSelection = id;
    scrollRowIntoView(index);
  });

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
    // Pull the next page when the viewport nears the end of what is loaded.
    // Counted over the rendered rows (the filtered slice when a tag filter is
    // active); "加载更多" below covers the case where the filtered page is
    // shorter than the viewport and cannot scroll at all.
    if (el.scrollTop + el.clientHeight >= listNotes.length * ROW_HEIGHT - ROW_HEIGHT * 6) {
      void store.loadMore();
    }
  }

  function select(note: NoteSummaryDto): void {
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
   * Listbox keyboard cursor. Works over the full loaded page, not just the
   * mounted window, and opens the row the same way a click does so the editor
   * never disagrees with the highlight.
   */
  function handleListKeydown(event: KeyboardEvent): void {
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

  async function deleteNote(note: NoteSummaryDto): Promise<void> {
    if (!window.confirm(`删除「${note.title || '未命名'}」？`)) {
      return;
    }
    await store.deleteNode(note.id);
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
    // The shell normally loads the first page when it opens the vault; only
    // load here when this list is the one that owns the initial fetch.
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

  {#if store.error}
    <p class="error" role="alert">{store.error}</p>
  {/if}

  <div class="viewport" bind:this={viewportEl} onscroll={handleScroll}>
    {#if listNotes.length === 0 && !store.loadingNotes}
      <p class="empty">{store.filterActive ? '没有匹配此标签的笔记' : '暂无笔记'}</p>
    {:else}
      <div
        class="canvas"
        style="height: {win.totalHeight}px"
        role="listbox"
        aria-label="笔记列表"
        aria-activedescendant={activeDescendant}
        tabindex="0"
        onkeydown={handleListKeydown}
      >
        {#each visible as note, index (note.id)}
          <div
            class="row"
            style="transform: translateY({(win.start + index) * ROW_HEIGHT}px); height: {ROW_HEIGHT}px"
          >
            <button
              type="button"
              id={`note-option-${note.id}`}
              role="option"
              aria-selected={store.selectedNoteId === note.id}
              class="item"
              class:selected={store.selectedNoteId === note.id}
              onclick={() => select(note)}
            >
              <span class="title">{note.title || '未命名'}</span>
              <span class="meta">{formatDate(note.updated_at)}</span>
            </button>
            <span class="actions">
              <button type="button" onclick={() => void renameNote(note)}>改名</button>
              <button type="button" onclick={() => void deleteNote(note)}>删除</button>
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
    visibility: hidden;
    display: flex;
    flex: none;
    gap: var(--space-1);
  }

  .row:hover .actions {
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
