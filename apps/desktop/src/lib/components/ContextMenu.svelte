<script lang="ts">
  // Context menu (N22).
  //
  // A dumb, token-styled popup positioned at the cursor. All item decisions and
  // keyboard stepping live in `features/explorer/contextMenu.ts`; this component
  // only renders the rows, tracks the active row for hover/keyboard, closes on
  // Escape or an outside press, and reports the chosen action to its host.
  import { onMount, tick } from 'svelte';

  import {
    menuKeyAction,
    nextEnabledIndex,
    type ContextActionId,
    type ContextMenuItem,
  } from '../features/explorer/contextMenu';

  interface Props {
    x: number;
    y: number;
    items: ContextMenuItem[];
    onaction: (id: ContextActionId) => void;
    onclose: () => void;
  }

  let { x, y, items, onaction, onclose }: Props = $props();

  /** Approximate popup size, used only to keep it inside the viewport. */
  const ESTIMATED_WIDTH = 180;
  const ESTIMATED_HEIGHT = 200;

  let menuEl = $state<HTMLDivElement | null>(null);
  let activeIndex = $state(-1);

  const left = $derived(
    typeof window === 'undefined'
      ? x
      : Math.max(4, Math.min(x, window.innerWidth - ESTIMATED_WIDTH)),
  );
  const top = $derived(
    typeof window === 'undefined'
      ? y
      : Math.max(4, Math.min(y, window.innerHeight - ESTIMATED_HEIGHT)),
  );

  onMount(() => {
    activeIndex = nextEnabledIndex(items, -1, 1);
    void tick().then(() => menuEl?.focus());

    const onPointerDown = (event: PointerEvent): void => {
      if (menuEl && !menuEl.contains(event.target as Node)) {
        onclose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  });

  function handleKeydown(event: KeyboardEvent): void {
    const action = menuKeyAction(event.key);
    if (action === 'next') {
      event.preventDefault();
      activeIndex = nextEnabledIndex(items, activeIndex, 1);
    } else if (action === 'prev') {
      event.preventDefault();
      activeIndex = nextEnabledIndex(items, activeIndex, -1);
    } else if (action === 'activate') {
      event.preventDefault();
      activate();
    } else if (action === 'close') {
      event.preventDefault();
      onclose();
    }
  }

  function activate(): void {
    const item = items[activeIndex];
    if (item && !item.disabled) {
      onaction(item.id);
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  class="context-menu"
  role="menu"
  aria-label="操作菜单"
  tabindex="-1"
  bind:this={menuEl}
  style:left="{left}px"
  style:top="{top}px"
  onkeydown={handleKeydown}
  oncontextmenu={(event) => event.preventDefault()}
>
  {#each items as item, index (item.id)}
    <button
      type="button"
      role="menuitem"
      class="menu-item"
      class:active={index === activeIndex}
      class:danger={item.danger}
      disabled={item.disabled}
      onmouseenter={() => (activeIndex = index)}
      onclick={() => {
        if (!item.disabled) onaction(item.id);
      }}
    >
      <span class="label">{item.label}</span>
      {#if item.shortcut}
        <span class="shortcut" aria-hidden="true">{item.shortcut}</span>
      {/if}
    </button>
  {/each}
</div>

<style>
  .context-menu {
    position: fixed;
    z-index: var(--z-overlay, 100);
    display: flex;
    flex-direction: column;
    min-width: 160px;
    padding: var(--space-1);
    border: var(--border-width) solid var(--color-border-strong);
    border-radius: var(--radius-card);
    background: var(--color-surface);
    box-shadow: var(--shadow-md);
    outline: none;
  }

  .menu-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    width: 100%;
    padding: var(--space-1) var(--space-2);
    border: 0;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    text-align: left;
    cursor: pointer;
  }

  .menu-item.active:not(:disabled) {
    background: var(--color-accent-soft);
  }

  .menu-item:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring);
    outline-offset: calc(-1 * var(--focus-ring-width, 2px));
  }

  .menu-item.danger {
    color: var(--color-danger, #c0392b);
  }

  .menu-item:disabled {
    color: var(--color-text-subtle);
    cursor: not-allowed;
  }

  .label {
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .shortcut {
    flex: none;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
</style>
