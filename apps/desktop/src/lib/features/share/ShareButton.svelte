<script lang="ts">
  /**
   * Toolbar / note-menu entry point for sharing (N38, wired into the shell by
   * N85).
   *
   * Renders a trigger button that opens the {@link SharePanel} in a popover.
   * The shell mounts this next to the note actions; all server I/O stays inside
   * the panel and its injectable API.
   *
   * When the shell knows sharing cannot work (no sync server connected, or the
   * server is offline) it passes `disabled` plus a one-line reason. The trigger
   * stays focusable and, when clicked, shows that reason in place instead of
   * opening an empty panel — an unavailable state the user can act on.
   */
  import SharePanel from './SharePanel.svelte';
  import type { ShareApi } from './shareApi';
  import type { PublishNoteResult } from './shareModel';

  interface ClipboardLike {
    writeText(text: string): Promise<void>;
  }

  interface Props {
    docId: string;
    noteTitle?: string;
    api?: ShareApi;
    serverUrl?: string;
    accessToken?: string;
    /** In-app clock for deterministic tests; defaults to the wall clock. */
    now?: () => number;
    /** Injectable clipboard so the component can be driven in tests. */
    clipboard?: ClipboardLike;
    /** Push the note to the server before creating a link (N94). */
    ensurePublished?: (docId: string) => Promise<PublishNoteResult>;
    /** Nudge the sync session to reconnect before a retry (N94). */
    retrySync?: () => Promise<unknown>;
    /** False when the shell has no usable server connection. */
    disabled?: boolean;
    /** Why sharing is unavailable; shown on click and as the tooltip. */
    disabledReason?: string;
  }

  let {
    docId,
    noteTitle = '',
    api,
    serverUrl = '',
    accessToken = '',
    now,
    clipboard,
    ensurePublished,
    retrySync,
    disabled = false,
    disabledReason = '',
  }: Props = $props();

  let open = $state(false);
  let blockedNotice = $state(false);

  function toggle(): void {
    if (disabled) {
      open = false;
      blockedNotice = !blockedNotice;
      return;
    }
    blockedNotice = false;
    open = !open;
  }
</script>

<div class="share-entry">
  <button
    type="button"
    class="share-trigger"
    aria-haspopup="dialog"
    aria-expanded={open}
    aria-disabled={disabled}
    title={disabled ? disabledReason || '暂时无法分享' : '分享这篇笔记'}
    onclick={toggle}
  >
    分享
  </button>
  {#if blockedNotice && disabled}
    <div class="share-blocked" role="status">{disabledReason || '暂时无法分享'}</div>
  {/if}
  {#if open && !disabled}
    <div class="share-popover" role="dialog" aria-modal="false" aria-label="分享笔记">
      {#key docId}
        <SharePanel
          {docId}
          {noteTitle}
          {api}
          {serverUrl}
          {accessToken}
          {now}
          {clipboard}
          {ensurePublished}
          {retrySync}
          onclose={() => (open = false)}
        />
      {/key}
    </div>
  {/if}
</div>

<style>
  .share-entry {
    position: relative;
    display: inline-flex;
  }

  .share-trigger {
    flex: none;
    min-height: var(--control-height-sm, 26px);
    padding: 0 var(--space-2, 8px);
    border: var(--border-width, 1px) solid var(--color-border);
    border-radius: var(--radius-control, 6px);
    background: transparent;
    color: var(--color-text-muted);
    font: inherit;
    font-size: var(--text-sm, 0.8125rem);
    cursor: pointer;
    white-space: nowrap;
  }

  .share-trigger:hover {
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .share-trigger[aria-disabled='true'] {
    cursor: not-allowed;
    opacity: 0.55;
  }

  .share-trigger:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .share-blocked {
    position: absolute;
    z-index: 30;
    top: calc(100% + var(--space-2, 8px));
    right: 0;
    width: max-content;
    max-width: min(280px, calc(100vw - 2 * var(--space-4, 16px)));
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border: var(--border-width, 1px) solid var(--color-border);
    border-radius: var(--radius-control, 6px);
    background: var(--color-surface-raised);
    box-shadow: 0 8px 24px rgb(0 0 0 / 16%);
    color: var(--color-text-muted);
    font-size: var(--text-sm, 0.8125rem);
    line-height: 1.5;
  }

  .share-popover {
    position: absolute;
    z-index: 30;
    top: calc(100% + var(--space-2));
    right: 0;
    width: min(440px, calc(100vw - 2 * var(--space-4, 16px)));
    max-height: min(70vh, 640px);
    overflow: auto;
    border-radius: var(--radius-card);
    box-shadow: 0 12px 32px rgb(0 0 0 / 18%);
  }
</style>