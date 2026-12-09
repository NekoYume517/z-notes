<script lang="ts">
  // Backlinks / unresolved-links panel for one note (N17).
  //
  // Lists notes that link to the current note (grouped per source note), then
  // the note's own dangling `[[targets]]`. Hovering a source note lazily loads
  // its summary; clicking calls `onopen` so the host can navigate to it.
  import type { BacklinkDto, UnresolvedLinkDto } from '../../ipc/bindings';
  import { countLabel, groupBacklinks, unresolvedSummary } from './linkLogic';
  import { linksApi } from './linksApi';
  import type { LinksApi } from './linksApi';
  import NoteHoverPreview from './NoteHoverPreview.svelte';

  interface Props {
    dbPath: string;
    noteId?: number | null;
    api?: LinksApi;
    onopen?: (noteId: number) => void;
  }

  let { dbPath, noteId = null, api = linksApi, onopen }: Props = $props();

  let rows = $state<BacklinkDto[]>([]);
  let unresolved = $state<UnresolvedLinkDto[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let hovered = $state<{ id: number; title: string } | null>(null);

  let groups = $derived(groupBacklinks(rows));
  let dangling = $derived(unresolvedSummary(unresolved));

  $effect(() => {
    const id = noteId;
    if (id === null || id === undefined) {
      rows = [];
      unresolved = [];
      return;
    }
    let cancelled = false;
    loading = true;
    error = null;
    hovered = null;
    void Promise.all([api.listBacklinks(dbPath, id), api.listUnresolvedLinks(dbPath, id)])
      .then(([backlinks, missing]) => {
        if (!cancelled) {
          rows = backlinks;
          unresolved = missing;
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          error = cause instanceof Error ? cause.message : String(cause);
        }
      })
      .finally(() => {
        if (!cancelled) {
          loading = false;
        }
      });
    return () => {
      cancelled = true;
    };
  });
</script>

<section class="backlinks" aria-label="反向链接">
  <header class="header">
    <span class="heading">反向链接</span>
    <span class="badge" aria-label={`${groups.length} 个来源`}>{countLabel(groups.length)}</span>
  </header>

  {#if error}
    <p class="error" role="alert">{error}</p>
  {:else if loading}
    <p class="empty">加载反向链接…</p>
  {:else if noteId === null || noteId === undefined}
    <p class="empty">选择一条笔记查看反向链接。</p>
  {:else if groups.length === 0}
    <p class="empty">还没有笔记链接到这里。</p>
  {:else}
    <ul class="list">
      {#each groups as group (group.noteId)}
        <li class="row">
          <button
            type="button"
            class="link"
            onclick={() => onopen?.(group.noteId)}
            onmouseenter={() => (hovered = { id: group.noteId, title: group.noteTitle })}
            onmouseleave={() => (hovered = null)}
            onfocus={() => (hovered = { id: group.noteId, title: group.noteTitle })}
            onblur={() => (hovered = null)}
          >
            {group.noteTitle}
          </button>
          <span class="context" title={group.targets.join(', ')}>
            {group.targets.join(', ')}
          </span>
          {#if hovered?.id === group.noteId}
            <div class="preview">
              <NoteHoverPreview {dbPath} noteId={group.noteId} {api} />
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if dangling}
    <p class="unresolved" role="status">{dangling}</p>
  {/if}
</section>

<style>
  .backlinks {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
    overflow: hidden;
    color: var(--color-text);
  }

  .header {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-2);
  }

  .heading {
    font-size: var(--text-sm);
    font-weight: 600;
  }

  .badge {
    padding: 0 var(--space-2);
    border-radius: var(--radius-pill);
    background: var(--color-accent-soft);
    color: var(--color-accent);
    font-size: var(--text-xs);
  }

  .list {
    flex: 1 1 auto;
    margin: 0;
    padding: 0 var(--space-1);
    overflow-y: auto;
    list-style: none;
  }

  .row {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--space-1);
    border-radius: var(--radius-control);
  }

  .row:hover {
    background: var(--color-surface-hover, rgb(0 0 0 / 4%));
  }

  .link {
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--color-accent);
    font-size: var(--text-sm);
    text-align: left;
    cursor: pointer;
  }

  .context {
    overflow: hidden;
    color: var(--color-text-subtle);
    font-size: var(--text-xs);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .preview {
    position: absolute;
    top: 100%;
    left: var(--space-2);
    z-index: 10;
  }

  .error,
  .empty,
  .unresolved {
    margin: 0;
    padding: var(--space-1) var(--space-2) var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }

  .error {
    color: var(--color-danger);
  }
</style>
