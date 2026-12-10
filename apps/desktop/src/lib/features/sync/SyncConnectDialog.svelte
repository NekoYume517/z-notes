<script lang="ts">
  /**
   * Sync connection dialog (N83).
   *
   * The entry point the sidebar footer and the "连接同步服务器…" command open:
   * it collects a `server_url` and an account/share token, connects through
   * `sync_connect`, and can disconnect again. The token is never echoed back
   * from the backend, so the field starts blank and is cleared after a
   * successful connect.
   */
  import { onMount } from 'svelte';

  import type { SyncStatusDto } from '../../ipc/bindings';
  import { syncApi } from './syncApi';
  import { normalizeConnectInput, validateConnectInput } from './syncConnect';
  import { describeSync } from './syncStatus';

  interface Props {
    /** Close the dialog without changing the session. */
    onclose: () => void;
  }

  let { onclose }: Props = $props();

  let serverUrl = $state('');
  let token = $state('');
  let error = $state<string | null>(null);
  let busy = $state(false);
  let status = $state<SyncStatusDto | null>(null);

  const presentation = $derived(status ? describeSync(status) : null);
  const connected = $derived(
    status !== null &&
      (status.phase === 'idle' || status.phase === 'syncing' || status.phase === 'connecting'),
  );

  function message(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  async function refresh(): Promise<void> {
    try {
      status = await syncApi.status();
      if (status.server_url) serverUrl = status.server_url;
    } catch (err) {
      error = message(err);
    }
  }

  async function connect(): Promise<void> {
    if (busy) return;
    const problem = validateConnectInput(serverUrl, token);
    if (problem) {
      error = problem;
      return;
    }
    const input = normalizeConnectInput(serverUrl, token);
    busy = true;
    error = null;
    try {
      status = await syncApi.connect(input.serverUrl, input.token);
      serverUrl = input.serverUrl;
      token = '';
    } catch (err) {
      error = message(err);
    } finally {
      busy = false;
    }
  }

  async function disconnect(): Promise<void> {
    if (busy) return;
    busy = true;
    error = null;
    try {
      status = await syncApi.disconnect();
    } catch (err) {
      error = message(err);
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void refresh();
  });
</script>

<div class="sync-dialog-layer" role="presentation">
  <div class="sync-dialog-scrim" aria-hidden="true"></div>
  <div
    class="sync-dialog"
    role="dialog"
    aria-modal="true"
    aria-labelledby="sync-dialog-title"
    tabindex="-1"
    onkeydown={(event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onclose();
      }
    }}
  >
    <h2 class="sync-dialog-title" id="sync-dialog-title">连接同步服务器</h2>

    <label class="sync-field">
      <span>服务器地址</span>
      <input
        type="url"
        bind:value={serverUrl}
        placeholder="ws://127.0.0.1:8080"
        autocomplete="off"
        spellcheck="false"
        disabled={busy}
      />
    </label>

    <label class="sync-field">
      <span>访问令牌</span>
      <input
        type="password"
        bind:value={token}
        placeholder="za1.… 或分享令牌"
        autocomplete="off"
        spellcheck="false"
        disabled={busy}
      />
    </label>

    {#if status}
      <p class="sync-dialog-status" data-phase={status.phase}>
        当前状态：{presentation?.label ?? status.phase}
        {#if status.pending_ops > 0}（待传 {status.pending_ops} 条）{/if}
      </p>
    {/if}

    {#if error}
      <p class="sync-dialog-error" role="alert">{error}</p>
    {/if}
    {#if status?.last_error}
      <p class="sync-dialog-hint">{status.last_error}</p>
    {/if}

    <div class="sync-dialog-actions">
      <button type="button" class="sync-primary" disabled={busy} onclick={() => void connect()}>
        {busy ? '处理中…' : connected ? '重新连接' : '连接'}
      </button>
      {#if connected}
        <button type="button" class="sync-secondary" disabled={busy} onclick={() => void disconnect()}>
          断开
        </button>
      {/if}
      <button type="button" class="sync-secondary" disabled={busy} onclick={onclose}>取消</button>
    </div>
  </div>
</div>

<style>
  .sync-dialog-layer {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal);
    display: grid;
    place-items: center;
    padding: var(--space-4);
  }

  .sync-dialog-scrim {
    position: absolute;
    inset: 0;
    background: var(--glass-bg);
    -webkit-backdrop-filter: blur(var(--glass-blur));
    backdrop-filter: blur(var(--glass-blur));
  }

  .sync-dialog {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    width: min(420px, 100%);
    padding: var(--space-4);
    border: var(--border-width) solid var(--color-border-strong);
    border-radius: var(--radius-card);
    background: var(--color-surface);
    box-shadow: var(--shadow-md);
    color: var(--color-text);
    font-family: var(--font-sans);
  }

  .sync-dialog-title {
    margin: 0 0 var(--space-1);
    font-size: var(--text-lg);
    font-weight: var(--weight-semibold);
  }

  .sync-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }

  .sync-field input {
    min-height: var(--control-height-md);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-bg);
    color: var(--color-text);
    font-size: var(--text-sm);
  }

  .sync-field input:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .sync-dialog-status {
    margin: 0;
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }

  .sync-dialog-status[data-phase='error'] {
    color: var(--color-danger);
  }

  .sync-dialog-error {
    margin: 0;
    color: var(--color-danger);
    font-size: var(--text-sm);
  }

  .sync-dialog-hint {
    margin: 0;
    color: var(--color-text-subtle);
    font-size: var(--text-xs);
    overflow-wrap: anywhere;
  }

  .sync-dialog-actions {
    display: flex;
    gap: var(--space-2);
    margin-top: var(--space-1);
  }

  .sync-primary,
  .sync-secondary {
    min-height: var(--control-height-md);
    padding: 0 var(--space-3);
    border: var(--border-width) solid var(--color-border-strong);
    border-radius: var(--radius-control);
    font-family: inherit;
    font-size: var(--text-sm);
    cursor: pointer;
  }

  .sync-primary {
    border-color: var(--color-accent);
    background: var(--color-accent);
    color: var(--color-accent-contrast);
    font-weight: var(--weight-medium);
  }

  .sync-primary:hover:not(:disabled) {
    border-color: var(--color-accent-hover);
    background: var(--color-accent-hover);
  }

  .sync-secondary {
    background: var(--color-surface);
    color: var(--color-text);
  }

  .sync-secondary:hover:not(:disabled) {
    background: var(--color-surface-muted);
  }

  .sync-primary:disabled,
  .sync-secondary:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .sync-primary:focus-visible,
  .sync-secondary:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }
</style>
