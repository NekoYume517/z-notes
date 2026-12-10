<script lang="ts">
  /**
   * In-app export / import dialog (N82).
   *
   * The Tauri dialog plugin is not registered in this build (its `init()` lives
   * in `lib.rs`, outside this node's write scope), so the destination / source
   * directory is entered as a path here rather than picked from the native
   * folder chooser. The field is fully functional: the value is passed verbatim
   * to `export_tree_zip_or_dir` / `import_tree`.
   *
   * The dialog owns no transfer logic of its own — it mirrors the pure
   * {@link TransferController} state and dispatches start / cancel. Status is
   * the same `role="status"` line the shell notice bar uses, and the visuals
   * are built from the shared design tokens, so it reads as part of the app.
   */
  import {
    TransferController,
    progressFraction,
    transferMessage,
    initialTransferState,
    type TransferKind,
    type TransferState,
  } from './transfer';
  import { createTransferIo } from './index';

  interface Props {
    kind: TransferKind;
    dbPath: string;
    /** Pre-filled directory (e.g. a suggested export folder). */
    defaultPath?: string;
    /** Called after a successful import so the shell refreshes tree + list. */
    onimported?: () => void | Promise<void>;
    /** Dismiss request (close button / backdrop). Ignored while running. */
    onclose: () => void;
  }

  let { kind, dbPath, defaultPath, onimported, onclose }: Props = $props();

  // `kind` and `defaultPath` are fixed for the life of the dialog (the shell
  // remounts a fresh instance on each open), so the initial values are captured
  // once rather than tracked. Only the transfer snapshot is reactive.
  // svelte-ignore state_referenced_locally
  let target = $state(defaultPath ?? '');
  // svelte-ignore state_referenced_locally
  let transferState = $state<TransferState>(initialTransferState(kind));
  let inputError = $state<string | null>(null);

  // svelte-ignore state_referenced_locally
  const controller = new TransferController(kind, createTransferIo(), (next) => {
    transferState = next;
  });

  const title = $derived(kind === 'export' ? '导出笔记库' : '导入 Markdown 目录');
  const startLabel = $derived(kind === 'export' ? '开始导出' : '开始导入');
  const pathLabel = $derived(kind === 'export' ? '目标目录' : '源目录');
  const pathPlaceholder = $derived(
    kind === 'export' ? '例如 D:\\Backups\\znotes-export' : '例如 D:\\Backups\\znotes-export',
  );

  const running = $derived(transferState.status === 'running');
  const finished = $derived(
    transferState.status === 'done' ||
      transferState.status === 'cancelled' ||
      transferState.status === 'error',
  );
  const fraction = $derived(progressFraction(transferState));
  const percent = $derived(Math.round(fraction * 100));
  const statusText = $derived(transferMessage(transferState));

  async function start(): Promise<void> {
    const trimmed = target.trim();
    if (!trimmed) {
      inputError = kind === 'export' ? '请先填写目标目录。' : '请先填写要导入的目录。';
      return;
    }
    inputError = null;
    const final = await controller.run(dbPath, trimmed);
    if (kind === 'import' && final.status === 'done') {
      try {
        await onimported?.();
      } catch {
        // A failed refresh must not mask the completed import statistics.
      }
    }
  }

  async function stop(): Promise<void> {
    await controller.cancel();
  }

  function requestClose(): void {
    // A running transfer must be cancelled first; closing would orphan it.
    if (running) {
      void controller.cancel().then(() => onclose());
      return;
    }
    onclose();
  }

  function handleBackdrop(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
      requestClose();
    }
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      requestClose();
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="transfer-backdrop" role="presentation" onclick={handleBackdrop}>
  <div
    class="transfer-dialog"
    role="dialog"
    aria-modal="true"
    aria-label={title}
    data-kind={kind}
    data-status={transferState.status}
  >
    <header class="transfer-header">
      <h2 class="transfer-title">{title}</h2>
      <button type="button" class="transfer-close" aria-label="关闭" onclick={requestClose}>
        ×
      </button>
    </header>

    <div class="transfer-body">
      <label class="transfer-field">
        <span>{pathLabel}</span>
        <input
          type="text"
          class="transfer-path"
          bind:value={target}
          placeholder={pathPlaceholder}
          disabled={running || transferState.status === 'done'}
          aria-invalid={inputError !== null}
          oninput={() => (inputError = null)}
        />
      </label>
      {#if inputError}
        <p class="transfer-field-error" role="alert">{inputError}</p>
      {/if}

      <p
        class="transfer-status"
        data-status={transferState.status}
        role="status"
        aria-live="polite"
      >
        {statusText}
      </p>

      {#if running}
        <div
          class="transfer-progress"
          role="progressbar"
          aria-valuemin="0"
          aria-valuemax="100"
          aria-valuenow={percent}
          aria-label="传输进度"
        >
          <div class="transfer-progress-bar" style:width="{percent}%"></div>
        </div>
      {/if}
    </div>

    <footer class="transfer-actions">
      {#if running}
        <button type="button" class="transfer-button" onclick={() => void stop()}>取消</button>
      {:else if finished}
        <button type="button" class="transfer-button" onclick={() => void start()}>
          {kind === 'export' ? '重新导出' : '重新导入'}
        </button>
        <button type="button" class="transfer-button primary" onclick={requestClose}>关闭</button>
      {:else}
        <button type="button" class="transfer-button" onclick={requestClose}>取消</button>
        <button type="button" class="transfer-button primary" onclick={() => void start()}>
          {startLabel}
        </button>
      {/if}
    </footer>
  </div>
</div>

<style>
  .transfer-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 1000);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-4, 16px);
    background: rgb(0 0 0 / 45%);
  }

  .transfer-dialog {
    display: flex;
    width: min(520px, 100%);
    flex-direction: column;
    overflow: hidden;
    border: var(--border-width, 1px) solid var(--color-border-strong, #3a3a40);
    border-radius: var(--radius-card, 10px);
    background: var(--color-surface, #161618);
    box-shadow: var(--shadow-md, 0 8px 24px rgb(0 0 0 / 45%));
    color: var(--color-text, #e6e6e8);
    font-family: var(--font-sans, system-ui, sans-serif);
  }

  .transfer-header {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2, 8px);
    padding: var(--space-3, 12px) var(--space-4, 16px);
    border-bottom: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
  }

  .transfer-title {
    margin: 0;
    font-size: var(--text-md, 14px);
    font-weight: var(--weight-semibold, 600);
  }

  .transfer-close {
    flex: none;
    min-width: var(--control-height-sm, 24px);
    height: var(--control-height-sm, 24px);
    border-radius: var(--radius-control, 6px);
    color: var(--color-text-muted, #8a8a90);
    font-size: var(--text-md, 14px);
    line-height: 1;
  }

  .transfer-close:hover {
    background: var(--color-surface-muted, #1b1b1f);
    color: var(--color-text, #e6e6e8);
  }

  .transfer-close:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring, #3b82f6);
    outline-offset: var(--focus-ring-offset, 2px);
  }

  .transfer-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-2, 8px);
    padding: var(--space-4, 16px);
  }

  .transfer-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1, 4px);
    color: var(--color-text-muted, #8a8a90);
    font-size: var(--text-xs, 11px);
  }

  .transfer-path {
    min-height: var(--control-height-md, 28px);
    padding: 0 var(--space-2, 8px);
    border: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    border-radius: var(--radius-control, 6px);
    background: var(--color-bg, #101012);
    color: var(--color-text, #e6e6e8);
    font-size: var(--text-sm, 12px);
  }

  .transfer-path:disabled {
    opacity: 0.6;
  }

  .transfer-path:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring, #3b82f6);
    outline-offset: var(--focus-ring-offset, 2px);
  }

  .transfer-field-error {
    margin: 0;
    color: var(--color-danger, #ef4444);
    font-size: var(--text-xs, 11px);
  }

  .transfer-status {
    margin: 0;
    color: var(--color-text-muted, #8a8a90);
    font-size: var(--text-sm, 12px);
    line-height: var(--line-normal, 1.5);
    overflow-wrap: anywhere;
  }

  .transfer-status[data-status='done'] {
    color: var(--color-success, #22c55e);
  }

  .transfer-status[data-status='error'] {
    color: var(--color-danger, #ef4444);
  }

  .transfer-progress {
    height: 6px;
    overflow: hidden;
    border-radius: var(--radius-pill, 999px);
    background: var(--color-surface-muted, #1b1b1f);
  }

  .transfer-progress-bar {
    height: 100%;
    border-radius: inherit;
    background: var(--color-accent, #3b82f6);
    transition: width var(--duration-base, 160ms) var(--ease-standard, ease);
  }

  .transfer-actions {
    display: flex;
    flex: none;
    justify-content: flex-end;
    gap: var(--space-2, 8px);
    padding: var(--space-3, 12px) var(--space-4, 16px);
    border-top: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    background: var(--color-surface-muted, #1b1b1f);
  }

  .transfer-button {
    min-height: var(--control-height-md, 28px);
    padding: 0 var(--space-3, 12px);
    border: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    border-radius: var(--radius-control, 6px);
    background: var(--color-surface, #161618);
    color: var(--color-text, #e6e6e8);
    font-size: var(--text-sm, 12px);
    cursor: pointer;
  }

  .transfer-button:hover {
    background: var(--color-surface-muted, #1b1b1f);
  }

  .transfer-button.primary {
    border-color: var(--color-accent, #3b82f6);
    background: var(--color-accent-soft, rgb(59 130 246 / 16%));
    color: var(--color-accent, #3b82f6);
  }

  .transfer-button:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring, #3b82f6);
    outline-offset: var(--focus-ring-offset, 2px);
  }
</style>
