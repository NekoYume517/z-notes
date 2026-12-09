<script lang="ts">
  import { ICONS } from '../../design/icon/icons';

  interface Props {
    expanded: boolean;
    controls: string;
    onclick: () => void;
  }

  let { expanded, controls, onclick }: Props = $props();
</script>

<button
  type="button"
  class="menu-button"
  aria-label={expanded ? '收起导航' : '展开导航'}
  aria-expanded={expanded}
  aria-controls={controls}
  {onclick}
>
  <svg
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
    {#each ICONS.menu.paths as d}
      <path {d} />
    {/each}
  </svg>
</button>

<style>
  .menu-button {
    display: grid;
    flex: none;
    width: var(--control-height-md);
    height: var(--control-height-md);
    padding: 0;
    place-items: center;
    border: 1px solid transparent;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text-muted);
    cursor: pointer;
    transition:
      background-color var(--duration-fast) var(--ease-standard),
      color var(--duration-fast) var(--ease-standard);
  }

  .menu-button svg {
    display: block;
  }

  .menu-button:hover {
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .menu-button:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }
</style>
