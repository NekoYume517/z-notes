<script lang="ts">
  /**
   * Z-Notes mind-map view (node N24) — a thin shell around simple-mind-map.
   *
   * All the mind-map machinery (layout, themes, node text editing, dragging,
   * PNG/SVG export) comes from the open-source `simple-mind-map` library; this
   * component only bridges it to a Markdown note:
   *
   *   Markdown --fromNote--> library tree --new MindMap({ data, theme })--> map
   *   map edits --data_change--> getData() --toNote--> Markdown (via onchange)
   *
   * The library is imported **dynamically**, so it never enters the first-paint
   * bundle; nothing statically imports this component either. If the dynamic
   * import fails (missing chunk, unsupported webview) the component degrades to
   * a readable notice instead of crashing.
   */
  import { onMount, onDestroy, untrack } from 'svelte';

  import { detectNoteMode, fromNote, type NoteMode } from './fromNote';
  import { toNote } from './toNote';
  import { buildThemeConfig, type ThemeTokens } from './theme';
  import type { MindMapInstance, MindMapNode } from './types';

  interface Props {
    /** The note's Markdown body — the single source of truth. */
    markdown: string;
    /** Called with regenerated Markdown after the user edits the map. */
    onchange?: (markdown: string) => void;
    /**
     * Read-only outline mode. The map is shown but the library refuses edits,
     * so a note whose body the tree cannot represent is never rewritten down to
     * just its headings. The host still passes no `onchange` in this mode.
     */
    readonly?: boolean;
  }

  let { markdown, onchange, readonly = false }: Props = $props();

  const THEME_NAME = 'znotes';
  const TOKEN_FALLBACKS: ThemeTokens = {
    background: '#0d0d0f',
    surface: '#161618',
    text: '#e6e6e8',
    textMuted: '#8a8a90',
    accent: '#3b82f6',
    accentContrast: '#ffffff',
    border: '#2a2a2e',
    line: '#3a3a40',
  };

  let container = $state<HTMLDivElement>();
  let status = $state<'loading' | 'ready' | 'error'>('loading');
  let errorMessage = $state('');
  let mode: NoteMode = 'headings';

  let mindMap: MindMapInstance | null = null;
  let destroyed = false;
  let lastEmitted = '';
  // Snapshot of the markdown already rendered, used to detect prop changes in
  // the syncing $effect. `untrack` records the initial value without making the
  // whole module react to the prop here.
  let currentMarkdown = untrack(() => markdown);

  /** Resolve N40 tokens to concrete colors (the library writes SVG attributes). */
  function readTokens(): ThemeTokens {
    if (typeof window === 'undefined') return TOKEN_FALLBACKS;
    const style = getComputedStyle(document.documentElement);
    const pick = (name: string, fallback: string): string => {
      const value = style.getPropertyValue(name).trim();
      return value || fallback;
    };
    return {
      background: pick('--bg', TOKEN_FALLBACKS.background),
      surface: pick('--bg-card', TOKEN_FALLBACKS.surface),
      text: pick('--text', TOKEN_FALLBACKS.text),
      textMuted: pick('--text-muted', TOKEN_FALLBACKS.textMuted),
      accent: pick('--accent', TOKEN_FALLBACKS.accent),
      accentContrast: pick('--color-accent-contrast', TOKEN_FALLBACKS.accentContrast),
      border: pick('--border', TOKEN_FALLBACKS.border),
      line: pick('--border-strong', TOKEN_FALLBACKS.line),
    };
  }

  function emitChange(tree: MindMapNode): void {
    const next = toNote(tree, { style: mode });
    if (next === lastEmitted) return;
    lastEmitted = next;
    onchange?.(next);
  }

  async function boot(): Promise<void> {
    if (!container) return;
    try {
      // Lazy boundary: the entire library plus the plugins we use are dynamic.
      const [core, exportPlugin, drag, keyboardNavigation, select] = await Promise.all([
        import('simple-mind-map'),
        import('simple-mind-map/src/plugins/Export.js'),
        import('simple-mind-map/src/plugins/Drag.js'),
        import('simple-mind-map/src/plugins/KeyboardNavigation.js'),
        import('simple-mind-map/src/plugins/Select.js'),
      ]);
      if (destroyed || !container) return;

      const MindMapCtor = core.default;
      for (const plugin of [
        exportPlugin.default,
        drag.default,
        keyboardNavigation.default,
        select.default,
      ]) {
        MindMapCtor.usePlugin(plugin);
      }
      // defineTheme is a no-op (returns an Error) if the name already exists.
      MindMapCtor.defineTheme(THEME_NAME, buildThemeConfig(readTokens()));

      mode = detectNoteMode(currentMarkdown);
      const instance = new MindMapCtor({
        el: container,
        data: fromNote(currentMarkdown),
        theme: THEME_NAME,
        layout: 'mindMap',
        readonly: readonly,
      }) as MindMapInstance;

      instance.on('data_change', () => {
        emitChange(instance.getData(false));
      });

      lastEmitted = toNote(instance.getData(false), { style: mode });
      mindMap = instance;
      status = 'ready';
    } catch (error) {
      status = 'error';
      errorMessage = error instanceof Error ? error.message : String(error);
    }
  }

  onMount(() => {
    void boot();
  });

  onDestroy(() => {
    destroyed = true;
    try {
      mindMap?.destroy();
    } catch {
      // Teardown errors must not surface to the host view.
    }
    mindMap = null;
  });

  // Re-render when a different note is opened while the map stays mounted.
  $effect(() => {
    const next = markdown;
    if (next === currentMarkdown) return;
    currentMarkdown = next;
    if (!mindMap || status !== 'ready') return;
    mode = detectNoteMode(next);
    const tree = fromNote(next);
    mindMap.setData(tree);
    lastEmitted = toNote(tree, { style: mode });
  });

  function doExport(type: 'png' | 'svg'): void {
    if (!mindMap || status !== 'ready') return;
    void mindMap.export(type, true, `mindmap.${type}`).catch((error: unknown) => {
      errorMessage = error instanceof Error ? error.message : String(error);
    });
  }
