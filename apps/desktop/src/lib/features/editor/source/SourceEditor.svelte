<script lang="ts">
  /**
   * Markdown source view backed by CodeMirror 6 (node N15 rework).
   *
   * The props stay exactly the ones the original textarea component exposed —
   * `value`, `ariaLabel`, `readonly`, `issues`, `oninput` — so N43 can wire the
   * component without changing its call site.
   *
   * CodeMirror itself is not imported here: this file reaches the runtime
   * through `./lazy`'s dynamic `import()`, which keeps the package in its own
   * on-demand chunk (the source component chunk stays small and the first-paint
   * bundle never sees CodeMirror). While the runtime loads, the host element is
   * empty; a failure is reported instead of crashing the editor.
   */
  import { onMount } from 'svelte';

  import type { SourceEditorHandle } from './codemirror';
  import { loadSourceEditor } from './lazy';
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

  let host: HTMLDivElement;
  let handle: SourceEditorHandle | undefined;
  let failed = $state(false);

  let issueNames = $derived([...new Set(issues.map((issue) => issue.name))]);
  /**
   * True when the bridge fell back to keeping the note's original text because
   * the shared serializer could not re-parse its own output to the same
   * document. That fallback is *not* a degradation — the source view shows the
   * original bytes and switching back re-parses them unchanged — so the notice
   * must say "preserved", not "becomes plain text".
   */
  let hasLossy = $derived(issues.some((issue) => issue.kind === 'lossy_roundtrip'));

  onMount(() => {
    let disposed = false;
    void loadSourceEditor()
      .then((runtime) => {
        if (disposed || !host) return;
        handle = runtime.createSourceEditor(host, {
          doc: value,
          readOnly: readonly,
          ariaLabel,
          onChange: (next) => oninput?.(next),
        });
        // The effects below may have run before the runtime resolved, so make
        // sure the current props are applied once the view exists.
        handle.setReadOnly(readonly);
        handle.setDoc(value);
        handle.focus();
      })
      .catch(() => {
        if (!disposed) failed = true;
      });
    return () => {
      disposed = true;
      handle?.destroy();
      handle = undefined;
    };
  });

  // External document changes (entering source mode, session reset) replace the
  // whole draft; `setDoc` is a no-op when the text already matches.
  $effect(() => {
    const next = value;
    handle?.setDoc(next);
  });

  $effect(() => {
    const readOnly = readonly;
    handle?.setReadOnly(readOnly);
  });
</script>

<section class="source-editor" aria-label={ariaLabel}>
  <div class="host" bind:this={host}></div>

  {#if failed}
    <p class="notice" role="alert">
      源码编辑器加载失败，请重新打开源码模式。
    </p>
  {/if}

  {#if issues.length > 0}
    <p class="notice" role="status">
      {#if hasLossy}
        本笔记有部分结构无法在富文本与源码之间逐字对应，已在源码中保留原始文本；不改动时切回富文本不会改写它。
      {:else}
        源码无法完整表示 {issueNames.join('、')}，切换回富文本时这些内容会以文本形式保留。
      {/if}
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

  .host {
    flex: 1 1 auto;
    min-height: 0;
    height: 100%;
    overflow: hidden;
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
