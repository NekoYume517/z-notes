<script lang="ts">
  /**
   * Sync status widget (N30).
   *
   * Renders the five sync phases with distinct icon shapes, labels, tones and
   * ARIA text, so the state is readable without relying on colour:
   *
   * | phase | label | icon |
   * |-------|-------|------|
   * | idle | 已同步 | check |
   * | connecting | 连接中 | spinner |
   * | syncing | 同步中 | arrows |
   * | offline | 离线 | cloud-off |
   * | error | 同步出错 | alert |
   *
   * Hover/focus reveals the pending count and the last successful sync time.
   * Offline/error are clickable and retry through `sync_now`; error also shows
   * the backend's reason and an actionable hint.
   *
   * The component is self-contained: it does not depend on `AppShell`, so the
   * shell can mount it wherever the status bar lands. `api` and `live` are
   * injectable so it can be rendered outside Tauri in tests/storybooks.
   */
  import { onMount } from 'svelte';
  import { listen, type UnlistenFn } from '@tauri-apps/api/event';

  import type { SyncStatusDto } from '../../ipc/bindings';
  import { syncApi, type SyncApi } from './syncApi';
  import {
    describeSync,
    formatSyncTooltip,
    initialSyncStatus,
    isSpinning,
  } from './syncStatus';

  interface Props {
    /** Backend bindings; defaults to the real Tauri commands. */
    api?: SyncApi;
    /** Subscribe to `sync:status`; disable outside a Tauri webview. */
    live?: boolean;
    accountName?: string | null;
    onopen?: () => void;
  }

  let { api = syncApi, live = true, accountName, onopen }: Props = $props();

  let status = $state<SyncStatusDto>(initialSyncStatus());
  let actionError = $state<string | null>(null);
  let busy = $state(false);
  let now = $state(Date.now());

  const presentation = $derived(describeSync(status));
  const label = $derived(accountName === null ? '未登录' : status.phase === 'connecting' ? '重连中' : presentation.label);
  const tooltip = $derived(formatSyncTooltip(status, now));
  const spinning = $derived(isSpinning(status));

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  async function refresh(): Promise<void> {
    try {
      status = await api.status();
    } catch (error) {
      actionError = errorMessage(error);
    }
  }

  async function retry(): Promise<void> {
    if (busy || !presentation.retryable) return;
    busy = true;
    actionError = null;
    try {
      status = await api.now();
    } catch (error) {
      actionError = errorMessage(error);
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    let unlisten: UnlistenFn | undefined;
    let disposed = false;

    void refresh();
    if (live) {
      // Backend pushes every persisted state change (including backoff
      // transitions) on this event; the payload is the same DTO as
      // `sync_status`.
      void listen<SyncStatusDto>('sync:status', (event) => {
        status = event.payload;
        actionError = null;
      })
        .then((stop) => {
          if (disposed) {
            stop();
          } else {
            unlisten = stop;
          }
        })
        .catch((error: unknown) => {
          actionError = errorMessage(error);
        });
    }

    // Keep "3 分钟前" honest while the widget is open.
    const clock = setInterval(() => {
      now = Date.now();
    }, 30_000);

    return () => {
      disposed = true;
      unlisten?.();
      clearInterval(clock);
    };
  });
</script>

