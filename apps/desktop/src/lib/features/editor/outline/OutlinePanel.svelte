<script lang="ts">
  /**
   * Document outline panel (node N15).
   *
   * Renders the heading tree the host extracted from the shared document.
   * Clicking a row calls `onselect` with the heading, whose `pos` the host feeds
   * to `scrollToHeading` (or its own scroll logic). `activeId` comes from the
   * host's `createOutlineTracker`, so this component stays DOM-agnostic.
   *
   * Loaded through `./lazy`; it never enters the first-paint bundle.
   */
  import { flattenOutline, type OutlineItem } from './headings';

  interface Props {
    items: readonly OutlineItem[];
    activeId?: string | null;
    onselect?: (item: OutlineItem) => void;
    ariaLabel?: string;
  }

  let { items, activeId = null, onselect, ariaLabel = '大纲' }: Props = $props();

  let rows = $derived(flattenOutline(items));
</script>

<nav class="outline" aria-label={ariaLabel}>
  <header class="header">
    <span class="title">大纲</span>
    <span class="count" aria-label={`${rows.length} 个标题`}>{rows.length}</span>
  </header>

  {#if rows.length === 0}
    <p class="empty">还没有标题</p>
  {:else}
    <ul class="list">
      {#each rows as row (row.item.id)}
        <li class="row" style={`--depth: ${row.depth}`}>
          <button
            type="button"
            class="entry"
            class:active={row.item.id === activeId}
            aria-current={row.item.id === activeId ? 'location' : undefined}
            title={row.item.text || '未命名标题'}
            onclick={() => onselect?.(row.item)}
          >
            <span class="level" aria-hidden="true">H{row.item.level}</span>
            <span class="label">{row.item.text || '未命名标题'}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</nav>

<style>
  .outline {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
    background: var(--color-bg);
    color: var(--color-text);
    font-family: var(--font-sans);
  }

  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-2) var(--space-3);
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-surface);
  }

  .title {
    font-size: var(--text-sm);
    font-weight: var(--weight-semibold);
  }

  .count {
    min-width: var(--control-height-sm);
    padding: 0 var(--space-1);
    border-radius: var(--radius-pill);
    background: var(--color-surface-muted);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    text-align: center;
  }

  .empty {
    margin: var(--space-3);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }

  .list {
    margin: 0;
    padding: var(--space-1) var(--space-1) var(--space-3);
    overflow-y: auto;
    list-style: none;
  }

  .row {
    margin: 0;
  }

  .entry {
    display: flex;
    align-items: baseline;
    gap: var(--space-1);
    width: 100%;
    min-height: var(--control-height-sm);
    padding: var(--space-1) var(--space-2);
    padding-left: calc(var(--space-2) + var(--depth) * var(--space-3));
    border: 0;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text-muted);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
    text-align: left;
    cursor: pointer;
    transition:
      background-color var(--duration-fast) var(--ease-standard),
      color var(--duration-fast) var(--ease-standard);
  }

  .entry:hover {
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .entry:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: calc(-1 * var(--focus-ring-offset));
  }

  .entry.active {
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  .level {
    flex: 0 0 auto;
    color: var(--color-text-subtle);
    font-family: var(--font-mono);
    font-size: var(--text-xs);
  }

  .label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
