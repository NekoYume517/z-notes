<script lang="ts">
  // Virtualized, cursor-paginated note list (N9).
  //
  // The list is a fixed-row-height windowed scroller: only the rows that
  // intersect the viewport (plus an overscan buffer) are ever mounted, so a
  // vault with thousands of notes scrolls smoothly. The first screen requests
  // ~120 rows together with the vault-wide total; scrolling near the end pulls
  // the next page. See `virtualList.ts` for the pure window math.
  import { onMount } from 'svelte';

  import type { NoteCursorDto, NoteSummaryDto } from '../../ipc/bindings';
  import { noteListApi, type NoteListApi } from './listApi';
  import { computeVirtualWindow, OVERSCAN, ROW_HEIGHT } from './virtualList';

  type SortKey = 'updated' | 'title' | 'created';

  interface Props {
    dbPath: string;
    onselect?: (noteId: number) => void;
    /** Injectable for tests; defaults to the real Tauri commands. */
    api?: NoteListApi;
  }

  let { dbPath, onselect, api = noteListApi }: Props = $props();

  /** First-screen page size: ~120 rows + total. */
  const PAGE_SIZE = 120;

  const sortOptions: { value: SortKey; label: string }[] = [
    { value: 'updated', label: '最近更新' },
    { value: 'title', label: '标题' },
    { value: 'created', label: '创建时间' },
  ];

  let items = $state<NoteSummaryDto[]>([]);
  let total = $state(0);
  let cursor = $state<NoteCursorDto | null>(null);
  let hasMore = $state(false);
  let loading = $state(false);
  let error = $state<string | null>(null);

  let sort = $state<SortKey>('updated');
  let desc = $state(true);
  let selectedId = $state<number | null>(null);

  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let viewportEl = $state<HTMLDivElement>();

  const win = $derived(
    computeVirtualWindow({
      scrollTop,
      viewportHeight,
      rowHeight: ROW_HEIGHT,
      itemCount: items.length,
      overscan: OVERSCAN,
    }),
  );
  const visible = $derived(items.slice(win.start, win.end));

  function describeError(cause: unknown): string {
    return cause instanceof Error ? cause.message : String(cause);
  }

  async function loadPage(reset: boolean): Promise<void> {
    if (loading) {
      return;
    }
    loading = true;
    error = null;
    if (reset) {
      items = [];
      cursor = null;
      hasMore = false;
      scrollTop = 0;
      if (viewportEl) {
        viewportEl.scrollTop = 0;
      }
    }
    try {
      const page = await api.listNotes(dbPath, {
        filter: { sort, desc },
        cursor: reset ? null : cursor,
        limit: PAGE_SIZE,
      });
      const incoming: NoteSummaryDto[] = page.items;
      items = reset ? incoming : items.concat(incoming);
      total = page.total;
      cursor = page.next_cursor ?? null;
      hasMore = page.next_cursor != null;
    } catch (cause) {
      error = describeError(cause);
    } finally {
      loading = false;
    }
  }

  function reload(): Promise<void> {
    return loadPage(true);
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
    if (!hasMore || loading) {
      return;
    }
    // Pull the next page when the viewport nears the end of what is loaded.
    if (el.scrollTop + el.clientHeight >= items.length * ROW_HEIGHT - ROW_HEIGHT * 6) {
      void loadPage(false);
    }
  }

  function select(note: NoteSummaryDto): void {
    selectedId = note.id;
    onselect?.(note.id);
  }

  function changeSort(event: Event): void {
    sort = (event.currentTarget as HTMLSelectElement).value as SortKey;
    void reload();
  }

  function toggleDirection(): void {
    desc = !desc;
    void reload();
  }

  async function createNote(): Promise<void> {
    const title = window.prompt('新建笔记标题');
    if (title === null || title.trim() === '') {
      return;
    }
    try {
      await api.createNote(dbPath, null, title.trim(), null);
      await reload();
    } catch (cause) {
      error = describeError(cause);
    }
  }

  async function renameNote(note: NoteSummaryDto): Promise<void> {
    const title = window.prompt('新标题', note.title);
    if (title === null || title.trim() === '') {
      return;
    }
    try {
      await api.updateNoteTitle(dbPath, note.id, title.trim());
      await reload();
    } catch (cause) {
      error = describeError(cause);
    }
  }

  async function deleteNote(note: NoteSummaryDto): Promise<void> {
    if (!window.confirm(`删除「${note.title || '未命名'}」？`)) {
      return;
    }
    try {
      await api.deleteNode(dbPath, note.id);
      if (selectedId === note.id) {
        selectedId = null;
      }
      await reload();
    } catch (cause) {
      error = describeError(cause);
    }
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
    void reload();
    return () => observer?.disconnect();
  });
</script>

<div class="note-list">
  <div class="controls">
    <select value={sort} onchange={changeSort} aria-label="排序字段">
      {#each sortOptions as option (option.value)}
        <option value={option.value}>{option.label}</option>
      {/each}
    </select>
    <button type="button" onclick={toggleDirection} aria-label="切换排序方向">
      {desc ? '降序' : '升序'}
    </button>
    <button type="button" onclick={() => void createNote()}>新建</button>
    <span class="count" aria-live="polite">共 {total} 条</span>
  </div>

  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}

  <div class="viewport" bind:this={viewportEl} onscroll={handleScroll}>
    {#if items.length === 0 && !loading}
      <p class="empty">暂无笔记</p>
    {:else}
      <div class="canvas" style="height: {win.totalHeight}px">
        {#each visible as note, index (note.id)}
          <div
            class="row"
            style="transform: translateY({(win.start + index) * ROW_HEIGHT}px); height: {ROW_HEIGHT}px"
          >
            <button
              type="button"
              class="item"
              class:selected={selectedId === note.id}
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

    {#if loading}
      <p class="loading">加载中…</p>
    {/if}
  </div>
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
</style>