<div class="sync-status-wrap">
  <button
    type="button"
    class="sync-status"
    data-phase={status.phase}
    data-tone={presentation.tone}
    aria-disabled={onopen ? false : busy || !presentation.retryable}
    aria-label="{accountName ?? ''} 同步状态：{label}。{tooltip}"
    title={tooltip}
    onclick={() => onopen ? onopen() : void retry()}
  >
    <span class="sync-icon" class:spin={spinning} aria-hidden="true">
      {#if presentation.icon === 'check'}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="9" />
          <path d="m8 12 2.5 2.5L16 9" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      {:else if presentation.icon === 'spinner'}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M12 3a9 9 0 1 0 9 9" stroke-linecap="round" />
        </svg>
      {:else if presentation.icon === 'arrows'}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M20 7h-9a5 5 0 0 0-5 5" stroke-linecap="round" />
          <path d="m20 7-3-3m3 3-3 3" stroke-linecap="round" stroke-linejoin="round" />
          <path d="M4 17h9a5 5 0 0 0 5-5" stroke-linecap="round" />
          <path d="m4 17 3-3m-3 3 3 3" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      {:else if presentation.icon === 'cloud-off'}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M6 18h9a4 4 0 0 0 .9-7.9A6 6 0 0 0 5.5 9 4.5 4.5 0 0 0 6 18Z" stroke-linejoin="round" />
          <path d="M3 3l18 18" stroke-linecap="round" />
        </svg>
      {:else}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M12 4 2.8 20h18.4L12 4Z" stroke-linejoin="round" />
          <path d="M12 10v4" stroke-linecap="round" />
          <circle cx="12" cy="17" r="0.75" fill="currentColor" stroke="none" />
        </svg>
      {/if}
    </span>

    {#if accountName}<span class="sync-account">{accountName}</span>{/if}
    <span class="sync-label">{busy ? '处理中…' : label}</span>

    {#if status.pending_ops > 0}
      <span class="sync-count" aria-hidden="true">{status.pending_ops}</span>
    {/if}

    <span class="sync-tooltip" role="tooltip">{tooltip}</span>
  </button>

  <span class="sync-live-region" role="status" aria-live="polite">
    {accountName ?? ''} {label}，{tooltip}
  </span>

  {#if accountName !== null && presentation.hint && (status.phase === 'offline' || status.phase === 'error')}
    <span class="sync-hint" class:error={presentation.tone === 'danger'}>
      {presentation.hint}
      {#if status.last_error}
        <span class="sync-reason" title={status.last_error}>{status.last_error}</span>
      {/if}
      {#if presentation.retryable}
        <button type="button" class="sync-retry" disabled={busy} onclick={() => void retry()}>
          重试
        </button>
      {/if}
    </span>
  {/if}

  {#if actionError}
    <span class="sync-hint error" role="alert">{actionError}</span>
  {/if}
</div>

<style>
  .sync-status-wrap {
    position: relative;
    display: inline-flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-1);
    max-width: 100%;
    font-size: var(--text-xs);
  }

  .sync-status {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    min-height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) solid transparent;
    border-radius: var(--radius-control);
    background: var(--color-surface-muted);
    color: var(--color-text-muted);
    font: inherit;
    cursor: default;
  }

  .sync-status[data-tone='ok'] {
    color: var(--color-success);
  }

  .sync-status[data-tone='busy'] {
    color: var(--color-accent);
  }

  .sync-status[data-tone='offline'] {
    color: var(--color-warning);
  }

  .sync-status[data-tone='danger'] {
    background: var(--color-danger-soft, var(--color-surface-muted));
    color: var(--color-danger);
  }

  .sync-status[aria-disabled='false'] {
    cursor: pointer;
  }

  .sync-status[aria-disabled='false']:hover,
  .sync-status[aria-disabled='false']:focus-visible {
    border-color: currentColor;
  }

  .sync-status:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .sync-icon {
    display: inline-flex;
    width: 1em;
    height: 1em;
    flex: none;
  }

  .sync-icon svg {
    width: 100%;
    height: 100%;
  }

  .sync-icon.spin svg {
    animation: sync-spin 900ms linear infinite;
  }

  .sync-label {
    white-space: nowrap;
  }

  .sync-count {
    min-width: 1.5em;
    padding: 0 var(--space-1);
    border-radius: var(--radius-control);
    background: var(--color-accent-soft);
    color: var(--color-accent);
    font-variant-numeric: tabular-nums;
    text-align: center;
  }

  /* Hover/focus card with pending count + last sync time. */
  .sync-tooltip {
    position: absolute;
    bottom: calc(100% + var(--space-1));
    left: 0;
    z-index: 20;
    display: none;
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface, var(--bg-card));
    color: var(--color-text);
    white-space: normal;
    width: min(280px, 85vw);
    box-shadow: var(--shadow-popover, 0 4px 12px rgb(0 0 0 / 12%));
    pointer-events: none;
  }

  .sync-status:hover .sync-tooltip,
  .sync-status:focus-visible .sync-tooltip {
    display: block;
  }

  .sync-hint {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1);
    max-width: 280px;
    color: var(--color-text-muted);
    line-height: 1.4;
  }

  .sync-hint.error {
    color: var(--color-danger);
  }

  .sync-reason {
    overflow: hidden;
    max-width: 220px;
    text-overflow: ellipsis;
    white-space: nowrap;
    opacity: 0.85;
  }

  .sync-retry {
    min-height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }

  .sync-retry:hover:not(:disabled) {
    background: var(--color-surface-muted);
  }

  .sync-retry:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .sync-live-region {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }

  @keyframes sync-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .sync-icon.spin svg {
      animation: none;
    }
  }
</style>
