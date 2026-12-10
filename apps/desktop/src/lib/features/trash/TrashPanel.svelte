<script lang="ts">
  // Recycle-bin panel (N21).
  //
  // Lists soft-deleted items with the tree path they came from, restores them
  // in place (the backend appends a ` (n)` suffix when another active node now
  // occupies that path) and can run the retention sweep on demand. The startup
  // sweep uses the same backend entry point.
  import { onMount } from 'svelte';

  import type { NodeDto } from '../../ipc/bindings';
  import {
    daysLeft,
    describeAge,
    filterEntries,
    RETENTION_DAYS,
    trashSummary,
  } from './trashLogic';
  import type { TrashApi, TrashEntryDto } from './trashApi';

  interface Props {
    dbPath: string;
    api: TrashApi;
    retentionDays?: number;
    onrestore?: (node: NodeDto) => void;
  }

  let { dbPath, api, retentionDays = RETENTION_DAYS, onrestore }: Props = $props();

  let entries = $state<TrashEntryDto[]>([]);
  let query = $state('');
  let loading = $state(true);
  let error = $state<string | null>(null);
  let busyUid = $state<string | null>(null);
  let purging = $state(false);

  const visible = $derived(filterEntries(entries, query));
  const summary = $derived(trashSummary(entries));

  onMount(() => {
    void reload();
  });

  function describeError(cause: unknown): string {
    return cause instanceof Error ? cause.message : String(cause);
  }

  async function reload(): Promise<void> {
    loading = true;
    try {
      entries = await api.list(dbPath);
      error = null;
    } catch (cause) {
      error = describeError(cause);
    } finally {
      loading = false;
    }
  }

  async function restore(entry: TrashEntryDto): Promise<void> {
    busyUid = entry.uid;
    try {
      const node = await api.restore(dbPath, entry.uid);
      entries = entries.filter((item) => item.uid !== entry.uid);
      error = null;
      onrestore?.(node);
    } catch (cause) {
      error = describeError(cause);
    } finally {
      busyUid = null;
    }
  }

  async function purge(): Promise<void> {
    if (!window.confirm(`清理 ${retentionDays} 天前的回收站内容？此操作不可撤销。`)) {
      return;
    }
    purging = true;
    try {
      await api.purge(dbPath, retentionDays);
      await reload();
    } catch (cause) {
      error = describeError(cause);
    } finally {
      purging = false;
    }
  }
</script>

<div class="trash">
  <div class="toolbar">
    <input
      type="search"
      class="search"
      placeholder="筛选标题或原路径"
      aria-label="筛选回收站"
      bind:value={query}
    />
    <button type="button" class="purge" disabled={purging || entries.length === 0} onclick={() => void purge()}>
      清理过期待
    </button>
  </div>

  <p class="summary">
    {#if summary.count === 0}
      回收站为空
    {:else}
      {summary.count} 项 · {summary.nodes} 个节点 · {summary.blocks} 个块
    {/if}
  </p>

  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}

  {#if loading}
    <p class="empty">加载回收站…</p>
  {:else if entries.length === 0}
    <p class="empty">删除的笔记会在这里保留 {retentionDays} 天，恢复时保持原路径。</p>
  {:else if visible.length === 0}
    <p class="empty">没有匹配「{query}」的回收站项。</p>
  {:else}
    <ul class="list" aria-label="回收站列表">
      {#each visible as entry (entry.uid)}
        <li class="row">
          <div class="meta">
            <p class="title">{entry.title}</p>
            <p class="path">{entry.original_path || entry.node_type}</p>
            <p class="age">
              {describeAge(entry.deleted_at)} · {daysLeft(entry.deleted_at, Date.now(), retentionDays)} 天后清理
              {#if entry.node_count > 1}
                · {entry.node_count} 个节点
              {/if}
            </p>
          </div>
          <button
            type="button"
            class="restore"
            disabled={busyUid === entry.uid}
            aria-label={`恢复 ${entry.title}`}
            onclick={() => void restore(entry)}
          >
            {busyUid === entry.uid ? '恢复中…' : '恢复'}
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .trash {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    overflow: hidden;
  }

  .toolbar {
    display: flex;
    flex: none;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-2) var(--space-1);
  }

  .search {
    flex: 1 1 auto;
    min-width: 0;
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-size: var(--text-sm);
  }

  .purge {
    flex: none;
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .purge:disabled,
  .restore:disabled {
    cursor: default;
    opacity: 0.55;
  }

  .summary {
    flex: none;
    margin: 0;
    padding: 0 var(--space-2) var(--space-1);
    color: var(--color-text-subtle);
    font-size: var(--text-xs);
  }

  .error {
    flex: none;
    margin: 0;
    padding: 0 var(--space-2) var(--space-1);
    color: var(--color-danger);
    font-size: var(--text-xs);
  }

  .empty {
    margin: 0;
    padding: var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
  }

  .list {
    flex: 1 1 auto;
    margin: 0;
    padding: var(--space-1);
    overflow-y: auto;
    list-style: none;
  }

  .row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-height: var(--control-height-lg);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-control);
  }

  .row:hover {
    background: var(--color-surface-muted);
  }

  .meta {
    flex: 1 1 auto;
    min-width: 0;
  }

  .title {
    overflow: hidden;
    margin: 0;
    color: var(--color-text);
    font-size: var(--text-sm);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .path,
  .age {
    overflow: hidden;
    margin: 0;
    color: var(--color-text-subtle);
    font-size: var(--text-xs);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .restore {
    flex: none;
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-accent);
    border-radius: var(--radius-control);
    background: var(--color-accent-soft);
    color: var(--color-accent);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .restore:hover:not(:disabled) {
    background: var(--color-accent);
    color: var(--color-accent-contrast);
  }
</style>
