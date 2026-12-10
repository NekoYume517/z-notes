<script lang="ts">
  // Controlled in-app prompt dialog (N62).
  //
  // Replaces `window.prompt`, which in a desktop webview shows a native OS box
  // ("localhost:1420 显示") outside the design system. The caller renders this
  // while a request is open and receives the value through `onconfirm`, or
  // `oncancel` for Escape / backdrop / the cancel button. Everything purely
  // logical (defaults, validation, key mapping) lives in `promptDialog.ts`.
  //
  // Behaviour: focus enters the field and selects the prefill on open; Enter
  // confirms; Escape cancels; confirm is disabled while the value is empty;
  // Tab is trapped inside the panel; focus returns to the trigger on close.
  import { onMount } from 'svelte';

  import {
    isPromptSubmittable,
    promptKeyAction,
    type ResolvedPromptConfig,
  } from './promptDialog';

  interface Props {
    config: ResolvedPromptConfig;
    onconfirm: (value: string) => void;
    oncancel: () => void;
  }

  let { config, onconfirm, oncancel }: Props = $props();

  const dialogId = $props.id();
  const titleId = `${dialogId}-title`;
  const fieldId = `${dialogId}-field`;
  const hintId = `${dialogId}-hint`;

  // The host mounts a fresh Dialog per request, so the prefill is meant to be
  // read once; later config changes do not rewrite what the user is typing.
  // svelte-ignore state_referenced_locally
  let value = $state(config.initialValue);
  let field = $state<HTMLInputElement | HTMLSelectElement | null>(null);
  let panel = $state<HTMLDivElement | null>(null);

  const submittable = $derived(isPromptSubmittable(config, value));

  onMount(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    field?.focus();
    if (field instanceof HTMLInputElement) {
      field.select();
    }
    return () => {
      // The row/button that opened the prompt can be gone (renamed notes are
      // re-sorted); only restore focus when the trigger still exists.
      if (previous?.isConnected) {
        previous.focus();
      }
    };
  });

  function submit(): void {
    if (!submittable) {
      return;
    }
    onconfirm(value);
  }

  function focusables(): HTMLElement[] {
    if (!panel) {
      return [];
    }
    return Array.from(
      panel.querySelectorAll<HTMLElement>(
        'input, select, textarea, button, [href], [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => !element.hasAttribute('disabled'));
  }

  function trapFocus(event: KeyboardEvent): void {
    const items = focusables();
    if (items.length === 0) {
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    }
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.isComposing) {
      return;
    }
    const action = promptKeyAction(event.key);
    if (action === 'cancel') {
      event.preventDefault();
      oncancel();
      return;
    }
    if (action === 'confirm') {
      // Native controls know Enter better than we do: a focused button
      // activates itself, and on a select Enter may be choosing an option in
      // an open popup — the form's implicit submission covers the closed case.
      if (
        event.target instanceof HTMLButtonElement ||
        event.target instanceof HTMLSelectElement
      ) {
        return;
      }
      event.preventDefault();
      submit();
      return;
    }
    if (event.key === 'Tab') {
      trapFocus(event);
    }
  }

  function handleBackdrop(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
      oncancel();
    }
  }

  function handleSubmit(event: SubmitEvent): void {
    event.preventDefault();
    submit();
  }
</script>

