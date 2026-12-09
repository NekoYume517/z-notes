<script lang="ts">
  import type { AttributeDef, ViewKind, ViewRow } from './types';
  import TableView from './TableView.svelte';
  import BoardView from './BoardView.svelte';
  import CalendarView from './CalendarView.svelte';
  import ListView from './ListView.svelte';

  interface Props {
    kind: ViewKind;
    columns: AttributeDef[];
    rows: ViewRow[];
    /** Field used to group boards and bucket calendars. */
    groupBy?: string | null;
  }

  let { kind, columns, rows, groupBy = null }: Props = $props();
</script>

{#if kind === 'table'}
  <TableView {columns} {rows} />
{:else if kind === 'board'}
  <BoardView {columns} {rows} {groupBy} />
{:else if kind === 'calendar'}
  <CalendarView {columns} {rows} dateField={groupBy} />
{:else}
  <ListView {rows} />
{/if}
