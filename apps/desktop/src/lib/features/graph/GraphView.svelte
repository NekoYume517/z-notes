<script lang="ts">
  import { onMount, untrack } from 'svelte';

  import { graphApi, isAbortError, loadGraph, refreshGraph, type GraphApi } from './graphApi';
  import { DEFAULT_MAX_NODES, sampleGraph, tickerShouldRun } from './graphLogic';
  import { ForceLayout } from './layout';
  import {
    fitCamera,
    panCamera,
    zoomCamera,
  } from './camera';
  import { buildScene, pickNode } from './scene';
  import { drawScene, resolveSceneTheme, FALLBACK_SCENE_THEME } from './render';
  import type {
    Camera,
    GraphData,
    GraphSample,
    Point,
    Scene,
    SceneNode,
    SceneTheme,
    ViewSize,
  } from './types';

  interface Props {
    /** Vault database path; the source of the links data. */
    dbPath: string;
    /** Current note; its one-hop neighbourhood is kept and highlighted. */
    noteId?: number | null;
    /** Injectable link reader, for tests or a future bulk command. */
    api?: GraphApi;
    /** Render cap. Defaults to the contract's 2000 nodes. */
    maxNodes?: number;
    /** Called when a node is activated (click / Enter). */
    onopen?: (noteId: number) => void;
  }

  let {
    dbPath,
    noteId = null,
    api = graphApi,
    maxNodes = DEFAULT_MAX_NODES,
    onopen,
  }: Props = $props();

  type Status = 'loading' | 'ready' | 'empty' | 'error';

  let host = $state<HTMLElement | null>(null);
  let stage = $state<HTMLElement | null>(null);
  let surface = $state<HTMLElement | null>(null);
  let canvas = $state<HTMLCanvasElement | null>(null);
  // Large payloads are replaced wholesale, so raw state avoids the deep proxy
  // cost on every one of a 2000-node sample's objects.
  let size = $state.raw<ViewSize>({ width: 1, height: 1 });
  let theme = $state.raw<SceneTheme>(FALLBACK_SCENE_THEME);
  let status = $state<Status>('loading');
  let error = $state('');
  let graph = $state.raw<GraphData | null>(null);
  let sample = $state.raw<GraphSample | null>(null);
  let hovered = $state<number | null>(null);
  let reducedMotion = $state(false);
  let focusOnly = $state(false);
  let progress = $state<{ done: number; total: number } | null>(null);

  // Non-reactive runtime state: the canvas is painted imperatively.
  let layout: ForceLayout | null = null;
  let camera: Camera = { cx: 0, cy: 0, zoom: 1 };
  let raf = 0;
  let dpr = 1;
  let sized = false;
  let needsFit = true;
  let onScreen = true;
  let drag: { id: number; x: number; y: number; moved: boolean } | null = null;
  // The scene painted last; pointer picking reads it instead of rebuilding one.
  let lastScene: Scene | null = null;

  const summary = $derived(describeGraph(sample, status, error));

  function describeGraph(current: GraphSample | null, state: Status, message: string): string {
    if (state === 'error') return `关系图加载失败：${message}`;
    if (!current) return '正在读取关系图';
    const base = `${current.nodes.length} / ${current.totalNodes} 个节点，${current.edges.length} 条链接`;
    const focused =
      current.focusId === null ? '' : `，聚焦当前笔记与 ${current.focusNeighbours.length} 个相邻笔记`;
    return `${base}${focused}${current.sampled ? '（已采样）' : ''}`;
  }

  function nodeKey(value: GraphSample | null): string {
    return value ? value.nodes.map((node) => node.id).join(',') : '';
  }

  function applySize(): void {
    // The canvas fills the stage (toolbar and hint are outside it), so the
    // stage's box — not the whole component's — is the drawing area.
    const element = stage ?? host;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    dpr =
      typeof window === 'undefined' ? 1 : Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    size = { width, height };
    if (canvas) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    if (!sized) {
      sized = true;
      needsFit = true;
    }
    if (needsFit && layout) {
      fitAll(false);
      needsFit = false;
    }
    draw();
  }

  function draw(): void {
    const target = canvas;
    const current = sample;
    const currentLayout = layout;
    if (!target || !current || !currentLayout) {
      lastScene = null;
      return;
    }
    const context = target.getContext('2d');
    if (!context) return;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    lastScene = buildScene(current, currentLayout.positions(), camera, size, {
      hoveredId: hovered,
      focusOnly: focusOnly && current.focusId !== null,
    });
    drawScene(context, lastScene, theme);
  }

  function fitAll(paint = true): void {
    if (!layout) return;
    camera = fitCamera(layout.positions().values(), size, 56);
    if (paint) draw();
  }

  /** Show only the current note and its direct neighbours. */
  function toggleFocusOnly(): void {
    focusOnly = !focusOnly;
    if (focusOnly) fitFocus(false);
    else fitAll(false);
    draw();
  }

  /**
   * Frame the current note and its direct neighbours. Falls back to the whole
   * graph when there is no focus note (or it is not in the sampled set).
   */
  function fitFocus(paint = true): void {
    const current = sample;
    if (!layout || !current) return;
    const ids = current.focusId === null ? [] : [current.focusId, ...current.focusNeighbours];
    const points: Point[] = [];
    for (const id of ids) {
      const point = layout.positionOf(id);
      if (point) points.push(point);
    }
    if (points.length === 0) {
      fitAll(paint);
      return;
    }
    camera = fitCamera(points, size, 72, 1.4);
    if (paint) draw();
  }

  function settleNow(): void {
    if (!layout) return;
    // A bounded settle keeps the reduced-motion path from blocking the first
    // paint for the full simulation budget.
    layout.settle(120);
    draw();
  }

  function frame(): void {
    raf = 0;
    const current = layout;
    if (!current) return;
    current.step();
    draw();
    if (
      tickerShouldRun({
        hidden: document.hidden,
        offscreen: !onScreen,
        reducedMotion,
        settled: current.settled,
      })
    ) {
      raf = requestAnimationFrame(frame);
    }
  }

  function startTicker(): void {
    if (raf !== 0 || !layout || typeof document === 'undefined') return;
    if (
      !tickerShouldRun({
        hidden: document.hidden,
        offscreen: !onScreen,
        reducedMotion,
        settled: layout.settled,
      })
    ) {
      draw();
      return;
    }
    raf = requestAnimationFrame(frame);
  }

  function stopTicker(): void {
    if (raf !== 0) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }

  function applySample(next: GraphSample): void {
    const changed = nodeKey(sample) !== nodeKey(next);
    const focusChanged = (sample?.focusId ?? null) !== next.focusId;
    sample = next;
    if (next.nodes.length === 0) {
      layout = null;
      status = 'empty';
      stopTicker();
      draw();
      return;
    }
    status = 'ready';

    const rebuilt = !layout || changed;
    if (rebuilt) {
      layout = new ForceLayout(next);
      needsFit = true;
    }

    if (reducedMotion) {
      // No ticker: solve a bounded number of steps, then frame the result.
      layout?.settle(120);
      if (sized && (rebuilt || focusChanged)) {
        if (rebuilt) fitAll(false);
        else fitFocus(false);
        needsFit = false;
      }
      draw();
      return;
    }

    if (sized && (rebuilt || focusChanged)) {
      // A rebuilt layout is still moving, so frame the whole cloud; an existing
      // one is stable, so move the camera to the new current note.
      if (rebuilt) fitAll(false);
      else fitFocus(false);
      needsFit = false;
    }
    startTicker();
    draw();
  }

  function canvasPoint(event: PointerEvent | WheelEvent | MouseEvent): Point {
    const rect = canvas?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function sceneAt(point: Point): SceneNode | null {
    if (!lastScene) return null;
    return pickNode(lastScene, point);
  }

  function handlePointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
    canvas?.setPointerCapture(event.pointerId);
    surface?.focus();
  }

  function handlePointerMove(event: PointerEvent): void {
    if (drag && drag.id === event.pointerId) {
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      if (drag.moved) {
        camera = panCamera(camera, dx, dy);
        drag.x = event.clientX;
        drag.y = event.clientY;
        draw();
      }
      return;
    }
    const next = sceneAt(canvasPoint(event))?.id ?? null;
    if (next !== hovered) {
      hovered = next;
      draw();
    }
    if (canvas) canvas.style.cursor = next === null ? 'grab' : 'pointer';
  }

  function handlePointerUp(event: PointerEvent): void {
    if (!drag || drag.id !== event.pointerId) return;
    const wasClick = !drag.moved;
    drag = null;
    if (canvas?.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }
    if (!wasClick) return;
    const node = sceneAt(canvasPoint(event));
    if (node) onopen?.(node.id);
  }

  function handlePointerCancel(event: PointerEvent): void {
    if (!drag || drag.id !== event.pointerId) return;
    drag = null;
    if (canvas?.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }
  }

  function handlePointerLeave(): void {
    if (drag) return;
    if (hovered !== null) {
      hovered = null;
      draw();
    }
  }

  function handleWheel(event: WheelEvent): void {
    if (!sample) return;
    event.preventDefault();
    const factor = Math.exp(-event.deltaY * 0.0015);
    camera = zoomCamera(camera, factor, canvasPoint(event), size);
    draw();
  }

  function handleKeydown(event: KeyboardEvent): void {
    const panStep = 48;
    const centre = { x: size.width / 2, y: size.height / 2 };
    switch (event.key) {
      case 'ArrowLeft':
        camera = panCamera(camera, panStep, 0);
        break;
      case 'ArrowRight':
        camera = panCamera(camera, -panStep, 0);
        break;
      case 'ArrowUp':
        camera = panCamera(camera, 0, panStep);
        break;
      case 'ArrowDown':
        camera = panCamera(camera, 0, -panStep);
        break;
      case '+':
      case '=':
        camera = zoomCamera(camera, 1.2, centre, size);
        break;
      case '-':
      case '_':
        camera = zoomCamera(camera, 1 / 1.2, centre, size);
        break;
      case '0':
        event.preventDefault();
        fitAll();
        return;
      case 'Enter':
        if (hovered === null) return;
        event.preventDefault();
        onopen?.(hovered);
        return;
      default:
        return;
    }
    event.preventDefault();
    draw();
  }

  $effect(() => {
    const current = graph;
    const focus = noteId ?? null;
    const limit = maxNodes;
    if (!current) return;
    untrack(() => {
      applySample(sampleGraph(current, { maxNodes: limit, focusId: focus }));
    });
  });

  // The controller of the in-flight load, so a manual refresh can cancel it.
  let loadController: AbortController | null = null;

  $effect(() => {
    const path = dbPath;
    const reader = api;
    // Aborting is what actually stops the load: the reader checks the signal
    // between its IPC calls, so an unmounted view does not keep a huge edge
    // list alive or land its result in dead state.
    const controller = new AbortController();
    loadController = controller;
    graph = null;
    sample = null;
    layout = null;
    hovered = null;
    progress = null;
    status = 'loading';
    error = '';

    void (async () => {
      try {
        // The render cap and focus note are read untracked: changing either
        // re-samples the already-loaded graph instead of re-reading every note.
        const limit = untrack(() => maxNodes);
        const focus = untrack(() => noteId);
        const loaded = await loadGraph(path, reader, {
          maxNodes: limit,
          focusId: focus,
          signal: controller.signal,
          onProgress: (done, total) => {
            progress = { done, total };
          },
        });
        // The vault may have changed while the IPC calls were in flight (the
        // shell reuses this component across dbPath switches). `path` is the
        // captured value, so comparing it with the live prop detects that.
        if (controller.signal.aborted || path !== dbPath) return;
        progress = null;
        graph = loaded.graph;
      } catch (cause) {
        if (controller.signal.aborted || path !== dbPath || isAbortError(cause)) return;
        status = 'error';
        error = cause instanceof Error ? cause.message : String(cause);
      }
    })();

    return () => {
      // Covers component teardown and dbPath switches; the explicit
      // `loadController` abort also cancels a manual refresh that replaced the
      // effect's own controller.
      controller.abort();
      loadController?.abort();
      if (loadController === controller) loadController = null;
      stopTicker();
    };
  });

  /** Drop the cached graph and read the vault again. */
  async function reload(): Promise<void> {
    const path = dbPath;
    const reader = api;
    loadController?.abort();
    const controller = new AbortController();
    loadController = controller;
    graph = null;
    sample = null;
    layout = null;
    progress = null;
    status = 'loading';
    error = '';
    try {
      const loaded = await refreshGraph(path, reader, {
        maxNodes: maxNodes,
        focusId: noteId,
        signal: controller.signal,
        onProgress: (done, total) => {
          progress = { done, total };
        },
      });
      // Never publish a result read from a vault that is no longer open.
      if (controller.signal.aborted || path !== dbPath) return;
      progress = null;
      graph = loaded.graph;
    } catch (cause) {
      if (controller.signal.aborted || path !== dbPath || isAbortError(cause)) return;
      status = 'error';
      error = cause instanceof Error ? cause.message : String(cause);
    }
  }

  onMount(() => {
    const readTheme = (): SceneTheme =>
      resolveSceneTheme((name) =>
        getComputedStyle(document.documentElement).getPropertyValue(name),
      );
    theme = readTheme();

    const motionQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    reducedMotion = motionQuery?.matches ?? false;
    // The sample may have rendered (and started its ticker) before this
    // preference was read; switch it to the settled, static presentation.
    if (reducedMotion) {
      stopTicker();
      settleNow();
    }
    const onMotionChange = (event: MediaQueryListEvent): void => {
      reducedMotion = event.matches;
      if (reducedMotion) {
        stopTicker();
        settleNow();
      } else {
        startTicker();
      }
    };
    motionQuery?.addEventListener('change', onMotionChange);

    const themeObserver = new MutationObserver(() => {
      theme = readTheme();
      draw();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });

    const handleVisibility = (): void => {
      if (document.hidden) stopTicker();
      else startTicker();
    };
    document.addEventListener('visibilitychange', handleVisibility);

    // Non-passive so wheel zoom can prevent the parent from scrolling. Svelte
    // event attributes would attach a passive listener for wheel.
    const wheelTarget = canvas;
    wheelTarget?.addEventListener('wheel', handleWheel, { passive: false });

    let resizeObserver: ResizeObserver | null = null;
    const observed = stage ?? host;
    if (observed && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => applySize());
      resizeObserver.observe(observed);
    }

    let intersectionObserver: IntersectionObserver | null = null;
    const visibilityTarget = stage ?? host;
    if (visibilityTarget && typeof IntersectionObserver !== 'undefined') {
      intersectionObserver = new IntersectionObserver((entries) => {
        onScreen = entries.some((entry) => entry.isIntersecting);
        if (onScreen) startTicker();
        else stopTicker();
      });
      intersectionObserver.observe(visibilityTarget);
    }

    applySize();

    return () => {
      stopTicker();
      document.removeEventListener('visibilitychange', handleVisibility);
      wheelTarget?.removeEventListener('wheel', handleWheel);
      motionQuery?.removeEventListener('change', onMotionChange);
      themeObserver.disconnect();
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
    };
  });