<div class="dialog-layer" role="presentation" onclick={handleBackdrop}>
  <div class="dialog-scrim" aria-hidden="true"></div>
  <div
    class="dialog"
    role="dialog"
    aria-modal="true"
    aria-labelledby={titleId}
    aria-describedby={config.hint ? hintId : undefined}
    tabindex="-1"
    bind:this={panel}
    onkeydown={handleKeydown}
  >
    <form class="dialog-form" onsubmit={handleSubmit}>
      <h2 class="dialog-title" id={titleId}>{config.title}</h2>

      {#if config.label}
        <label class="dialog-label" for={fieldId}>{config.label}</label>
      {/if}

      {#if config.control === 'select'}
        <select id={fieldId} class="dialog-field" bind:this={field} bind:value>
          {#each config.options ?? [] as option (option.value)}
            <option value={option.value}>{option.label}</option>
          {/each}
        </select>
      {:else}
        <input
          id={fieldId}
          class="dialog-field"
          type="text"
          bind:this={field}
          bind:value
          autocomplete="off"
          spellcheck="false"
          placeholder={config.placeholder ?? undefined}
        />
      {/if}

      {#if config.hint}
        <p class="dialog-hint" id={hintId}>{config.hint}</p>
      {/if}

      <div class="dialog-actions">
        <button type="button" class="dialog-button" onclick={() => oncancel()}>
          {config.cancelLabel}
        </button>
        <button type="submit" class="dialog-button dialog-button--primary" disabled={!submittable}>
          {config.confirmLabel}
        </button>
      </div>
    </form>
  </div>
</div>

<style>
  .dialog-layer {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 1000);
    display: grid;
    place-items: center;
    padding: var(--space-4, 16px);
  }

  .dialog-scrim {
    position: absolute;
    inset: 0;
    background: var(--glass-bg);
    -webkit-backdrop-filter: blur(var(--glass-blur));
    backdrop-filter: blur(var(--glass-blur));
    /* Purely decorative: clicks fall through to the layer, which cancels. */
    pointer-events: none;
  }

  .dialog {
    position: relative;
    width: min(400px, 100%);
    border: var(--border-width, 1px) solid var(--color-border-strong);
    border-radius: var(--radius-card, 10px);
    background: var(--color-surface);
    box-shadow: var(--shadow-md);
    color: var(--color-text);
    font-family: var(--font-sans);
    animation: dialog-in var(--duration-base, 160ms) var(--ease-standard);
  }

  @keyframes dialog-in {
    from {
      opacity: 0;
      transform: translateY(-4px) scale(0.99);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .dialog {
      animation: none;
    }
  }

  @media (prefers-reduced-transparency: reduce) {
    .dialog-scrim {
      background: var(--color-bg);
      opacity: 0.8;
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }

  .dialog-form {
    display: flex;
    flex-direction: column;
    gap: var(--space-2, 8px);
    padding: var(--space-4, 16px);
  }

  .dialog-title {
    margin: 0;
    padding-right: var(--space-5, 24px);
    font-size: var(--text-lg, 16px);
    font-weight: var(--weight-semibold, 600);
    line-height: var(--line-tight, 1.2);
    color: var(--color-text);
  }

  .dialog-label {
    color: var(--color-text-muted);
    font-size: var(--text-label, 12px);
    line-height: var(--line-normal, 1.5);
  }

  .dialog-field {
    width: 100%;
    box-sizing: border-box;
    height: var(--control-height-md, 32px);
    padding: 0 var(--space-2, 8px);
    border: var(--border-width, 1px) solid var(--color-border-strong);
    border-radius: var(--radius-control, 6px);
    background: var(--color-surface-muted);
    color: var(--color-text);
    font-family: inherit;
    font-size: var(--text-md, 14px);
  }

  .dialog-field:focus-visible {
    border-color: var(--color-accent);
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset, 2px);
  }

  .dialog-hint {
    margin: 0;
    color: var(--color-text-muted);
    font-size: var(--text-xs, 11px);
    line-height: var(--line-normal, 1.5);
  }

  .dialog-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-2, 8px);
    margin-top: var(--space-2, 8px);
  }

  .dialog-button {
    height: var(--control-height-md, 32px);
    padding: 0 var(--space-3, 12px);
    border: var(--border-width, 1px) solid var(--color-border-strong);
    border-radius: var(--radius-control, 6px);
    background: var(--color-surface);
    color: var(--color-text);
    font-family: inherit;
    font-size: var(--text-sm, 12px);
    cursor: pointer;
  }

  .dialog-button:hover {
    background: var(--color-surface-muted);
  }

  .dialog-button:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset, 2px);
  }

  .dialog-button--primary {
    border-color: var(--color-accent);
    background: var(--color-accent);
    color: var(--color-accent-contrast);
    font-weight: var(--weight-medium, 500);
  }

  .dialog-button--primary:hover {
    border-color: var(--color-accent-hover);
    background: var(--color-accent-hover);
  }

  .dialog-button--primary:disabled {
    border-color: var(--color-border);
    background: var(--color-surface-muted);
    color: var(--color-text-subtle);
    cursor: not-allowed;
  }
</style>
