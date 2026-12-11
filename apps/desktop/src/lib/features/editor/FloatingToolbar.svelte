<script lang="ts">
  /**
   * Floating selection toolbar (N95).
   *
   * Draws the inline-format buttons above a text selection. The editor owns the
   * geometry (`floatingToolbar.ts`) and the commands; this component only
   * renders and forwards clicks. `mousedown` is prevented so clicking a button
   * keeps the text selected instead of collapsing the caret.
   */
  import { ICONS } from '../../design/icon/icons';
  import { FLOATING_COMMANDS, type FloatingCommandId } from './floatingToolbar';

  interface Props {
    left: number;
    top: number;
    active: Record<string, boolean>;
    oncommand: (id: FloatingCommandId) => void;
  }

  let { left, top, active, oncommand }: Props = $props();
</script>

<div
  class="znote-floating"
  data-floating-toolbar
  role="toolbar"
  aria-label="选中文字格式"
  style:left="{left}px"
  style:top="{top}px"
>
  {#each FLOATING_COMMANDS as cmd (cmd.id)}
    <button
      type="button"
      class="znote-float-btn"
      class:pressed={active[cmd.id] === true}
      data-role={cmd.id}
      aria-label={cmd.label}
      aria-pressed={active[cmd.id] === true}
      title={cmd.label}
      onmousedown={(event) => event.preventDefault()}
      onclick={() => oncommand(cmd.id)}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        {#each ICONS[cmd.icon].paths as path}
          <path d={path} />
        {/each}
      </svg>
    </button>
  {/each}
</div>

<style>
  .znote-floating {
    position: fixed;
    z-index: 45;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    box-shadow: var(--shadow-popover, 0 6px 20px rgb(0 0 0 / 12%));
  }

  .znote-float-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--control-height-sm);
    height: var(--control-height-sm);
    padding: 0;
    border: var(--border-width) solid transparent;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text-muted);
    cursor: pointer;
    transition:
      background-color var(--duration-fast) var(--ease-standard),
      color var(--duration-fast) var(--ease-standard);
  }

  .znote-float-btn svg {
    width: var(--text-lg);
    height: var(--text-lg);
  }

  .znote-float-btn:hover {
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .znote-float-btn.pressed {
    background: var(--color-accent-soft);
    border-color: var(--color-accent);
    color: var(--color-accent);
  }

  .znote-float-btn:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .znote-float-btn[data-role='bold'] {
    font-weight: var(--weight-semibold);
  }

  .znote-float-btn[data-role='italic'] {
    font-style: italic;
  }

  .znote-float-btn[data-role='strike'] {
    text-decoration: line-through;
  }
</style>
