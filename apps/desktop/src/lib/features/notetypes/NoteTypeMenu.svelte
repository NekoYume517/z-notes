<script lang="ts">
  /**
   * Note-type switch menu (node N36).
   *
   * A dropdown of the five types. Choosing the current type closes the menu;
   * choosing a type the rules block (whiteboard without headings) does nothing;
   * choosing a lossy type (board) first opens the in-app confirmation Dialog so
   * the user sees the warning before applying it. The actual switch is delegated
   * to the caller through `onchange`, keeping this component free of IPC.
   */
  import Dialog from '../../components/Dialog.svelte';
  import { resolvePromptConfig } from '../../components/promptDialog';
  import { buildConfirmConfig } from '../explorer/confirm';

  import NoteTypeBadge from './NoteTypeBadge.svelte';
  import { NOTE_TYPE_META, NOTE_TYPE_ORDER, type NoteType } from './types';
  import {
    planSwitch,
    switchConfirmLabel,
    type SwitchBlock,
    type SwitchWarning,
  } from './switchPlan';

  interface Props {
    /** The note's current type. */
    type: NoteType;
    /** The note's blocks, used to decide whether the whiteboard is available. */
    blocks?: readonly SwitchBlock[];
    /** Called when the user picks a type (after any required confirmation). */
    onchange?: (to: NoteType, warning: SwitchWarning | null) => void;
  }

  let { type, blocks = [], onchange }: Props = $props();

  let open = $state(false);
  let pending = $state<{ to: NoteType; warning: SwitchWarning } | null>(null);

  function decisionFor(target: NoteType) {
    return planSwitch(target, type, blocks);
  }

  function choose(target: NoteType): void {
    if (target === type) {
      open = false;
      return;
    }
    const decision = decisionFor(target);
    if (!decision.allowed) {
      open = false;
      return;
    }
    if (decision.requiresConfirmation && decision.warning) {
      pending = { to: target, warning: decision.warning };
      open = false;
      return;
    }
    open = false;
    onchange?.(target, null);
  }

  function confirm(): void {
    if (pending) {
      onchange?.(pending.to, pending.warning);
    }
    pending = null;
  }

  const confirmConfig = $derived(
    pending
      ? resolvePromptConfig(
          buildConfirmConfig(pending.warning.message, switchConfirmLabel(pending.to)),
        )
      : null,
  );
</script>

<div class="note-type-menu">
  <button
    type="button"
    class="note-type-trigger"
    aria-haspopup="menu"
    aria-expanded={open}
    onclick={() => (open = !open)}
  >
    <NoteTypeBadge {type} />
    <span class="note-type-caret" aria-hidden="true">▾</span>
  </button>

  {#if open}
    <ul class="note-type-list" role="menu" aria-label="笔记类型">
      {#each NOTE_TYPE_ORDER as option (option)}
        <li role="none">
          <button
            type="button"
            role="menuitemradio"
            class="note-type-option"
            class:active={option === type}
            aria-checked={option === type}
            disabled={!decisionFor(option).allowed}
            onclick={() => choose(option)}
          >
            <span class="option-label">{NOTE_TYPE_META[option].label}</span>
            <span class="option-desc">{NOTE_TYPE_META[option].description}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>

{#if pending && confirmConfig}
  <Dialog config={confirmConfig} onconfirm={() => confirm()} oncancel={() => (pending = null)} />
{/if}

<style>
  .note-type-menu {
    position: relative;
    display: inline-block;
  }

  .note-type-trigger {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1, 4px);
    height: var(--control-height-sm, 26px);
    padding: 0 var(--space-1, 4px);
    border: var(--border-width, 1px) solid transparent;
    border-radius: var(--radius-control, 6px);
    background: transparent;
    color: var(--color-text);
    cursor: pointer;
  }

  .note-type-trigger:hover {
    border-color: var(--color-border);
    background: var(--color-surface-muted);
  }

  .note-type-trigger:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset, 2px);
  }

  .note-type-caret {
    color: var(--color-text-subtle);
    font-size: var(--text-xs, 11px);
  }

  .note-type-list {
    position: absolute;
    top: calc(100% + var(--space-1, 4px));
    right: 0;
    z-index: var(--z-popover, 20);
    min-width: 220px;
    margin: 0;
    padding: var(--space-1, 4px);
    list-style: none;
    border: var(--border-width, 1px) solid var(--color-border-strong);
    border-radius: var(--radius-card, 10px);
    background: var(--color-surface);
    box-shadow: var(--shadow-md);
  }

  .note-type-option {
    display: flex;
    flex-direction: column;
    gap: 1px;
    width: 100%;
    padding: var(--space-1, 4px) var(--space-2, 8px);
    border: 0;
    border-radius: var(--radius-control, 6px);
    background: transparent;
    color: var(--color-text);
    text-align: left;
    cursor: pointer;
  }

  .note-type-option:hover:not(:disabled) {
    background: var(--color-surface-muted);
  }

  .note-type-option.active {
    background: var(--color-surface-muted);
  }

  .note-type-option:disabled {
    color: var(--color-text-subtle);
    cursor: not-allowed;
  }

  .note-type-option:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset, 2px);
  }

  .option-label {
    font-size: var(--text-md, 14px);
    font-weight: var(--weight-medium, 500);
  }

  .option-desc {
    font-size: var(--text-xs, 11px);
    color: var(--color-text-muted);
  }
</style>
