<script lang="ts">
  /**
   * A small badge showing a note's type (node N36).
   *
   * Read-only: it renders the type's glyph and label from `NOTE_TYPE_META`, and
   * carries the type on `data-type` so styling and tests can key on it. All the
   * display data lives in `types.ts`, so this component has no branching beyond
   * whether to show the label.
   */
  import { NOTE_TYPE_META, type NoteType } from './types';

  interface Props {
    type: NoteType;
    /** Hide the text label and show only the glyph. */
    showLabel?: boolean;
  }

  let { type, showLabel = true }: Props = $props();

  const meta = $derived(NOTE_TYPE_META[type]);
</script>

<span class="note-type-badge" data-type={meta.type} title={meta.description}>
  <span class="note-type-glyph" aria-hidden="true">{meta.glyph}</span>
  {#if showLabel}
    <span class="note-type-label">{meta.label}</span>
  {/if}
</span>

<style>
  .note-type-badge {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1, 4px);
    height: 20px;
    padding: 0 var(--space-2, 8px);
    border: var(--border-width, 1px) solid var(--color-border);
    border-radius: var(--radius-pill, 999px);
    background: var(--color-surface-muted);
    color: var(--color-text-muted);
    font-size: var(--text-xs, 11px);
    line-height: 1;
    white-space: nowrap;
  }

  .note-type-glyph {
    display: inline-grid;
    place-items: center;
    width: 14px;
    color: var(--color-text-subtle);
    font-weight: var(--weight-semibold, 600);
  }

  .note-type-badge[data-type='task'] .note-type-glyph {
    color: var(--color-accent);
  }

  .note-type-badge[data-type='board'] .note-type-glyph,
  .note-type-badge[data-type='whiteboard'] .note-type-glyph,
  .note-type-badge[data-type='table'] .note-type-glyph {
    color: var(--color-accent-hover, var(--color-accent));
  }
</style>
