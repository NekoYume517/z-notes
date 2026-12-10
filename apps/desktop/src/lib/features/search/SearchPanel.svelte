<script lang="ts">
  /**
   * Full-text search panel (N23).
   *
   * Opened from the shell's sidebar entry or Ctrl+Shift+F, and imported
   * dynamically so none of this markup ships in the first-paint chunk.
   *
   * Behaviour: input-as-you-type with a 300 ms debounce (see `SearchRunner`,
   * which also discards stale replies), a ranked result list showing title,
   * the highlighted snippet, the owning folder and the match tier, and
   * ↑/↓/Enter/Esc keyboard handling. An empty result offers one actionable
   * hint and the grammar is spelled out in a single line.
   */
  import { onMount } from 'svelte';

  import { ICONS } from '../../design/icon/icons';
  import type { SearchHitDto, SearchPageDto, TreeEntryDto } from '../../ipc/bindings';
  import { linksApi } from '../links/linksApi';
  import NoteHoverPreview from '../links/NoteHoverPreview.svelte';
  import { createSearchApi } from './searchApi';
  import { SearchRunner, SEARCH_DEBOUNCE_MS } from './searchController';
  import {
    directoryPath,
    EMPTY_RESULT_HINT,
    highlightSnippetHtml,
    matchKindLabel,
    SYNTAX_HELP,
  } from './searchLogic';

  interface Props {
    dbPath: string;
    tree: TreeEntryDto[];
    onopen: (hit: SearchHitDto) => void;
    onclose: () => void;
  }

  let { dbPath, tree, onopen, onclose }: Props = $props();

  const panelId = $props.id();
  const listId = `${panelId}-list`;

  const searchApi = createSearchApi();

  let query = $state('');
  let results = $state<SearchHitDto[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let active = $state(0);
  let input = $state<HTMLInputElement | null>(null);
  /** The result row whose hover preview is showing, or `null`. */
  let previewHit = $state<SearchHitDto | null>(null);

  const runner = new SearchRunner({
    delay: SEARCH_DEBOUNCE_MS,
    search: (value) => searchApi.search(dbPath, value, 50, null),
    onResult: (page: SearchPageDto) => {
      results = page.items;
      active = 0;
      previewHit = null;
    },
    onLoading: (value) => {
      loading = value;
    },
    onError: (reason) => {
      error = reason instanceof Error ? reason.message : String(reason);
      results = [];
    },
  });

  const activeIndex = $derived(results.length === 0 ? -1 : Math.min(active, results.length - 1));
  // The listbox popup is only rendered (and only "expanded") when there are
  // results to show and no in-flight or errored request.
  const listOpen = $derived(!loading && error === null && results.length > 0);
  const showEmpty = $derived(
    !loading && error === null && query.trim().length > 0 && results.length === 0,
  );

  onMount(() => {
    input?.focus();
    return () => runner.dispose();
  });

  function runQuery(value: string): void {
    error = null;
    if (value.trim().length === 0) {
      runner.cancel();
      results = [];
      loading = false;
      active = 0;
      previewHit = null;
      return;
    }
    runner.schedule(value);
  }

  /**
   * Delegated hover for result previews (N72).
   *
   * One listener on the listbox, not one per row: the innermost element under
   * the pointer is walked up to its `[data-preview-index]` ancestor and that
   * hit drives a single preview card. Search lives in its own modal overlay, so
   * this never competes with the editor's `[[…]]` hover (a separate surface).
   */
  function handlePreviewOver(event: Event): void {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const row = target.closest('[data-preview-index]') as HTMLElement | null;
    if (!row) return;
    const hit = results[Number(row.dataset.previewIndex)];
    if (hit && previewHit?.node_id !== hit.node_id) previewHit = hit;
  }

  /** Clear the preview when the pointer leaves the result list entirely. */
  function handlePreviewLeave(): void {
    previewHit = null;
  }

  function handleInput(event: Event): void {
    const value = (event.currentTarget as HTMLInputElement).value;
    query = value;
    runQuery(value);
  }

  function optionId(index: number): string {
    return `${panelId}-option-${index}`;
  }

  function reveal(index: number): void {
    if (index < 0) return;
    document.getElementById(optionId(index))?.scrollIntoView?.({ block: 'nearest' });
  }

  function choose(index: number): void {
    const hit = results[index];
    if (hit) onopen(hit);
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onclose();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (results.length === 0) return;
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const next = (activeIndex + delta + results.length) % results.length;
      active = next;
      reveal(next);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      if (results.length === 0) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : results.length - 1;
      active = next;
      reveal(next);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      choose(activeIndex);
      return;
    }
    if (event.key === 'Tab') {
      // Escape is the exit affordance; keep focus in the field.
      event.preventDefault();
    }
  }

  function handleBackdrop(event: MouseEvent): void {
    if (event.target === event.currentTarget) onclose();
  }
