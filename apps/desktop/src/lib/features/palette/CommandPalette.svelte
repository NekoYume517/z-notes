<script lang="ts">
  /**
   * Command palette / quick switcher (N20).
   *
   * Imported dynamically by `installPalette.ts` on first open, so this markup,
   * its CSS and its data wiring stay out of the first-screen bundle.
   *
   * Keyboard: ↑/↓ (wrapping), Home/End, Enter, Escape, Tab trapped in the
   * input. The input keeps focus and drives `aria-activedescendant`, the
   * recommended listbox pattern; the active row is also visually outlined so
   * pointer and keyboard users see the same selection.
   */
  import { onMount } from 'svelte';

  import { ICONS } from '../../design/icon/icons';
  import { SEARCH_TRUNCATION_HINT } from '../editor/large-doc';
  import type { PaletteOverlayProps } from './overlay';
  import {
    commandItems,
    highlightSegments,
    noteItems,
    stepIndex,
    type PaletteItem,
  } from './paletteLogic';
  import type { PaletteNote } from './noteSource';
  import { paletteShortcutLabel } from './shortcuts';

  let { mode, registry, recentNotes, loadNotes, onselect, onclose }: PaletteOverlayProps =
    $props();

  const paletteId = $props.id();
  const listId = `${paletteId}-list`;
  const title = $derived(mode === 'commands' ? '命令面板' : '快速切换');
  const placeholder = $derived(mode === 'commands' ? '输入命令名称…' : '搜索笔记标题…');

  let query = $state('');
  let active = $state(0);
  let notes = $state<PaletteNote[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let input = $state<HTMLInputElement | null>(null);

  const items = $derived.by(() => {
    if (mode === 'commands') {
      return commandItems(registry, query);
    }
    return noteItems(notes, query, recentNotes.ids());
  });
  const activeIndex = $derived(items.length === 0 ? -1 : Math.min(active, items.length - 1));

  $effect(() => {
    if (mode !== 'notes') {
      return;
    }
    let cancelled = false;
    loading = true;
    error = null;
    void loadNotes()
      .then((loaded) => {
        if (!cancelled) {
          notes = loaded;
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          error = reason instanceof Error ? reason.message : String(reason);
        }
      })
      .finally(() => {
        if (!cancelled) {
          loading = false;
        }
      });
    return () => {
      cancelled = true;
    };
  });

  onMount(() => {
    input?.focus();
    input?.select();
  });

  function optionId(index: number): string {
    return `${paletteId}-option-${index}`;
  }

  function reveal(index: number): void {
    if (index < 0) {
      return;
    }
    document.getElementById(optionId(index))?.scrollIntoView?.({ block: 'nearest' });
  }

  function choose(index: number): void {
    const item: PaletteItem | undefined = items[index];
    if (!item) {
      return;
    }
    onselect(item);
  }

  function handleInput(event: Event): void {
    query = (event.currentTarget as HTMLInputElement).value;
    active = 0;
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.isComposing) {
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      onclose();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = stepIndex(activeIndex, event.key === 'ArrowDown' ? 1 : -1, items.length);
      active = next;
      reveal(next);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : items.length - 1;
      active = next;
      reveal(next);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      choose(activeIndex);
      return;
    }
    if (event.key === 'Tab') {
      // Keep focus on the search field: Escape is the exit affordance.
      event.preventDefault();
    }
  }

  function handleBackdrop(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
      onclose();
    }
  }
</script>

