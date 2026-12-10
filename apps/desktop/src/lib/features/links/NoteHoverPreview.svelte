<script lang="ts">
  // Lazily loaded note summary shown when a note or `[[title]]` is hovered (N17,
  // N72).
  //
  // The preview fetches the target only once the card is actually shown, so a
  // panel with many backlinks never loads bodies up front. Two entry points:
  //
  // * `noteId` — a resolved note (backlinks panel, editor hover);
  // * `title`  — raw `[[title]]` text (search results), resolved via
  //   `linksApi.preview`.
  //
  // Every failure degrades silently: the card simply renders nothing, so a
  // missing note or a backend hiccup never pops an error or blocks editing.
  import { linksApi } from './linksApi';
  import type { LinksApi, NotePreview } from './linksApi';
  import { loadPreview, previewExcerptLabel, type PreviewRequest } from './preview';

  interface Props {
    dbPath: string;
    noteId?: number | null;
    title?: string | null;
    api?: LinksApi;
  }

  let { dbPath, noteId = null, title = null, api = linksApi }: Props = $props();

  let preview = $state<NotePreview | null>(null);
  let settled = $state(false);

  $effect(() => {
    let cancelled = false;
    preview = null;
    settled = false;
    const request: PreviewRequest | null =
      title !== null && title.trim().length > 0
        ? { kind: 'title', title }
        : noteId !== null && noteId !== undefined
          ? { kind: 'id', noteId }
          : null;
    if (request === null) {
      settled = true;
      return () => {
        cancelled = true;
      };
    }
    void loadPreview(api, dbPath, request).then((result) => {
      if (cancelled) return;
      preview = result;
      settled = true;
    });
    return () => {
      cancelled = true;
    };
  });
</script>

{#if preview}
  <div class="hover-card" role="tooltip">
    <p class="title">{preview.title}</p>
    <p class="excerpt">{previewExcerptLabel(preview)}</p>
  </div>
{:else if !settled}
  <div class="hover-card" role="tooltip">
    <p class="loading">加载预览…</p>
  </div>
{/if}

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
  .loading {
    margin: 0;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    line-height: 1.45;
  }
</style>
