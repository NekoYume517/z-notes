<script lang="ts">
  /**
   * Vertical separator between two columns.
   *
   * Drag with the pointer to resize the pane on its left, or focus it and use
   * ArrowLeft / ArrowRight (plus Home / End) to step the width. Emits transient
   * widths while dragging (commit = false) and a final width on release
   * (commit = true) so the parent can persist once.
   */
  import { stepWidth } from '../../stores/layout.svelte';

  interface Props {
    value: number;
    min: number;
    max: number;
    step?: number;
    label: string;
    onresize: (width: number, commit: boolean) => void;
    ondragchange?: (dragging: boolean) => void;
  }

  let { value, min, max, step = 16, label, onresize, ondragchange }: Props = $props();

  let dragging = $state(false);
  let startX = 0;
  let startValue = 0;
  let lastValue = $state(0);

  function clampValue(next: number): number {
    return Math.min(max, Math.max(min, Math.round(next)));
  }

  function beginDrag(event: PointerEvent): void {
    if (event.button !== 0) {
      return;
    }
    dragging = true;
    startX = event.clientX;
    startValue = value;
    lastValue = value;
    ondragchange?.(true);
    const el = event.currentTarget as HTMLElement;
    el.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }

  function moveDrag(event: PointerEvent): void {
    if (!dragging) {
      return;
    }
    const next = clampValue(startValue + (event.clientX - startX));
    lastValue = next;
    onresize(next, false);
  }

  function endDrag(event: PointerEvent): void {
    if (!dragging) {
      return;
    }
    dragging = false;
    ondragchange?.(false);
    const el = event.currentTarget as HTMLElement;
    if (el.hasPointerCapture?.(event.pointerId)) {
      el.releasePointerCapture?.(event.pointerId);
    }
    onresize(lastValue, true);
  }

  function handleKeydown(event: KeyboardEvent): void {
    let next: number | null = null;
    if (event.key === 'ArrowRight') {
      next = stepWidth(value, 1, min, max, step);
    } else if (event.key === 'ArrowLeft') {
      next = stepWidth(value, -1, min, max, step);
    } else if (event.key === 'Home') {
      next = min;
    } else if (event.key === 'End') {
      next = max;
    }

    if (next === null) {
      return;
    }
    event.preventDefault();
    onresize(next, true);
  }
</script>

<!--
  A focusable `separator` is the ARIA pattern for a resize handle: it exposes
  aria-valuenow/min/max and supports keyboard resizing. The a11y linter treats
  `separator` as non-interactive, so the two rules below are intentionally
  suppressed for this widget.
-->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  class="splitter"
  class:dragging
  role="separator"
  aria-orientation="vertical"
  aria-label={label}
  aria-valuenow={value}
  aria-valuemin={min}
  aria-valuemax={max}
  aria-valuetext="{value} 像素"
  tabindex="0"
  onpointerdown={beginDrag}
  onpointermove={moveDrag}
  onpointerup={endDrag}
  onpointercancel={endDrag}
  onkeydown={handleKeydown}
>
  <span class="grip" aria-hidden="true"></span>
</div>

<style>
  .splitter {
    position: relative;
    display: flex;
    flex: 0 0 auto;
    width: 6px;
    align-items: center;
    justify-content: center;
    cursor: col-resize;
    touch-action: none;
    user-select: none;
    transition: background-color var(--duration-fast) var(--ease-standard);
  }

  .grip {
    width: 1px;
    height: 100%;
    background: var(--color-border);
    transition:
      background-color var(--duration-fast) var(--ease-standard),
      width var(--duration-fast) var(--ease-standard);
  }

  .splitter:hover .grip {
    width: 2px;
    background: var(--color-border-strong);
  }

  .splitter.dragging .grip {
    width: 2px;
    background: var(--color-accent);
  }

  .splitter:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: -1px;
    background: var(--color-accent-soft);
  }

  .splitter:focus-visible .grip {
    width: 2px;
    background: var(--color-accent);
  }
</style>
