<script lang="ts">
  /**
   * Plain-text Markdown source view (node N15).
   *
   * Deliberately a `<textarea>`: the source view needs no syntax engine, so it
   * adds no dependency and no bundle weight. It is a controlled component —
   * the host owns the draft text (see `./session`), this component only reports
   * keystrokes through `oninput`.
   */
  import type { SourceIssue } from './convert';

  interface Props {
    /** Current Markdown draft. */
    value: string;
    ariaLabel?: string;
    readonly?: boolean;
    /** Degradations detected when the text was produced from the document. */
    issues?: readonly SourceIssue[];
    oninput?: (value: string) => void;
  }

  let {
    value,
    ariaLabel = 'Markdown 源码',
    readonly = false,
    issues = [],
    oninput,
  }: Props = $props();

  let issueNames = $derived([...new Set(issues.map((issue) => issue.name))]);

  function handleInput(event: Event & { currentTarget: HTMLTextAreaElement }): void {
    oninput?.(event.currentTarget.value);
  }
</script>

<section class="source-editor" aria-label={ariaLabel}>
  <textarea
    class="input"
    aria-label={ariaLabel}
    spellcheck="false"
    autocapitalize="off"
    autocomplete="off"
    autocorrect="off"
    readonly={readonly}
    value={value}
    oninput={handleInput}
  ></textarea>

  {#if issues.length > 0}
    <p class="notice" role="status">
      源码无法完整表示 {issueNames.join('、')}，切换回富文本时这部分会变成普通文本。
    </p>
  {/if}
</section>

<style>
  .source-editor {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
    background: var(--color-bg);
    color: var(--color-text);
    font-family: var(--font-sans);
  }

  .input {
    flex: 1 1 auto;
    min-height: 0;
    width: 100%;
    padding: var(--space-4) var(--space-6);
    border: 0;
    outline: none;
    resize: none;
    background: transparent;
    color: var(--color-text);
    font-family: var(--font-mono);
    font-size: var(--text-md);
    line-height: var(--line-relaxed);
    tab-size: 2;
    caret-color: var(--color-accent);
  }

  .input:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: calc(-1 * var(--focus-ring-offset));
  }

  .notice {
    margin: 0;
    padding: var(--space-2) var(--space-4);
    border-top: var(--border-width) solid var(--color-border);
    background: var(--color-surface-muted);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
  }
</style>