</script>

<div class="search-backdrop" role="presentation" onclick={handleBackdrop}>
  <div class="search-panel" role="dialog" aria-modal="true" aria-label="全文搜索">
    <div class="search-bar">
      <svg
        class="search-bar-icon"
        viewBox="0 0 24 24"
        width="18"
        height="18"
        fill="none"
        stroke="currentColor"
        stroke-width="1.75"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        {#each ICONS.search.paths as d}
          <path {d} />
        {/each}
      </svg>
      <input
        bind:this={input}
        class="search-input"
        type="text"
        role="combobox"
        aria-expanded={listOpen}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
        aria-label="全文搜索"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        placeholder="搜索正文、标题与标签…"
        value={query}
        oninput={handleInput}
        onkeydown={handleKeydown}
      />
      <kbd class="search-kbd">Esc</kbd>
    </div>

    <p class="search-syntax">{SYNTAX_HELP}</p>

    {#if loading}
      <p class="search-status" role="status">搜索中…</p>
    {:else if error}
      <p class="search-status search-status--error" role="alert">{error}</p>
    {:else if showEmpty}
      <p class="search-status" role="status">{EMPTY_RESULT_HINT}</p>
    {:else if query.trim().length === 0}
      <p class="search-status" role="status">输入关键词开始搜索</p>
    {:else}
      <ul
        id={listId}
        class="search-list"
        role="listbox"
        aria-label="搜索结果"
        onmouseover={handlePreviewOver}
        onfocusin={handlePreviewOver}
        onmouseleave={handlePreviewLeave}
      >
        {#each results as hit, index (hit.node_id)}
          <li
            id={optionId(index)}
            class="search-option"
            class:active={index === activeIndex}
            role="option"
            aria-selected={index === activeIndex}
            tabindex="-1"
            data-preview-index={index}
            onclick={() => choose(index)}
            onmouseenter={() => (active = index)}
            onkeydown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                choose(index);
              }
            }}
          >
            <div class="search-option-head">
              <span class="search-option-title">{hit.title || '未命名'}</span>
              <span class="search-option-kind" data-kind={hit.matched}>
                {matchKindLabel(hit.matched)}
              </span>
            </div>
            {#if hit.snippet}
              <p class="search-option-snippet">
                <!-- highlightSnippetHtml escapes every text run before it
                     inserts the trusted <mark> tags, so note bodies containing
                     `<script>`/`&`/`<`/`>` render literally. -->
                {@html highlightSnippetHtml(hit.snippet)}
              </p>
            {/if}
            <p class="search-option-dir">{directoryPath(tree, hit.node_id)}</p>
            {#if previewHit?.node_id === hit.node_id}
              <div class="search-preview">
                <NoteHoverPreview {dbPath} title={hit.title} api={linksApi} />
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    <footer class="search-hints" aria-hidden="true">
      <span>↑↓ 选择</span>
      <span>Enter 打开</span>
      <span>Esc 关闭</span>
    </footer>
  </div>
</div>

<style>
  .search-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 1000);
    display: flex;
    justify-content: center;
    align-items: flex-start;
    padding: 10vh var(--space-4, 16px) var(--space-4, 16px);
    background: rgb(0 0 0 / 45%);
  }

  .search-panel {
    display: flex;
    width: min(680px, 100%);
    max-height: 70vh;
    flex-direction: column;
    overflow: hidden;
    border: var(--border-width, 1px) solid var(--color-border-strong, #3a3a40);
    border-radius: var(--radius-card, 10px);
    background: var(--color-surface, #161618);
    box-shadow: var(--shadow-md, 0 8px 24px rgb(0 0 0 / 45%));
    color: var(--color-text, #e6e6e8);
    font-family: var(--font-sans, system-ui, sans-serif);
  }

  .search-bar {
    display: grid;
    flex: none;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-2, 8px);
    padding: var(--space-3, 12px);
    border-bottom: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
  }

  .search-bar:focus-within {
    border-bottom-color: var(--color-accent, #3b82f6);
  }

  .search-bar-icon {
    color: var(--color-text-subtle, #5a5a60);
  }

  .search-input {
    min-width: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--color-text, #e6e6e8);
    font-family: inherit;
    font-size: var(--text-lg, 16px);
    line-height: var(--line-tight, 1.2);
  }

  .search-input::placeholder {
    color: var(--color-text-subtle, #5a5a60);
  }

  .search-input:focus,
  .search-input:focus-visible {
    outline: none;
  }

  .search-kbd {
    padding: 1px var(--space-2, 8px);
    border: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    border-radius: var(--radius-sm, 6px);
    background: var(--color-surface-muted, #1b1b1f);
    color: var(--color-text-muted, #8a8a90);
    font-family: var(--font-mono, monospace);
    font-size: var(--text-xs, 11px);
  }

  .search-syntax {
    flex: none;
    margin: 0;
    padding: var(--space-1, 4px) var(--space-3, 12px);
    border-bottom: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    color: var(--color-text-subtle, #5a5a60);
    font-family: var(--font-mono, monospace);
    font-size: var(--text-xs, 11px);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .search-list {
    margin: 0;
    padding: var(--space-1, 4px);
    overflow-y: auto;
    list-style: none;
  }

  .search-option {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-radius: var(--radius-control, 6px);
    cursor: default;
  }

  .search-option.active {
    background: var(--color-accent-soft, rgb(59 130 246 / 16%));
    box-shadow: inset 2px 0 0 var(--color-accent, #3b82f6);
  }

  .search-option-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-2, 8px);
  }

  .search-option-title {
    overflow: hidden;
    font-size: var(--text-md, 14px);
    font-weight: var(--weight-medium, 500);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .search-option-kind {
    flex: none;
    padding: 0 var(--space-1, 4px);
    border-radius: var(--radius-pill, 999px);
    background: var(--color-surface-muted, #1b1b1f);
    color: var(--color-text-muted, #8a8a90);
    font-size: var(--text-xs, 11px);
  }

  .search-option-kind[data-kind='title'] {
    color: var(--color-accent, #3b82f6);
  }

  .search-option-snippet {
    margin: 0;
    overflow: hidden;
    color: var(--color-text-muted, #8a8a90);
    font-size: var(--text-sm, 12px);
    line-height: var(--line-normal, 1.5);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Injected by highlightSnippetHtml via {@html}, so it is outside Svelte's
     scoped-CSS pass — target it globally. */
  :global(.search-match) {
    background: var(--color-accent-soft, rgb(59 130 246 / 20%));
    color: var(--color-text, #e6e6e8);
    font-weight: var(--weight-semibold, 600);
    border-radius: var(--radius-sm, 4px);
  }

  .search-option-dir {
    margin: 0;
    overflow: hidden;
    color: var(--color-text-subtle, #5a5a60);
    font-size: var(--text-xs, 11px);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .search-preview {
    position: absolute;
    top: calc(100% - 2px);
    left: var(--space-3, 12px);
    z-index: 5;
  }

  .search-status {
    margin: 0;
    padding: var(--space-5, 24px) var(--space-4, 16px);
    color: var(--color-text-muted, #8a8a90);
    font-size: var(--text-md, 14px);
    text-align: center;
  }

  .search-status--error {
    color: var(--color-danger, #ef4444);
  }

  .search-hints {
    display: flex;
    flex: none;
    gap: var(--space-4, 16px);
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-top: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    color: var(--color-text-subtle, #5a5a60);
    font-size: var(--text-xs, 11px);
  }
</style>