<div class="palette-backdrop" role="presentation" onclick={handleBackdrop}>
  <div
    class="palette"
    role="dialog"
    aria-modal="true"
    aria-label={title}
    data-mode={mode}
  >
    <div class="palette-search">
      <svg
        class="palette-search-icon"
        viewBox="0 0 24 24"
        width="18"
        height="18"
        fill="none"
        stroke="currentColor"
        stroke-width="1.75"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        {#each ICONS.search.paths as d}
          <path {d} />
        {/each}
      </svg>
      <input
        bind:this={input}
        class="palette-input"
        type="text"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
        aria-label={title}
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        {placeholder}
        bind:value={query}
        oninput={handleInput}
        onkeydown={handleKeydown}
      />
      <kbd class="palette-kbd">{paletteShortcutLabel(mode)}</kbd>
    </div>

    {#if loading}
      <p class="palette-status" role="status">正在载入笔记…</p>
    {:else if error}
      <p class="palette-status palette-status--error" role="alert">{error}</p>
    {:else if items.length === 0}
      <p class="palette-status" role="status">
        {#if query.trim().length > 0}
          没有匹配结果
        {:else if mode === 'notes'}
          还没有笔记
        {:else}
          没有可用命令
        {/if}
        {#if mode === 'notes'}
          <!-- N59: an empty search must not imply "the text is absent";
               >5 MB bodies only index their first 256 KB. -->
          <span class="palette-hint">{SEARCH_TRUNCATION_HINT}</span>
        {/if}
      </p>
    {:else}
      <ul id={listId} class="palette-list" role="listbox" aria-label={title}>
        {#each items as item, index (item.id)}
          {@const segments = highlightSegments(item.title, item.positions)}
          <li
            id={optionId(index)}
            class="palette-option"
            class:active={index === activeIndex}
            role="option"
            aria-selected={index === activeIndex}
            tabindex="-1"
            onclick={() => choose(index)}
            onmouseenter={() => (active = index)}
            onkeydown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                choose(index);
              }
            }}
          >
            <span class="palette-option-icon" aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                stroke-width="1.75"
                stroke-linecap="round"
                stroke-linejoin="round"
                focusable="false"
              >
                {#each ICONS[item.icon ?? 'file'].paths as d}
                  <path {d} />
                {/each}
              </svg>
            </span>
            <span class="palette-option-copy">
              <span class="palette-option-title">
                {#each segments as segment, segmentIndex (segmentIndex)}
                  {#if segment.match}
                    <mark class="palette-match">{segment.text}</mark>
                  {:else}
                    {segment.text}
                  {/if}
                {/each}
              </span>
              <span class="palette-option-subtitle">{item.subtitle}</span>
            </span>
            {#if item.shortcut}
              <kbd class="palette-kbd">{item.shortcut}</kbd>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    <footer class="palette-hints" aria-hidden="true">
      <span>↑↓ 选择</span>
      <span>Enter 执行</span>
      <span>Esc 关闭</span>
    </footer>
  </div>
</div>

<style>
  .palette-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 1000);
    display: flex;
    justify-content: center;
    align-items: flex-start;
    padding: 12vh var(--space-4, 16px) var(--space-4, 16px);
    background: rgb(0 0 0 / 45%);
  }

  .palette {
    display: flex;
    width: min(560px, 100%);
    max-height: 60vh;
    flex-direction: column;
    overflow: hidden;
    border: var(--border-width, 1px) solid var(--color-border-strong, #3a3a40);
    border-radius: var(--radius-card, 10px);
    background: var(--color-surface, #161618);
    box-shadow: var(--shadow-md, 0 8px 24px rgb(0 0 0 / 45%));
    color: var(--color-text, #e6e6e8);
    font-family: var(--font-sans, system-ui, sans-serif);
    animation: palette-in var(--duration-base, 160ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1));
  }

  @keyframes palette-in {
    from {
      opacity: 0;
      transform: translateY(-6px) scale(0.99);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .palette {
      animation: none;
    }
  }

  .palette-search {
    display: grid;
    flex: none;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-2, 8px);
    padding: var(--space-3, 12px) var(--space-3, 12px);
    border-bottom: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
  }

  .palette-search:focus-within {
    border-bottom-color: var(--color-accent, #3b82f6);
    box-shadow: inset 0 -2px 0 var(--color-accent-soft, rgb(59 130 246 / 16%));
  }

  .palette-search-icon {
    color: var(--color-text-subtle, #5a5a60);
  }

  .palette-input {
    min-width: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--color-text, #e6e6e8);
    font-family: inherit;
    font-size: var(--text-lg, 16px);
    line-height: var(--line-tight, 1.2);
  }

  .palette-input::placeholder {
    color: var(--color-text-subtle, #5a5a60);
  }

  .palette-input:focus,
  .palette-input:focus-visible {
    outline: none;
  }

  .palette-kbd {
    padding: 1px var(--space-2, 8px);
    border: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    border-radius: var(--radius-sm, 6px);
    background: var(--color-surface-muted, #1b1b1f);
    color: var(--color-text-muted, #8a8a90);
    font-family: var(--font-mono, monospace);
    font-size: var(--text-xs, 11px);
    line-height: var(--line-normal, 1.5);
    white-space: nowrap;
  }

  .palette-list {
    margin: 0;
    padding: var(--space-1, 4px);
    overflow-y: auto;
    list-style: none;
  }

  .palette-option {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-3, 12px);
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-radius: var(--radius-control, 6px);
    color: var(--color-text, #e6e6e8);
    cursor: default;
  }

  .palette-option.active {
    background: var(--color-accent-soft, rgb(59 130 246 / 16%));
    box-shadow: inset 2px 0 0 var(--color-accent, #3b82f6);
  }

  .palette-option-icon {
    display: inline-flex;
    color: var(--color-text-muted, #8a8a90);
  }

  .palette-option.active .palette-option-icon {
    color: var(--color-accent, #3b82f6);
  }

  .palette-option-copy {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 1px;
  }

  .palette-option-title {
    overflow: hidden;
    font-size: var(--text-md, 14px);
    line-height: var(--line-tight, 1.2);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .palette-option-subtitle {
    overflow: hidden;
    color: var(--color-text-muted, #8a8a90);
    font-size: var(--text-sm, 12px);
    line-height: var(--line-tight, 1.2);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .palette-match {
    background: transparent;
    color: var(--color-accent, #3b82f6);
    font-weight: var(--weight-semibold, 600);
  }

  .palette-status {
    margin: 0;
    padding: var(--space-5, 24px) var(--space-4, 16px);
    color: var(--color-text-muted, #8a8a90);
    font-size: var(--text-md, 14px);
    text-align: center;
  }

  .palette-status--error {
    color: var(--color-danger, #ef4444);
  }

  .palette-hint {
    display: block;
    margin-top: var(--space-1, 4px);
    color: var(--color-text-subtle, #5a5a60);
    font-size: var(--text-xs, 11px);
  }

  .palette-hints {
    display: flex;
    flex: none;
    gap: var(--space-4, 16px);
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-top: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    color: var(--color-text-subtle, #5a5a60);
    font-size: var(--text-xs, 11px);
  }
</style>