</script>

<div class="mindmap" data-status={status}>
  {#if status === 'error'}
    <div class="mindmap-fallback" role="alert">
      <strong>思维导图组件未能加载</strong>
      {#if errorMessage}
        <p class="detail">{errorMessage}</p>
      {/if}
      <p class="hint">已自动降级为提示，笔记内容不受影响。</p>
    </div>
  {:else}
    <div class="mindmap-toolbar">
      <span class="label">{status === 'loading' ? '正在加载思维导图…' : '思维导图'}</span>
      <span class="spacer"></span>
      <button type="button" onclick={() => doExport('png')} disabled={status !== 'ready'}>
        导出 PNG
      </button>
      <button type="button" onclick={() => doExport('svg')} disabled={status !== 'ready'}>
        导出 SVG
      </button>
    </div>
    <div class="mindmap-canvas" bind:this={container}></div>
  {/if}
</div>

<style>
  .mindmap {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    min-height: 360px;
    background: var(--bg, #0d0d0f);
    color: var(--text, #e6e6e8);
  }

  .mindmap-toolbar {
    display: flex;
    align-items: center;
    gap: var(--space-2, 8px);
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-bottom: var(--border-width, 1px) solid var(--border, #2a2a2e);
  }

  .mindmap-toolbar .label {
    font: var(--weight-medium, 500) var(--text-label, 12px) / var(--line-normal, 1.5)
      var(--font-sans, system-ui, sans-serif);
    color: var(--text-muted, #8a8a90);
  }

  .mindmap-toolbar .spacer {
    flex: 1 1 auto;
  }

  .mindmap-toolbar button {
    height: var(--control-height-sm, 24px);
    padding: 0 var(--space-3, 12px);
    border: var(--border-width, 1px) solid var(--border, #2a2a2e);
    border-radius: var(--radius-control, 6px);
    background: var(--bg-card, #161618);
    color: var(--text, #e6e6e8);
    font: var(--weight-medium, 500) var(--text-sm, 12px) / 1 var(--font-sans, system-ui, sans-serif);
    cursor: pointer;
    transition: background var(--duration-fast, 120ms) var(--ease-standard, ease);
  }

  .mindmap-toolbar button:hover:not(:disabled) {
    background: var(--bg-card-hover, #1b1b1f);
  }

  .mindmap-toolbar button:disabled {
    color: var(--text-dim, #5a5a60);
    cursor: not-allowed;
  }

  .mindmap-canvas {
    flex: 1 1 auto;
    min-height: 280px;
  }

  .mindmap-fallback {
    margin: var(--space-4, 16px);
    padding: var(--space-4, 16px);
    border: var(--border-width, 1px) solid var(--border, #2a2a2e);
    border-radius: var(--radius-card, 10px);
    background: var(--bg-card, #161618);
    color: var(--text, #e6e6e8);
    font: var(--weight-normal, 400) var(--text-md, 14px) / var(--line-normal, 1.5)
      var(--font-sans, system-ui, sans-serif);
  }

  .mindmap-fallback .detail {
    margin: var(--space-2, 8px) 0 0;
    color: var(--danger, #ef4444);
    font-family: var(--font-mono, monospace);
    font-size: var(--text-sm, 12px);
    word-break: break-word;
  }

  .mindmap-fallback .hint {
    margin: var(--space-2, 8px) 0 0;
    color: var(--text-muted, #8a8a90);
  }
</style>
