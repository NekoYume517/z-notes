<script lang="ts">
  import type { AttributeDef, ViewRow } from './types';
  import { cellValue, columnsFromAttributes } from './viewLogic';

  interface Props {
    columns: AttributeDef[];
    rows: ViewRow[];
  }

  let { columns, rows }: Props = $props();
  const tableColumns = $derived(columnsFromAttributes(columns));
</script>

<div class="views-table" data-view="table">
  <table>
    <thead>
      <tr>
        <th scope="col">标题</th>
        {#each tableColumns as column (column.key)}
          <th scope="col">{column.label}</th>
        {/each}
      </tr>
    </thead>
    <tbody>
      {#each rows as row (row.node.id)}
        <tr>
          <th scope="row" class="title-cell">{row.node.title}</th>
          {#each tableColumns as column (column.key)}
            <td>{cellValue(row, column.attributeId)}</td>
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
  {#if rows.length === 0}
    <p class="views-empty">没有符合当前视图的条目。</p>
  {/if}
</div>

<style>
  .views-table {
    overflow-x: auto;
    border: 1px solid var(--color-border, #d9dde2);
    border-radius: var(--radius-sm, 6px);
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--text-sm, 12px);
  }

  th,
  td {
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-bottom: 1px solid var(--color-border, #d9dde2);
    text-align: left;
    white-space: nowrap;
  }

  thead th {
    color: var(--color-text-muted, #5c636d);
    font-weight: 600;
  }

  .title-cell {
    color: var(--color-text, #1e2126);
    font-weight: 600;
  }

  .views-empty {
    margin: 0;
    padding: var(--space-3, 12px);
    color: var(--color-text-muted, #5c636d);
  }
</style>
