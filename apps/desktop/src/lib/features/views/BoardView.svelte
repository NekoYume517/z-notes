<script lang="ts">
  import type { AttributeDef, ViewRow } from './types';
  import { groupRows } from './viewLogic';

  interface Props {
    columns: AttributeDef[];
    rows: ViewRow[];
    groupBy?: string | null;
  }

  let { columns, rows, groupBy = null }: Props = $props();
  const groups = $derived(groupRows(rows, groupBy, columns));
</script>

<div class="views-board" data-view="board">
  {#each groups as group (group.key)}
    <section class="board-column">
      <h3 class="board-heading">
        {group.key || '未分组'}
        <span class="board-count">{group.rows.length}</span>
      </h3>
      <ul class="board-list">
        {#each group.rows as row (row.node.id)}
          <li class="board-card">{row.node.title}</li>
        {/each}
      </ul>
    </section>
  {/each}
  {#if rows.length === 0}
    <p class="views-empty">没有符合当前视图的条目。</p>
  {/if}
</div>

<style>
  .views-board {
    display: flex;
    gap: var(--space-3, 12px);
    overflow-x: auto;
    align-items: flex-start;
  }

  .board-column {
    min-width: 200px;
    flex: 0 0 auto;
    padding: var(--space-2, 8px);
    border: 1px solid var(--color-border, #d9dde2);
    border-radius: var(--radius-sm, 6px);
    background: var(--color-surface-muted, #eef0f3);
  }

  .board-heading {
    display: flex;
    justify-content: space-between;
    margin: 0 0 var(--space-2, 8px);
    font-size: var(--text-sm, 12px);
    color: var(--color-text-muted, #5c636d);
  }

  .board-count {
    color: var(--color-text-subtle, #6f7782);
  }

  .board-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-2, 8px);
  }

  .board-card {
    padding: var(--space-2, 8px);
    border-radius: var(--radius-sm, 6px);
    background: var(--color-surface, #ffffff);
    box-shadow: 0 1px 2px rgb(0 0 0 / 8%);
    font-size: var(--text-sm, 12px);
  }

  .views-empty {
    margin: 0;
    color: var(--color-text-muted, #5c636d);
  }
</style>
