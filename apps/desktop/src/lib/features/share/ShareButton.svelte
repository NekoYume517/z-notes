<script lang="ts">
  /**
   * Toolbar / note-menu entry point for sharing (N38).
   *
   * Renders a trigger button that opens the {@link SharePanel} in a popover.
   * The shell mounts this next to the note actions; all server I/O stays inside
   * the panel and its injectable API.
   */
  import SharePanel from './SharePanel.svelte';
  import type { ShareApi } from './shareApi';

  interface Props {
    docId: string;
    noteTitle?: string;
    api?: ShareApi;
    serverUrl?: string;
    adminToken?: string;
  }

  let { docId, noteTitle = '', api, serverUrl = '', adminToken = '' }: Props = $props();

  let open = $state(false);
</script>

<div class="share-entry">
  <button
    type="button"
    class="share-trigger"
    aria-haspopup="dialog"
    aria-expanded={open}
    onclick={() => (open = !open)}
  >
    分享
  </button>
  {#if open}
    <div class="share-popover" role="dialog" aria-modal="false" aria-label="分享笔记">
      <SharePanel
        {docId}
        {noteTitle}
        {api}
        {serverUrl}
        {adminToken}
        onclose={() => (open = false)}
      />
    </div>
  {/if}
</div>

<style>
  .share-entry {
    position: relative;
    display: inline-flex;
  }

  .share-trigger {
    min-height: var(--control-height-md);
    padding: 0 var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font: inherit;
    font-size: 0.8125rem;
  }

  .share-trigger:hover {
    background: var(--bg-card-hover);
  }

  .share-trigger:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .share-popover {
    position: absolute;
    z-index: 30;
    top: calc(100% + var(--space-2));
    right: 0;
    width: min(440px, 92vw);
    max-height: min(70vh, 640px);
    overflow: auto;
    border-radius: var(--radius-card);
    box-shadow: 0 12px 32px rgb(0 0 0 / 18%);
  }
</style>