<script lang="ts">
  // Lazily loaded note summary shown when a backlink row is hovered (N17).
  //
  // The preview fetches the target note only once it is actually shown, so a
  // panel with many backlinks never loads bodies up front.
  import { linksApi } from './linksApi';
  import type { LinksApi, NotePreview } from './linksApi';

  interface Props {
    dbPath: string;
    noteId: number;
    api?: LinksApi;
  }

  let { dbPath, noteId, api = linksApi }: Props = $props();

  let preview = $state<NotePreview | null>(null);
  let error = $state<string | null>(null);

  $effect(() => {
    let cancelled = false;
    preview = null;
    error = null;
    void api
      .notePreview(dbPath, noteId)
      .then((result) => {
        if (!cancelled) {
          preview = result;
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          error = cause instanceof Error ? cause.message : String(cause);
        }
      });
    return () => {
      cancelled = true;
    };
  });
</script>

<div class="hover-card" role="tooltip">
  {#if error}
    <p class="error">{error}</p>
  {:else if preview}
    <p class="title">{preview.title}</p>
    <p class="excerpt">{preview.excerpt || '（暂无正文）'}</p>
  {:else}
    <p class="loading">加载预览…</p>
  {/if}
</div>

<style>
  .hover-card {
    max-width: 280px;
    padding: var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    box-shadow: var(--shadow-popover, 0 6px 20px rgb(0 0 0 / 12%));
  }

  .title {
    margin: 0 0 var(--space-1);
    color: var(--color-text);
    font-size: var(--text-sm);
    font-weight: 600;
  }

  .excerpt,
  .loading,
  .error {
    margin: 0;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    line-height: 1.45;
  }

  .error {
    color: var(--color-danger);
  }
</style>
