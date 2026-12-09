<script lang="ts">
  /**
   * N39 — Icon + Label.
   *
   * A single accessible control that shows an icon and a label side by side in
   * a wide container, and collapses to icon-only in a narrow one. The collapsed
   * label becomes a floating tooltip on hover / keyboard focus; the accessible
   * name is always carried by `aria-label`, so screen readers get the label in
   * both modes while the icon stays `aria-hidden`.
   *
   * Two ways to collapse:
   *   1. `compact` prop — explicit, deterministic (used by the sidebar toggle).
   *   2. CSS container query — a parent opts in by declaring an `iconlabel`
   *      container:  `.nav { container: iconlabel / inline-size; }`
   *      then this component switches to the icon-only layout once the
   *      container is narrower than the breakpoint. No container, no surprise.
   *
   * Colors, spacing, radius and motion all come from the N40 tokens.
   */
  import { ICONS, type IconName } from './icon/icons';

  interface Props {
    /** Icon to render; must be a key of ICONS. */
    icon: IconName;
    /** Visible / accessible label text. */
    label: string;
    /** Force the compact (icon-only + tooltip) layout. */
    compact?: boolean;
    /** Mark this item as the current / active one. */
    active?: boolean;
    /** Optional activation handler; the element is a native button. */
    onclick?: (event: MouseEvent) => void;
  }

  let { icon, label, compact = false, active = false, onclick }: Props = $props();

  const paths = $derived(ICONS[icon].paths);
</script>

<button
  type="button"
  class="icon-label"
  class:icon-label--compact={compact}
  class:icon-label--active={active}
  data-active={active ? 'true' : 'false'}
  aria-label={label}
  aria-current={active ? 'page' : undefined}
  {onclick}
>
  <svg
    class="icon-label__icon"
    viewBox="0 0 24 24"
    width="20"
    height="20"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    {#each paths as d}
      <path {d} />
    {/each}
  </svg>

  <span
    class="icon-label__text"
    role={compact ? 'tooltip' : undefined}
    aria-hidden={compact ? 'true' : undefined}>{label}</span
  >
</button>

<style>
  .icon-label {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: var(--space-2, 8px);
    min-height: var(--control-height-md, 32px);
    padding: 0 var(--space-3, 12px);
    border: 1px solid transparent;
    border-radius: var(--radius-control, 6px);
    background: transparent;
    color: var(--text-muted);
    font-family: var(--font-sans, system-ui, sans-serif);
    font-size: var(--text-md, 14px);
    line-height: var(--line-tight, 1.2);
    white-space: nowrap;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
    transition:
      background-color var(--duration-fast, 120ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)),
      color var(--duration-fast, 120ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)),
      padding var(--duration-base, 160ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1));
  }

  .icon-label:hover {
    color: var(--text);
    background: var(--bg-card-hover);
  }

  .icon-label:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--accent);
    outline-offset: var(--focus-ring-offset, 2px);
    color: var(--text);
  }

  /* Active / current item picks up the accent. */
  .icon-label--active {
    color: var(--accent);
    background: var(--accent-soft);
  }

  .icon-label--active:hover {
    color: var(--accent);
    background: var(--accent-soft);
  }

  .icon-label__icon {
    flex: none;
    display: block;
  }

  .icon-label__text {
    display: inline-block;
    max-width: 20rem;
    overflow: hidden;
    text-overflow: ellipsis;
    opacity: 1;
    transform: translateX(0);
    transition:
      opacity var(--duration-fast, 120ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)),
      transform var(--duration-fast, 120ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1));
  }

  /* ---- Compact layout (explicit `compact` prop) -------------------------- */

  .icon-label--compact {
    gap: 0;
    padding: 0;
    width: var(--control-height-md, 32px);
    justify-content: center;
  }

  /* In compact mode the label becomes a floating tooltip above the icon:
     hidden by default, revealed on hover / keyboard focus, and never
     intercepting pointer events so it cannot block the control. */
  .icon-label--compact .icon-label__text {
    position: absolute;
    left: 50%;
    bottom: calc(100% + var(--space-2, 8px));
    z-index: var(--z-overlay, 100);
    max-width: none;
    padding: var(--space-1, 4px) var(--space-2, 8px);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, 6px);
    background: var(--bg-card);
    color: var(--text);
    font-size: var(--text-xs, 11px);
    line-height: var(--line-tight, 1.2);
    white-space: nowrap;
    box-shadow: var(--shadow-md);
    opacity: 0;
    transform: translate(-50%, 4px);
    pointer-events: none;
    transition:
      opacity var(--duration-fast, 120ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)),
      transform var(--duration-fast, 120ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1));
  }

  .icon-label--compact:hover .icon-label__text,
  .icon-label--compact:focus-visible .icon-label__text {
    opacity: 1;
    transform: translate(-50%, 0);
  }

  /* ---- Adaptive layout (container query) -------------------------------- *
   * A parent that declares `.something { container: iconlabel / inline-size; }`
   * makes the item collapse automatically as the container narrows, without any
   * JS. This mirrors the compact prop's visual treatment. */
  @container iconlabel (max-width: 120px) {
    .icon-label:not(.icon-label--compact) {
      gap: 0;
      padding: 0;
      width: var(--control-height-md, 32px);
      justify-content: center;
    }

    .icon-label:not(.icon-label--compact) .icon-label__text {
      position: absolute;
      left: 50%;
      bottom: calc(100% + var(--space-2, 8px));
      z-index: var(--z-overlay, 100);
      max-width: none;
      padding: var(--space-1, 4px) var(--space-2, 8px);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm, 6px);
      background: var(--bg-card);
      color: var(--text);
      font-size: var(--text-xs, 11px);
      white-space: nowrap;
      box-shadow: var(--shadow-md);
      opacity: 0;
      transform: translate(-50%, 4px);
      pointer-events: none;
      transition:
        opacity var(--duration-fast, 120ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)),
        transform var(--duration-fast, 120ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1));
    }

    .icon-label:not(.icon-label--compact):hover .icon-label__text,
    .icon-label:not(.icon-label--compact):focus-visible .icon-label__text {
      opacity: 1;
      transform: translate(-50%, 0);
    }
  }

  /* ---- Respect reduced motion ------------------------------------------- */

  @media (prefers-reduced-motion: reduce) {
    .icon-label,
    .icon-label__text {
      transition: none;
    }

    .icon-label--compact .icon-label__text,
    .icon-label:not(.icon-label--compact) .icon-label__text {
      transform: translate(-50%, 0);
    }
  }
</style>
