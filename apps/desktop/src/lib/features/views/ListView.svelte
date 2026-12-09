<script lang="ts">
  import type { ViewRow } from './types';

  interface Props {
    rows: ViewRow[];
  }

  let { rows }: Props = $props();
</script>

<ul class="views-list" data-view="list">
  {#each rows as row (row.node.id)}
    <li class="list-item">
      <span class="list-title">{row.node.title}</span>
      {#if row.group}
        <span class="list-group">{row.group}</span>
      {/if}
    </li>
  {/each}
  {#if rows.length === 0}
    <li class="views-empty">没有符合当前视图的条目。</li>
  {/if}
</ul>

<style>
  .views-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1, 4px);
  }

  .list-item {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-radius: var(--radius-sm, 6px);
    background: var(--color-surface, #ffffff);
    border: 1px solid var(--color-border, #d9dde2);
    font-size: var(--text-sm, 12px);
  }

  .list-group {
    color: var(--color-text-muted, #5c636d);
  }

  .views-empty {
    color: var(--color-text-muted, #5c636d);
  }
</style>
