<script lang="ts">
  /**
   * Character / word counter (node N15).
   *
   * Displays the counts produced by `countDocument` and names the excluded code
   * blocks, so the number is never silently smaller than what the user sees.
   * Loaded through `./lazy`; never part of the first-paint bundle.
   */
  import { formatNumber, type WordCount } from './word-count';

  interface Props {
    count: WordCount;
    ariaLabel?: string;
  }

  let { count, ariaLabel = '字数统计' }: Props = $props();

  let detail = $derived(
    `中文 ${formatNumber(count.cjkCharacters)} 字 · 英文 ${formatNumber(count.latinWords)} 词`,
  );
</script>

<p class="word-count" aria-label={ariaLabel} title={detail}>
  <span class="stat">
    <strong>{formatNumber(count.characters)}</strong>
    <span class="unit">字符</span>
  </span>
  <span class="sep" aria-hidden="true">·</span>
  <span class="stat">
    <strong>{formatNumber(count.words)}</strong>
    <span class="unit">词</span>
  </span>
  {#if count.codeCharacters > 0}
    <span class="code">不含代码块 {formatNumber(count.codeCharacters)} 字符</span>
  {/if}
</p>

<style>
  .word-count {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--space-1);
    margin: 0;
    color: var(--color-text-muted);
    font-family: var(--font-sans);
    font-size: var(--text-xs);
    line-height: var(--line-normal);
  }

  .stat {
    display: inline-flex;
    align-items: baseline;
    gap: var(--space-1);
  }

  .stat strong {
    color: var(--color-text);
    font-size: var(--text-sm);
    font-weight: var(--weight-semibold);
    font-variant-numeric: tabular-nums;
  }

  .unit {
    color: var(--color-text-muted);
  }

  .sep {
    color: var(--color-text-subtle);
  }

  .code {
    color: var(--color-text-subtle);
  }
</style>
