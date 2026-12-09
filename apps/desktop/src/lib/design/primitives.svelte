<script lang="ts">
  import type { Snippet } from 'svelte';

  type PrimitiveKind = 'button' | 'input' | 'textarea';
  type ButtonVariant = 'primary' | 'secondary' | 'ghost';
  type ControlSize = 'sm' | 'md';

  interface Props {
    /** Native element to render. */
    as?: PrimitiveKind;
    /** Visual weight for buttons; ignored by inputs. */
    variant?: ButtonVariant;
    /** Control height presets on the 8pt grid. */
    size?: ControlSize;
    /** Native input type, or button type. */
    type?: string;
    /** Bindable value for inputs and textareas. */
    value?: string;
    /** Placeholder, also used as the button label when no children exist. */
    placeholder?: string;
    disabled?: boolean;
    readonly?: boolean;
    ariaLabel?: string;
    onclick?: (event: MouseEvent) => void;
    oninput?: (event: Event) => void;
    children?: Snippet;
  }

  let {
    as = 'button',
    variant = 'secondary',
    size = 'md',
    type = as === 'input' ? 'text' : undefined,
    value = $bindable(''),
    placeholder = '',
    disabled = false,
    readonly = false,
    ariaLabel,
    onclick,
    oninput,
    children,
  }: Props = $props();
</script>

{#if as === 'input'}
  <input
    class="zn-control zn-input"
    class:zn-control--sm={size === 'sm'}
    {type}
    bind:value
    {placeholder}
    {disabled}
    {readonly}
    aria-label={ariaLabel}
    {oninput}
  />
{:else if as === 'textarea'}
  <textarea
    class="zn-control zn-textarea"
    class:zn-control--sm={size === 'sm'}
    bind:value
    {placeholder}
    {disabled}
    {readonly}
    aria-label={ariaLabel}
    {oninput}
  ></textarea>
{:else}
  <button
    class="zn-control zn-button"
    class:zn-control--sm={size === 'sm'}
    class:zn-button--primary={variant === 'primary'}
    class:zn-button--secondary={variant === 'secondary'}
    class:zn-button--ghost={variant === 'ghost'}
    type={(type ?? 'button') as 'button' | 'submit' | 'reset'}
    {disabled}
    aria-label={ariaLabel}
    {onclick}
  >
    {#if children}
      {@render children()}
    {:else}
      {placeholder}
    {/if}
  </button>
{/if}

<style>
  .zn-control {
    display: inline-flex;
    min-height: var(--control-height-md, 32px);
    align-items: center;
    justify-content: center;
    gap: var(--space-1, 4px);
    padding: 0 var(--space-3, 12px);
    border: 1px solid var(--color-border, #d9dde2);
    border-radius: var(--radius-sm, 6px);
    background: var(--color-surface, #ffffff);
    color: var(--color-text, #1e2126);
    font-family: var(--font-sans, system-ui, sans-serif);
    font-size: var(--text-md, 14px);
    line-height: var(--line-tight, 1.2);
    -webkit-tap-highlight-color: transparent;
    transition:
      background-color var(--duration-fast, 120ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)),
      border-color var(--duration-fast, 120ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)),
      color var(--duration-fast, 120ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1));
  }

  .zn-control--sm {
    min-height: var(--control-height-sm, 24px);
    padding: 0 var(--space-2, 8px);
    font-size: var(--text-sm, 12px);
  }

  .zn-control:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring, #1d4ed8);
    outline-offset: var(--focus-ring-offset, 2px);
  }

  .zn-control:disabled {
    cursor: default;
    opacity: 0.55;
  }

  .zn-button {
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
  }

  .zn-button--secondary:hover:not(:disabled) {
    border-color: var(--color-border-strong, #c3c9d1);
    background: var(--color-surface-muted, #eef0f3);
  }

  .zn-button--primary {
    border-color: transparent;
    background: var(--color-accent, #2563eb);
    color: var(--color-accent-contrast, #ffffff);
  }

  .zn-button--primary:hover:not(:disabled) {
    border-color: transparent;
    background: var(--color-accent-hover, #1e40af);
  }

  .zn-button--ghost {
    border-color: transparent;
    background: transparent;
    color: var(--color-text-muted, #5c636d);
  }

  .zn-button--ghost:hover:not(:disabled) {
    background: var(--color-surface-muted, #eef0f3);
    color: var(--color-text, #1e2126);
  }

  .zn-input,
  .zn-textarea {
    justify-content: flex-start;
    width: 100%;
  }

  .zn-input::placeholder,
  .zn-textarea::placeholder {
    color: var(--color-text-subtle, #6f7782);
    opacity: 1;
  }

  .zn-textarea {
    min-height: var(--space-9, 64px);
    padding: var(--space-2, 8px) var(--space-3, 12px);
    resize: vertical;
  }
</style>
