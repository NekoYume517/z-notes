<script lang="ts">
  import type { AttributeDef, ViewRow } from './types';
  import { groupRows } from './viewLogic';

  interface Props {
    columns: AttributeDef[];
    rows: ViewRow[];
    /** The date attribute (or built-in field) to bucket rows by. */
    dateField?: string | null;
  }

  let { columns, rows, dateField = null }: Props = $props();
  const days = $derived(groupRows(rows, dateField, columns));
</script>

<div class="views-calendar" data-view="calendar">
  {#if !dateField}
    <p class="views-empty">该日历视图未指定日期属性。</p>
  {/if}
  {#each days as day (day.key)}
    <section class="calendar-day">
      <h3 class="calendar-date">{day.key || '无日期'}</h3>
      <ul class="calendar-list">
        {#each day.rows as row (row.node.id)}
          <li class="calendar-entry">{row.node.title}</li>
        {/each}
      </ul>
    </section>
  {/each}
</div>

<style>
  .views-calendar {
    display: flex;
    flex-direction: column;
    gap: var(--space-2, 8px);
  }

  .calendar-day {
    display: grid;
    grid-template-columns: 120px 1fr;
    gap: var(--space-2, 8px);
    padding: var(--space-2, 8px) 0;
    border-bottom: 1px solid var(--color-border, #d9dde2);
  }

  .calendar-date {
    margin: 0;
    font-size: var(--text-sm, 12px);
    color: var(--color-text-muted, #5c636d);
  }

  .calendar-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2, 8px);
  }

  .calendar-entry {
    padding: var(--space-1, 4px) var(--space-2, 8px);
    border-radius: var(--radius-sm, 6px);
    background: var(--color-surface-muted, #eef0f3);
    font-size: var(--text-sm, 12px);
  }

  .views-empty {
    margin: 0;
    color: var(--color-text-muted, #5c636d);
  }
</style>
