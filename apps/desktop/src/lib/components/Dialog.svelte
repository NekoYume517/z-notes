<script lang="ts">
  // Controlled in-app prompt dialog (N62).
  //
  // Replaces `window.prompt`, which in a desktop webview shows a native OS box
  // ("localhost:1420 显示") outside the design system. The caller renders this
  // while a request is open and receives the values through `onconfirm`, or
  // `oncancel` for Escape / backdrop / the cancel button. Everything purely
  // logical (defaults, validation, key mapping) lives in `promptDialog.ts`.
  //
  // Behaviour: focus enters the first control and selects the prefill on open;
  // Enter confirms; Escape cancels (also when focus has left the panel);
  // confirm is disabled while a required value is empty; Tab is trapped inside
  // the panel; focus returns to the trigger on close.
  //
  // IME: WebKit can end a composition and report the very next Enter with
  // `isComposing === false`, which would commit bare pinyin. The component
  // therefore tracks `compositionstart` / `compositionend`, ignores Enter for a
  // short grace period after composition ends, honours the legacy keyCode 229
  // signal, and re-checks the composition state inside `submit()`.
  import { onMount } from 'svelte';

  import {
    isHexColor,
    isPromptValuesSubmittable,
    promptKeyAction,
    type ResolvedPromptConfig,
  } from './promptDialog';

  interface Props {
    config: ResolvedPromptConfig;
    /** Primary value plus one entry per `config.fields`, in order. */
    onconfirm: (value: string, extra: string[]) => void;
    oncancel: () => void;
  }

  let { config, onconfirm, oncancel }: Props = $props();

  const dialogId = $props.id();
  const titleId = `${dialogId}-title`;
  const fieldId = `${dialogId}-field`;
  const labelId = `${dialogId}-label`;
  const hintId = `${dialogId}-hint`;

  /** How long after `compositionend` an Enter still belongs to the IME. */
  const COMPOSITION_GRACE_MS = 50;

  // The host mounts a fresh Dialog per request, so the prefill is meant to be
  // read once; later config changes do not rewrite what the user is typing.
  // svelte-ignore state_referenced_locally
  let values = $state<string[]>([
    config.initialValue,
    ...config.fields.map((field) => field.initialValue),
  ]);
  let composing = $state(false);
  let ignoreEnterUntil = 0;
  let pressStartedOnLayer = false;

  let panel = $state<HTMLDivElement | null>(null);
  /** Focus targets in DOM order: primary control, extra fields, actions. */
  let controls = $state<(HTMLInputElement | HTMLSelectElement | HTMLButtonElement | null)[]>([]);

  const submittable = $derived(isPromptValuesSubmittable(config, values));

  /**
   * Value shown in the custom-colour picker. A palette colour selected through
   * a swatch also lands here (so the picker tracks the current choice); the
   * picker itself is only *marked* selected for colours outside the palette.
   */
  const customColor = $derived(isHexColor(values[0]) ? values[0] : '#000000');

  /** True when the current value came from the custom picker, not the palette. */
  const customSelected = $derived(
    values[0] !== '' && !(config.swatches ?? []).includes(values[0]),
  );

  function compositionGraceActive(): boolean {
    return composing || Date.now() < ignoreEnterUntil;
  }

  function extraFieldId(index: number): string {
    return `${fieldId}-${index + 1}`;
  }

  function pickPrimary(next: string): void {
    values[0] = next;
  }

  onMount(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first = controls[0];
    first?.focus();
    if (first instanceof HTMLInputElement) {
      first.select();
    }
    // Escape must work even when focus is not inside the panel (the panel
    // itself can hold focus, or a click may have moved it); register only for
    // the lifetime of the dialog and let the panel handler win when it ran.
    const onDocumentKeydown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return;
      }
      if (promptKeyAction(event.key) !== 'cancel') {
        return;
      }
      event.preventDefault();
      oncancel();
    };
    document.addEventListener('keydown', onDocumentKeydown);
    return () => {
      document.removeEventListener('keydown', onDocumentKeydown);
      // The row/button that opened the prompt can be gone (renamed notes are
      // re-sorted); only restore focus when the trigger still exists.
      if (previous?.isConnected) {
        previous.focus();
      }
    };
  });

  function submit(): void {
    // A form submit (implicit Enter or the button) can still land while the
    // IME is deciding; never commit the draft pinyin.
    if (compositionGraceActive() || !submittable) {
      return;
    }
    onconfirm(values[0], values.slice(1));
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
    // The panel itself has tabindex="-1" and takes focus when the user clicks
    // empty space inside it. Treat that as both ends so Tab cannot escape to
    // the page behind the dialog.
    const atStart = active === first || active === panel;
    const atEnd = active === last || active === panel;
    if (!event.shiftKey && atEnd) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && atStart) {
      event.preventDefault();
      last.focus();
    }
  }

  function handleKeydown(event: KeyboardEvent): void {
    // keyCode 229 is the legacy IME signal: the key belongs to the input
    // method even when `isComposing` is missing or stale.
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    const action = promptKeyAction(event.key);
    if (action === 'cancel') {
      event.preventDefault();
      oncancel();
      return;
    }
    if (action === 'confirm') {
      if (compositionGraceActive()) {
        // Keep Enter from reaching the form's implicit submission below.
        event.preventDefault();
        return;
      }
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

  function handleCompositionStart(): void {
    composing = true;
  }

  function handleCompositionEnd(): void {
    composing = false;
    ignoreEnterUntil = Date.now() + COMPOSITION_GRACE_MS;
  }

  function handleLayerPointerDown(event: PointerEvent): void {
    // Only a press that starts on the backdrop may dismiss. A drag that starts
    // inside the panel (selecting text) and ends on the backdrop keeps the
    // draft; requiring both ends makes that decision.
    pressStartedOnLayer = event.target === event.currentTarget;
  }

  function handleLayerPointerUp(event: PointerEvent): void {
    const releasedOnLayer = event.target === event.currentTarget;
    const pressedOnLayer = pressStartedOnLayer;
    pressStartedOnLayer = false;
    if (pressedOnLayer && releasedOnLayer) {
      oncancel();
    }
  }

  function handleSubmit(event: SubmitEvent): void {
    event.preventDefault();
    submit();
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="dialog-layer"
  role="presentation"
  onpointerdown={handleLayerPointerDown}
  onpointerup={handleLayerPointerUp}
>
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
    oncompositionstart={handleCompositionStart}
    oncompositionend={handleCompositionEnd}
  >
    <form class="dialog-form" onsubmit={handleSubmit}>
      <h2 class="dialog-title" id={titleId}>{config.title}</h2>

      {#if config.control === 'swatch'}
        {#if config.label}
          <span class="dialog-label" id={labelId}>{config.label}</span>
        {/if}
        <div
          class="dialog-swatches"
          role="group"
          aria-labelledby={config.label ? labelId : undefined}
          aria-label={config.label ? undefined : '颜色'}
        >
          <button
            type="button"
            class="dialog-swatch dialog-swatch--none"
            class:selected={values[0] === ''}
            aria-pressed={values[0] === ''}
            aria-label="无颜色"
            title="无颜色"
            bind:this={controls[0]}
            onclick={() => pickPrimary('')}
          ></button>
          {#each config.swatches ?? [] as swatch (swatch)}
            <button
              type="button"
              class="dialog-swatch"
              class:selected={values[0] === swatch}
              style:background={swatch}
              aria-pressed={values[0] === swatch}
              aria-label={swatch}
              title={swatch}
              onclick={() => pickPrimary(swatch)}
            ></button>
          {/each}
          <label
            class="dialog-custom"
            class:selected={customSelected}
            title="自定义颜色"
          >
            <input
              type="color"
              class="dialog-color"
              value={customColor}
              aria-label="自定义颜色"
              oninput={(event) => pickPrimary(event.currentTarget.value)}
            />
            <span class="dialog-custom-label">自定义</span>
          </label>
        </div>
      {:else if config.control === 'select'}
        {#if config.label}
          <label class="dialog-label" for={fieldId}>{config.label}</label>
        {/if}
        <select id={fieldId} class="dialog-field" bind:this={controls[0]} bind:value={values[0]}>
          {#each config.options ?? [] as option (option.value)}
            <option value={option.value}>{option.label}</option>
          {/each}
        </select>
      {:else}
        {#if config.label}
          <label class="dialog-label" for={fieldId}>{config.label}</label>
        {/if}
        <input
          id={fieldId}
          class="dialog-field"
          type="text"
          bind:this={controls[0]}
          bind:value={values[0]}
          autocomplete="off"
          spellcheck="false"
          placeholder={config.placeholder ?? undefined}
        />
      {/if}

      {#each config.fields as extra, index (index)}
        <label class="dialog-label" for={extraFieldId(index)}>{extra.label}</label>
        <input
          id={extraFieldId(index)}
          class="dialog-field"
          type="text"
          bind:this={controls[index + 1]}
          bind:value={values[index + 1]}
          autocomplete="off"
          spellcheck="false"
          placeholder={extra.placeholder ?? undefined}
        />
      {/each}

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
    /* Purely decorative: pointer presses fall through to the layer, which
       dismisses only when they both start and end there. */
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

  .dialog-swatches {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2, 8px);
  }

  .dialog-swatch {
    width: 24px;
    height: 24px;
    padding: 0;
    border: var(--border-width, 1px) solid var(--color-border-strong);
    border-radius: var(--radius-pill, 999px);
    background: var(--color-surface);
    cursor: pointer;
  }

  .dialog-swatch--none {
    /* Diagonal slash marks "no colour" without inventing a colour value. */
    background: linear-gradient(
      to top right,
      transparent calc(50% - 1px),
      var(--color-text-subtle) calc(50% - 1px),
      var(--color-text-subtle) calc(50% + 1px),
      transparent calc(50% + 1px)
    );
  }

  .dialog-swatch.selected {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset, 2px);
  }

  .dialog-custom {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1, 4px);
    height: 24px;
    padding: 0 var(--space-1, 4px);
    border: var(--border-width, 1px) solid var(--color-border-strong);
    border-radius: var(--radius-pill, 999px);
    background: var(--color-surface);
    color: var(--color-text-muted);
    font-size: var(--text-xs, 11px);
    cursor: pointer;
  }

  .dialog-custom.selected {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset, 2px);
  }

  .dialog-color {
    width: 18px;
    height: 18px;
    padding: 0;
    border: 0;
    background: transparent;
    cursor: pointer;
  }

  .dialog-color:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset, 2px);
  }

  .dialog-custom-label {
    white-space: nowrap;
  }

  .dialog-swatch:focus-visible {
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
