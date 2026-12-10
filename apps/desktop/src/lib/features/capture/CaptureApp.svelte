<script lang="ts">
  /**
   * Quick-capture mini window (N26).
   *
   * A standalone root component — it is mounted by the capture window's own
   * entry (`capture.html` → `main.ts`), never inside `AppShell`. It is a single
   * focused input: type, Enter to save-and-close, Shift+Enter for a new line,
   * Esc to dismiss. A successful save flashes a brief confirmation before the
   * window hides; a failure keeps the text so the user can retry.
   *
   * The window is created hidden and merely re-shown by the global shortcut, so
   * it stays warm (input ready instantly) and is told to reset via the
   * `capture-shown` event rather than being re-mounted.
   */
  import { onMount } from 'svelte';
  import { listen, type UnlistenFn } from '@tauri-apps/api/event';

  import { commands } from '../../ipc/bindings';
  import {
    beginSave,
    canSubmit,
    classifyKey,
    initialCaptureState,
    saveFailed,
    saveSucceeded,
    setText,
    type CaptureState,
  } from './captureInput';

  let capture = $state<CaptureState>(initialCaptureState());
  let inputEl = $state<HTMLTextAreaElement | null>(null);
  let hideTimer: ReturnType<typeof setTimeout> | undefined;

  function focusInput(): void {
    // Defer a frame so a freshly re-shown window has been laid out before focus.
    requestAnimationFrame(() => inputEl?.focus());
  }

  function reset(): void {
    if (hideTimer !== undefined) {
      clearTimeout(hideTimer);
      hideTimer = undefined;
    }
    capture = initialCaptureState();
    focusInput();
  }

  async function hideAndReset(): Promise<void> {
    await commands.hideCapture();
    reset();
  }

  async function submit(): Promise<void> {
    if (!canSubmit(capture)) return;
    const text = capture.text;
    capture = beginSave(capture);
    try {
      // An empty db path tells the command to use the vault already open in
      // the app, so a custom vault is respected from this second window.
      const envelope = await commands.captureNote(text, '');
      if (envelope.status === 'ok') {
        capture = saveSucceeded(capture);
        hideTimer = setTimeout(() => void hideAndReset(), 650);
      } else {
        capture = saveFailed(capture, envelope.error.message);
      }
    } catch (error) {
      capture = saveFailed(capture, error instanceof Error ? error.message : String(error));
    }
  }

  function handleKeydown(event: KeyboardEvent): void {
    const intent = classifyKey({
      key: event.key,
      shiftKey: event.shiftKey,
      isComposing: event.isComposing,
    });
    if (intent === 'cancel') {
      event.preventDefault();
      void hideAndReset();
    } else if (intent === 'save') {
      event.preventDefault();
      void submit();
    }
    // 'newline' falls through to the textarea's own Enter behaviour.
  }

  function handleInput(event: Event): void {
    const target = event.currentTarget as HTMLTextAreaElement;
    capture = setText(capture, target.value);
  }

  onMount(() => {
    focusInput();
    let unlisten: UnlistenFn | undefined;
    // The Rust side emits this whenever the shortcut summons the window.
    void listen('capture-shown', () => reset()).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
      if (hideTimer !== undefined) clearTimeout(hideTimer);
    };
  });
</script>

<div class="capture" data-status={capture.status}>
  <label class="capture-label" for="capture-input">快速捕获</label>
  <textarea
    id="capture-input"
    class="capture-input"
    bind:this={inputEl}
    value={capture.text}
    placeholder="记下一点什么…（Enter 保存，Shift+Enter 换行，Esc 取消）"
    spellcheck="false"
    readonly={capture.status === 'saving' || capture.status === 'saved'}
    oninput={handleInput}
    onkeydown={handleKeydown}
  ></textarea>

  <div class="capture-footer">
    {#if capture.status === 'saved'}
      <span class="capture-status capture-status--saved" role="status" aria-live="polite">
        已保存
      </span>
    {:else if capture.status === 'error'}
      <span class="capture-status capture-status--error" role="alert">
        {capture.error ?? '保存失败'}
      </span>
    {:else if capture.status === 'saving'}
      <span class="capture-status" role="status" aria-live="polite">保存中…</span>
    {:else}
      <span class="capture-hint">Enter 保存 · Shift+Enter 换行 · Esc 取消</span>
    {/if}
  </div>
</div>

<style>
  .capture {
    display: flex;
    height: 100vh;
    flex-direction: column;
    box-sizing: border-box;
    padding: var(--space-3, 12px);
    gap: var(--space-2, 8px);
    background: var(--color-surface, #ffffff);
    color: var(--color-text, #1a1a1a);
    font-family: var(--font-sans, system-ui, sans-serif);
    border: var(--border-width, 1px) solid var(--color-border, #d0d0d0);
    border-radius: var(--radius-card, 8px);
  }

  .capture-label {
    flex: none;
    color: var(--color-text-muted, #666);
    font-size: var(--text-xs, 12px);
    font-weight: var(--weight-semibold, 600);
    letter-spacing: 0.02em;
  }

  .capture-input {
    flex: 1 1 auto;
    min-height: 0;
    resize: none;
    box-sizing: border-box;
    width: 100%;
    padding: var(--space-2, 8px);
    border: var(--border-width, 1px) solid var(--color-border, #d0d0d0);
    border-radius: var(--radius-control, 6px);
    background: var(--color-bg, #ffffff);
    color: var(--color-text, #1a1a1a);
    font-family: inherit;
    font-size: var(--text-md, 14px);
    line-height: var(--line-normal, 1.5);
  }

  .capture-input:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring, #4a90e2);
    outline-offset: var(--focus-ring-offset, 1px);
  }

  .capture-input[readonly] {
    opacity: 0.7;
  }

  .capture-footer {
    display: flex;
    flex: none;
    align-items: center;
    min-height: 1.4em;
    font-size: var(--text-xs, 12px);
  }

  .capture-hint {
    color: var(--color-text-subtle, #999);
  }

  .capture-status {
    color: var(--color-text-muted, #666);
  }

  .capture-status--saved {
    color: var(--color-success, #2e7d32);
    font-weight: var(--weight-semibold, 600);
  }

  .capture-status--error {
    color: var(--color-danger, #c62828);
  }
</style>