</script>

<section class="graph" bind:this={host} data-status={status}>
  <header class="graph-toolbar">
    <span class="title">关系图</span>
    {#if sample}
      <span class="counts">
        {sample.nodes.length} / {sample.totalNodes} 节点 · {sample.edges.length} 链接
      </span>
      {#if sample.sampled}
        <span class="badge">已采样</span>
      {/if}
      {#if sample.focusId !== null}
        <span class="badge focus">邻居 {sample.focusNeighbours.length}</span>
      {/if}
    {/if}
    <span class="spacer"></span>
    <button type="button" onclick={() => void reload()} disabled={status === 'loading'}>刷新</button>
    <button type="button" onclick={() => fitAll()} disabled={status !== 'ready'}>适应视图</button>
    <button
      type="button"
      aria-pressed={focusOnly}
      onclick={toggleFocusOnly}
      disabled={status !== 'ready' || sample?.focusId == null}>仅看邻居</button
    >
    <button
      type="button"
      onclick={() => fitFocus()}
      disabled={status !== 'ready' || sample?.focusId == null}>聚焦当前笔记</button
    >
  </header>

  <div class="graph-stage" bind:this={stage}>
    <!-- The canvas is a single custom-drawn interactive surface: the wrapper
         carries focus + keyboard pan/zoom, the canvas paints and handles the
         pointer gestures. This is the documented ARIA pattern for a canvas app,
         so the two non-interactive-element hints are expected. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="graph-surface"
      bind:this={surface}
      role="application"
      tabindex="0"
      aria-label={summary}
      onkeydown={handleKeydown}
    >
      <canvas
        bind:this={canvas}
        class="graph-canvas"
        aria-hidden="true"
        onpointerdown={handlePointerDown}
        onpointermove={handlePointerMove}
        onpointerup={handlePointerUp}
        onpointerleave={handlePointerLeave}
        onpointercancel={handlePointerCancel}
      ></canvas>
    </div>
    {#if status !== 'ready'}
      <p
        class="graph-state"
        class:error={status === 'error'}
        role={status === 'error' ? 'alert' : 'status'}
      >
        {#if status === 'loading'}
          正在读取链接…{progress ? ` ${progress.done} / ${progress.total}` : ''}
        {:else if status === 'error'}
          关系图加载失败：{error}
        {:else}
          还没有可显示的笔记链接。
        {/if}
      </p>
    {/if}
  </div>

  <p class="graph-hint">拖拽平移 · 滚轮缩放 · 点击节点打开笔记 · 方向键平移 · 0 适应视图</p>
  <p class="sr-only" aria-live="polite">{summary}</p>
</section>

<style>
  .graph {
    display: flex;
    width: 100%;
    height: 100%;
    min-height: 360px;
    flex-direction: column;
    background: var(--color-bg);
    color: var(--color-text);
    font-family: var(--font-sans);
  }

  .graph-toolbar {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-surface);
  }

  .title {
    font-size: var(--text-sm);
    font-weight: var(--weight-semibold);
  }

  .counts {
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }

  .badge {
    padding: 0 var(--space-2);
    border-radius: var(--radius-pill);
    background: var(--color-accent-soft);
    color: var(--color-accent);
    font-size: var(--text-xs);
    line-height: var(--control-height-sm);
  }

  .badge.focus {
    background: var(--accent-2-soft, var(--color-accent-soft));
    color: var(--color-accent);
  }

  .spacer {
    flex: 1 1 auto;
  }

  .graph-toolbar button {
    height: var(--control-height-sm);
    padding: 0 var(--space-3);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface-raised);
    color: var(--color-text);
    font: var(--weight-medium) var(--text-sm) / 1 var(--font-sans);
    cursor: pointer;
    transition: background-color var(--duration-fast) var(--ease-standard);
  }

  .graph-toolbar button:hover:not(:disabled) {
    background: var(--color-surface-muted);
  }

  .graph-toolbar button[aria-pressed='true'] {
    border-color: var(--color-accent);
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  .graph-toolbar button:disabled {
    color: var(--color-text-subtle);
    cursor: not-allowed;
  }

  .graph-toolbar button:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .graph-stage {
    position: relative;
    flex: 1 1 auto;
    min-height: 280px;
    overflow: hidden;
  }

  .graph-surface {
    position: absolute;
    inset: 0;
    outline: none;
  }

  .graph-surface:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: calc(-1 * var(--focus-ring-width));
  }

  .graph-canvas {
    display: block;
    width: 100%;
    height: 100%;
    cursor: grab;
    touch-action: none;
  }

  .graph-canvas:active {
    cursor: grabbing;
  }

  .graph-state {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    margin: 0;
    padding: var(--space-4);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
    text-align: center;
    pointer-events: none;
  }

  .graph-state.error {
    color: var(--color-danger);
  }

  .graph-hint {
    flex: none;
    margin: 0;
    padding: var(--space-1) var(--space-3);
    border-top: var(--border-width) solid var(--color-border);
    color: var(--color-text-subtle);
    font-size: var(--text-xs);
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    border: 0;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  @media (prefers-reduced-motion: reduce) {
    .graph-toolbar button {
      transition: none;
    }
  }
</style>
