<script lang="ts">
  /**
   * Remote cursors overlay (N32).
   *
   * The editor layer owns geometry, so this component asks a `positions`
   * callback where each collaborator's head currently sits and renders a
   * coloured caret plus name pill at that point. Presence without a resolvable
   * position (anchor deleted, text not laid out) is listed in the side rail
   * instead of drawing a stray caret.
   */
  import type { Presence } from './collabModel';
  import { presenceSummary } from './collabModel';

  interface Point {
    left: number;
    top: number;
  }

  interface Props {
    presence: readonly Presence[];
    /** Resolve a collaborator to viewport/container coordinates, or `null`. */
    positions?: (presence: Presence) => Point | null;
    /** Local replica id, used to caption the rail honestly. */
    selfClientId?: number;
  }

  let { presence, positions, selfClientId = 0 }: Props = $props();

  const drawable = $derived(
    presence
      .map((item) => ({ item, point: positions?.(item) ?? null }))
      .filter((entry): entry is { item: Presence; point: Point } => entry.point !== null),
  );
  const railOnly = $derived(
    presence.filter((item) => !drawable.some((entry) => entry.item.clientId === item.clientId)),
  );
  const summary = $derived(presenceSummary(presence));
</script>

<div class="remote-cursors" aria-live="polite">
  {#each drawable as entry (entry.item.clientId)}
    <span
      class="cursor"
      data-client-id={entry.item.clientId}
      style:left="{entry.point.left}px"
      style:top="{entry.point.top}px"
      style:--cursor-color={entry.item.color}
    >
      <span class="caret" aria-hidden="true"></span>
      <span class="name">{entry.item.displayName || `用户 ${entry.item.clientId}`}</span>
    </span>
  {/each}

  <div class="presence-rail" role="status">
    <span class="summary">{summary}</span>
    {#if railOnly.length > 0}
      <ul class="rail-list">
        {#each railOnly as remote (remote.clientId)}
          <li class="rail-item" style:--cursor-color={remote.color}>
            <span class="dot" aria-hidden="true"></span>
            <span class="rail-name">{remote.displayName || `用户 ${remote.clientId}`}</span>
            {#if remote.section}
              <span class="rail-section">{remote.section}</span>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
    {#if selfClientId !== 0}
      <span class="self-hint">你的光标 id 为 {selfClientId}</span>
    {/if}
  </div>
</div>

<style>
  .remote-cursors {
    position: relative;
    pointer-events: none;
  }

  .cursor {
    position: absolute;
    z-index: 12;
    display: inline-flex;
    align-items: flex-start;
    gap: 2px;
    transform: translateY(-2px);
    pointer-events: none;
  }

  .caret {
    width: 2px;
    height: 1.2em;
    border-radius: 1px;
    background: var(--cursor-color, #0091ff);
    box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.65);
  }

  .name {
    padding: 0 var(--space-1);
    border-radius: var(--radius-chip, 4px);
    background: var(--cursor-color, #0091ff);
    color: #fff;
    font-size: 0.6875rem;
    line-height: 1.4;
    white-space: nowrap;
  }

  .presence-rail {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    font-size: 0.75rem;
    color: var(--color-text-muted);
  }

  .rail-list {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .rail-item {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    max-width: 22rem;
  }

  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--cursor-color, #0091ff);
  }

  .rail-section {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    opacity: 0.75;
  }

  .self-hint {
    opacity: 0.6;
  }
</style>