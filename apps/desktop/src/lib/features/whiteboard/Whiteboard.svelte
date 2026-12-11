<script lang="ts">
  /**
   * Z-Notes whiteboard view (node N35 rework).
   *
   * A note's Markdown split into sections, laid out on a canvas: drag cards,
   * marquee-select, pan, zoom and draw links. The Markdown body stays the single
   * source of truth — this component only reads the note's `markdown` prop and
   * writes *layout* (coordinates, edges, viewport), never content.
   *
   * Identity is a **section anchor** (`sectionsOf(markdown)`), never a block uid,
   * because the editor's save replaces every block row on every save. A card
   * whose section disappears becomes an orphan the core keeps but does not
   * render; re-adding the heading restores it.
   *
   * Rendering strategy (the 200-card performance requirement)
   * --------------------------------------------------------
   * Cards are DOM elements inside one transformed "world" layer, and the camera
   * is applied to that layer as a single CSS `translate+scale`. Panning/zooming
   * updates one style attribute; dragging applies a `transform` to the dragged
   * elements directly and commits coordinates once on pointerup.
   *
   * Drag persistence fix
   * --------------------
   * Every rendered card is seeded into the `placements` array at load time
   * (`seedPlacements`, using `autoPlace` for sections with no stored position,
   * recorded as unplaced). A pointerup therefore always has a placement row to
   * update for the dragged card, even one the user never explicitly placed —
   * the previous version only mapped over stored rows and silently dropped the
   * move for auto-placed cards.
   *
   * Persistence is debounced through `scheduler.ts`, so a drag produces one write
   * when it settles instead of one per pointer event.
   */
  import { onDestroy, untrack } from 'svelte';

  import { panViewport, zoomViewportAt, normalizeViewport, fitViewport } from './camera';
  import { buildCards, seedPlacements } from './layout';
  import { sectionsOf } from './sections';
  import { cardsBounds, marqueeSelection, normaliseRect, worldTransform, edgeGeometry } from './scene';
  import { createSaveScheduler, type SaveScheduler } from './scheduler';
  import {
    isBackendMissing,
    loadSnapshot,
    whiteboardApi,
    type WhiteboardApi,
  } from './whiteboardApi';
  import {
    DEFAULT_VIEWPORT,
    type Card,
    type CardPlacement,
    type Edge,
    type Point,
    type Size,
    type Viewport,
  } from './types';

  interface Props {
    /** Vault index database path (the same one the editor saves to). */
    dbPath: string;
    /** Id of the note on the canvas. */
    noteId: number;
    /** The note's Markdown — sections are derived from this, the single source. */
    markdown: string;
    /** Injectable backend, for tests or a host-owned command set. */
    api?: WhiteboardApi;
    /** Switch the note's presentation back to the editor. */
    onswitch?: () => void;
  }

  let { dbPath, noteId, markdown, api, onswitch }: Props = $props();

  type Status = 'loading' | 'ready' | 'error';
  type Gesture =
    | { kind: 'pan'; pointerId: number; lastX: number; lastY: number; moved: boolean }
    | {
        kind: 'drag';
        pointerId: number;
        startX: number;
        startY: number;
        anchor: string;
        anchors: string[];
        elements: HTMLElement[];
        dx: number;
        dy: number;
        moved: boolean;
      }
    | { kind: 'marquee'; pointerId: number; start: Point; end: Point };

  let host = $state<HTMLElement | null>(null);
  let stage = $state<HTMLElement | null>(null);
  let world = $state<HTMLElement | null>(null);
  let status = $state<Status>('loading');
  let error = $state('');
  let viewport = $state<Viewport>(DEFAULT_VIEWPORT);
  let size = $state<Size>({ width: 1, height: 1 });
  /** Complete placement rows for every rendered card (stored + auto-seeded). */
  let placements = $state.raw<CardPlacement[]>([]);
  let edges = $state.raw<Edge[]>([]);
  let orphans = $state.raw<string[]>([]);
  /** Anchors that have a persisted placement (drives the `placed` flag). */
  let stored = $state.raw<Set<string>>(new Set());
  let selected = $state<string[]>([]);
  let marquee = $state<{ x: number; y: number; width: number; height: number } | null>(null);
  /** Connect mode: the next card click picks a source, the following one a target. */
  let connectMode = $state(false);
  let connectFrom = $state<string | null>(null);
  let notice = $state('');
  let readOnly = $state(false);

  const sections = $derived(sectionsOf(markdown));
  const needsSections = $derived(!sections.some((section) => section.level > 0));
  const cards: Card[] = $derived(buildCards(sections, placements, { persisted: stored }));

  // Non-reactive runtime state: the gesture in progress and the element map.
  let gesture: Gesture | null = null;
  const elements = new Map<string, HTMLElement>();
  let placementsSaver: SaveScheduler<CardPlacement[]> | null = null;
  let viewportSaver: SaveScheduler<Viewport> | null = null;
  let backend: WhiteboardApi | null = null;
  let loadedKey = '';
  let destroyed = false;

  /** Register each card element so a drag can transform it without a re-render. */
  function trackCard(node: HTMLElement, anchor: string): { destroy(): void } {
    elements.set(anchor, node);
    return {
      destroy() {
        if (elements.get(anchor) === node) elements.delete(anchor);
      },
    };
  }

  function pointOf(event: { clientX: number; clientY: number }): Point {
    const rect = stage?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function isSelected(anchor: string): boolean {
    return selected.includes(anchor);
  }

  /* ---------------------------------------------------------------------- */
  /* Loading + saving                                                        */
  /* ---------------------------------------------------------------------- */

  function makeSavers(current: WhiteboardApi, db: string, note: number): void {
    placementsSaver = createSaveScheduler<CardPlacement[]>(async (value) => {
      try {
        await current.saveCards(db, note, value);
        if (destroyed) return;
        // Everything in the saved batch now has a stored row.
        stored = new Set(value.map((card) => card.anchor));
      } catch (cause) {
        if (!isBackendMissing(cause)) {
          notice = `布局保存失败：${cause instanceof Error ? cause.message : String(cause)}`;
        }
      }
    });
    viewportSaver = createSaveScheduler<Viewport>(async (value) => {
      try {
        await current.saveViewport(db, note, value);
      } catch (cause) {
        if (!isBackendMissing(cause)) {
          notice = `视图保存失败：${cause instanceof Error ? cause.message : String(cause)}`;
        }
      }
    });
  }

  async function load(note: number, refresh = false): Promise<void> {
    const current = backend;
    if (!current) return;
    status = 'loading';
    error = '';
    try {
      const snapshot = await loadSnapshot(dbPath, note, current, refresh);
      if (destroyed) return;
      viewport = normalizeViewport(snapshot.viewport);
      edges = snapshot.edges;
      orphans = snapshot.orphans;
      stored = new Set(snapshot.cards.map((card) => card.anchor));
      // Seed a complete placement row for every current section so a drag has a
      // row to update even for auto-placed cards.
      placements = seedPlacements(sectionsOf(markdown), snapshot.cards);
      status = 'ready';
      readOnly = false;
      loadedKey = `${dbPath}\u0000${note}`;
    } catch (cause) {
      if (destroyed) return;
      if (isBackendMissing(cause)) {
        // No persistence installed: show the auto layout read-only rather than
        // silently dropping every move the user makes.
        readOnly = true;
        edges = [];
        orphans = [];
        stored = new Set();
        placements = seedPlacements(sectionsOf(markdown), []);
        status = 'ready';
        return;
      }
      status = 'error';
      error = cause instanceof Error ? cause.message : String(cause);
    }
  }

  function scheduleSave(): void {
    if (readOnly) return;
    placementsSaver?.push(placements.map((card) => ({ ...card })));
  }

  function scheduleViewport(): void {
    if (readOnly) return;
    viewportSaver?.push({ ...viewport });
  }

  /** Drop the orphaned card rows (explicit "clean orphan layout"). */
  async function pruneOrphans(): Promise<void> {
    if (!backend || readOnly) return;
    try {
      const pruned = await backend.pruneOrphans(dbPath, noteId);
      if (destroyed) return;
      orphans = [];
      notice = pruned.length > 0 ? `已清理 ${pruned.length} 个孤儿布局` : '没有可清理的孤儿布局';
    } catch (cause) {
      if (!isBackendMissing(cause)) {
        notice = `清理失败：${cause instanceof Error ? cause.message : String(cause)}`;
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Gestures                                                                */
  /* ---------------------------------------------------------------------- */

  function selectOnly(anchor: string): void {
    selected = [anchor];
  }

  function toggleSelection(anchor: string): void {
    selected = isSelected(anchor) ? selected.filter((item) => item !== anchor) : [...selected, anchor];
  }

  function startConnect(card: Card): void {
    if (readOnly) return;
    if (!connectFrom) {
      connectFrom = card.anchor;
      notice = '已选择起点，点击另一张卡片完成连线（Esc 取消）';
      return;
    }
    if (connectFrom === card.anchor) {
      // A section cannot link to itself: reject locally, the backend rejects too.
      notice = '不能把卡片连到它自己';
      connectFrom = null;
      return;
    }
    const edge: Edge = { from: connectFrom, to: card.anchor, label: null };
    connectFrom = null;
    notice = '';
    void (async () => {
      try {
        await backend?.addEdge(dbPath, noteId, edge);
        if (destroyed) return;
        edges = [...edges.filter((item) => !(item.from === edge.from && item.to === edge.to)), edge];
      } catch (cause) {
        if (!isBackendMissing(cause)) {
          notice = `连线失败：${cause instanceof Error ? cause.message : String(cause)}`;
        }
      }
    })();
  }

  /** Toggle connect mode; entering it with a selection pre-picks the first card. */
  function toggleConnectMode(): void {
    if (connectMode) {
      connectMode = false;
      connectFrom = null;
      notice = '';
      return;
    }
    connectMode = true;
    connectFrom = selected[0] ?? null;
    notice = connectFrom
      ? '已选择起点，点击另一张卡片完成连线（Esc 取消）'
      : '点击一张卡片作为起点，再点另一张完成连线（Esc 取消）';
  }

  function handleCardPointerDown(event: PointerEvent, card: Card): void {
    if (event.button !== 0) return;
    event.stopPropagation();
    stage?.setPointerCapture?.(event.pointerId);
    world?.setPointerCapture?.(event.pointerId);

    if (connectMode || connectFrom || event.altKey) {
      startConnect(card);
      return;
    }

    if (event.shiftKey) {
      toggleSelection(card.anchor);
    } else if (!isSelected(card.anchor)) {
      selectOnly(card.anchor);
    }

    const moving = selected.includes(card.anchor) ? selected : [card.anchor];
    const movingElements: HTMLElement[] = [];
    for (const anchor of moving) {
      const element = elements.get(anchor);
      if (element) movingElements.push(element);
    }
    gesture = {
      kind: 'drag',
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      anchor: card.anchor,
      anchors: moving,
      elements: movingElements,
      dx: 0,
      dy: 0,
      moved: false,
    };
  }

  function handleSurfacePointerDown(event: PointerEvent): void {
    if (event.button !== 0 && event.button !== 1) return;
    if (event.target instanceof Element && event.target.closest('.whiteboard-guide')) return;
    const point = pointOf(event);
    stage?.setPointerCapture?.(event.pointerId);
    if (event.shiftKey || event.button === 1) {
      gesture = { kind: 'marquee', pointerId: event.pointerId, start: point, end: point };
      marquee = normaliseRect(point, point);
      return;
    }
    gesture = {
      kind: 'pan',
      pointerId: event.pointerId,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
    };
    if (!event.shiftKey) selected = [];
  }

  function handlePointerMove(event: PointerEvent): void {
    const current = gesture;
    if (!current || current.pointerId !== event.pointerId) return;

    if (current.kind === 'pan') {
      const dx = event.clientX - current.lastX;
      const dy = event.clientY - current.lastY;
      if (Math.abs(dx) + Math.abs(dy) > 2) current.moved = true;
      if (!current.moved) return;
      current.lastX = event.clientX;
      current.lastY = event.clientY;
      viewport = panViewport(viewport, dx, dy);
      return;
    }

    if (current.kind === 'marquee') {
      current.end = pointOf(event);
      marquee = normaliseRect(current.start, current.end);
      return;
    }

    const dx = (event.clientX - current.startX) / viewport.zoom;
    const dy = (event.clientY - current.startY) / viewport.zoom;
    if (Math.abs(dx) + Math.abs(dy) > 1) current.moved = true;
    current.dx = dx;
    current.dy = dy;
    // Direct transform: no state change, so no card list diff during the drag.
    for (const element of current.elements) {
      element.style.transform = `translate(${dx}px, ${dy}px)`;
    }
  }

  function handlePointerUp(event: PointerEvent): void {
    const current = gesture;
    if (!current || current.pointerId !== event.pointerId) return;
    gesture = null;
    if (stage?.hasPointerCapture?.(event.pointerId)) {
      stage.releasePointerCapture(event.pointerId);
    }

    if (current.kind === 'pan') {
      if (current.moved) scheduleViewport();
      return;
    }

    if (current.kind === 'marquee') {
      const rect = marquee;
      marquee = null;
      if (!rect || (rect.width === 0 && rect.height === 0)) return;
      const start = { x: rect.x, y: rect.y };
      const end = { x: rect.x + rect.width, y: rect.y + rect.height };
      selected = marqueeSelection(cards, start, end, viewport, size);
      return;
    }

    // Drag finished: commit the accumulated world delta once, for every moved
    // card that is seeded in `placements` (auto-placed cards included).
    for (const element of current.elements) element.style.transform = '';
    if (!current.moved) return;
    const moving = new Set(current.anchors);
    placements = placements.map((placement) =>
      moving.has(placement.anchor)
        ? { ...placement, x: placement.x + current.dx, y: placement.y + current.dy }
        : placement,
    );
    scheduleSave();
  }

  function handlePointerCancel(event: PointerEvent): void {
    const current = gesture;
    if (!current || current.pointerId !== event.pointerId) return;
    gesture = null;
    marquee = null;
    if (current.kind === 'drag') {
      for (const element of current.elements) element.style.transform = '';
    }
    if (stage?.hasPointerCapture?.(event.pointerId)) {
      stage.releasePointerCapture(event.pointerId);
    }
  }

  function handleWheel(event: WheelEvent): void {
    event.preventDefault();
    const anchor = pointOf(event);
    viewport = zoomViewportAt(viewport, Math.exp(-event.deltaY * 0.0015), anchor, size);
    scheduleViewport();
  }

  function fitAll(): void {
    if (cards.length === 0) {
      viewport = DEFAULT_VIEWPORT;
      return;
    }
    viewport = fitViewport(cardsBounds(cards), size, 64);
    scheduleViewport();
  }

  function handleKeydown(event: KeyboardEvent): void {
    const panStep = 48;
    switch (event.key) {
      case 'ArrowLeft':
        viewport = panViewport(viewport, panStep, 0);
        break;
      case 'ArrowRight':
        viewport = panViewport(viewport, -panStep, 0);
        break;
      case 'ArrowUp':
        viewport = panViewport(viewport, 0, panStep);
        break;
      case 'ArrowDown':
        viewport = panViewport(viewport, 0, -panStep);
        break;
      case '0':
        fitAll();
        return;
      case 'Escape':
        connectMode = false;
        connectFrom = null;
        notice = '';
        selected = [];
        break;
      case 'Backspace':
      case 'Delete': {
        if (connectFrom || selected.length === 0) return;
        event.preventDefault();
        const removal = edges.filter(
          (edge) => selected.includes(edge.from) || selected.includes(edge.to),
        );
        edges = edges.filter((edge) => !removal.includes(edge));
        selected = [];
        void Promise.all(
          removal.map((edge) => backend?.removeEdge(dbPath, noteId, edge.from, edge.to)),
        ).catch(() => undefined);
        break;
      }
      default:
        return;
    }
    event.preventDefault();
    if (event.key.startsWith('Arrow')) scheduleViewport();
  }

  /* ---------------------------------------------------------------------- */
  /* Lifecycle                                                              */
  /* ---------------------------------------------------------------------- */

  // The backend and the savers are bound to one (dbPath, noteId) pair; a note
  // switch flushes the old pending writes first so nothing lands on the wrong
  // note.
  $effect(() => {
    const db = dbPath;
    const note = noteId;
    const provided = api;
    untrack(() => {
      backend = provided ?? whiteboardApi();
      const previous = loadedKey;
      if (previous && previous !== `${db}\u0000${note}`) {
        void placementsSaver?.flush();
        void viewportSaver?.flush();
      }
      makeSavers(backend, db, note);
      void load(note);
    });
    return () => {
      void placementsSaver?.flush();
      void viewportSaver?.flush();
    };
  });

  // The Markdown changed under a stable note (an editor save, or the note was
  // edited elsewhere): re-derive the sections and re-seed placements so every
  // current section has a card. Existing placements keep their coordinates;
  // sections that appeared get an auto position; sections that vanished drop
  // out of `placements` (the core keeps their rows as orphans).
  $effect(() => {
    const md = markdown;
    untrack(() => {
      if (status !== 'ready') return;
      const next = seedPlacements(sectionsOf(md), placements);
      const unchanged =
        next.length === placements.length &&
        next.every((placement, index) => {
          const current = placements[index];
          return (
            current &&
            current.anchor === placement.anchor &&
            current.x === placement.x &&
            current.y === placement.y
          );
        });
      if (!unchanged) placements = next;
      const live = new Set(next.map((placement) => placement.anchor));
      stored = new Set([...stored].filter((anchor) => live.has(anchor)));
    });
  });

  let resizeObserver: ResizeObserver | null = null;

  function applySize(): void {
    const element = stage ?? host;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    size = { width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)) };
  }

  $effect(() => {
    const element = stage;
    if (!element || typeof ResizeObserver === 'undefined') return;
    resizeObserver = new ResizeObserver(() => applySize());
    resizeObserver.observe(element);
    applySize();
    return () => {
      resizeObserver?.disconnect();
      resizeObserver = null;
    };
  });

  // Wheel must be non-passive so zooming does not scroll the shell.
  $effect(() => {
    const element = stage;
    if (!element) return;
    const handler = (event: WheelEvent): void => handleWheel(event);
    element.addEventListener('wheel', handler, { passive: false });
    return () => element.removeEventListener('wheel', handler);
  });

  onDestroy(() => {
    destroyed = true;
    void placementsSaver?.flush();
    void viewportSaver?.flush();
  });

  const edgeList = $derived(
    edges
      .map((edge) => {
        const from = cards.find((card) => card.anchor === edge.from);
        const to = cards.find((card) => card.anchor === edge.to);
        if (!from || !to) return null;
        const geometry = edgeGeometry(from, to);
        if (!geometry) return null;
        return { edge, geometry };
      })
      .filter((item): item is { edge: Edge; geometry: ReturnType<typeof edgeGeometry> & object } => item !== null),
  );

  const summary = $derived(
    `${cards.length} 张卡片，${edges.length} 条连线${selected.length ? `，已选 ${selected.length} 张` : ''}`,
  );
</script>

<section class="whiteboard" bind:this={host} data-status={status} aria-label="白板">
  <header class="whiteboard-toolbar">
    <span class="title">白板</span>
    <span class="counts">{summary}</span>
    {#if readOnly}
      <span class="badge warn">只读（未接入布局存储）</span>
    {/if}
    {#if connectMode}
      <span class="badge connect">连线中{connectFrom ? '（已选起点）' : ''}</span>
    {/if}
    {#if orphans.length > 0}
      <span class="badge warn" title="这些章节已被删除，布局仍保留">{orphans.length} 个孤儿</span>
    {/if}
    <span class="spacer"></span>
    {#if orphans.length > 0}
      <button type="button" onclick={() => void pruneOrphans()} disabled={status !== 'ready' || readOnly}>
        清理孤儿布局
      </button>
    {/if}
    <button type="button" onclick={fitAll} disabled={status !== 'ready'}>适应视图</button>
    <button
      type="button"
      aria-pressed={connectMode}
      onclick={toggleConnectMode}
      disabled={status !== 'ready' || readOnly}>连线</button
    >
    {#if onswitch}
      <button type="button" onclick={() => onswitch?.()}>切换到编辑器</button>
    {/if}
  </header>

  <!-- The stage is a single custom interactive surface: it owns the pointer
       gestures (pan/drag/marquee) and the keyboard pan/zoom. This is the
       documented ARIA pattern for a canvas-style application, so the two
       non-interactive-element hints below are expected. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    class="whiteboard-stage"
    bind:this={stage}
    role="application"
    tabindex="0"
    aria-label={summary}
    onpointerdown={handleSurfacePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerCancel}
    onkeydown={handleKeydown}
  >
    <div class="whiteboard-world" bind:this={world} style:transform={worldTransform(viewport, size)}>
      <svg class="whiteboard-edges" aria-hidden="true">
        {#each edgeList as item (item.edge.from + '->' + item.edge.to)}
          <path d={item.geometry.d}></path>
        {/each}
      </svg>
      {#each cards as card (card.anchor)}
        <div
          class="whiteboard-card"
          class:selected={isSelected(card.anchor)}
          class:heading={card.heading}
          class:source-connect={connectFrom === card.anchor}
          style:left="{card.x}px"
          style:top="{card.y}px"
          style:width="{card.width}px"
          style:height="{card.height}px"
          role="button"
          tabindex="-1"
          data-anchor={card.anchor}
          aria-label={card.title}
          onpointerdown={(event) => handleCardPointerDown(event, card)}
          use:trackCard={card.anchor}
        >
          <div class="card-title">{card.title}</div>
          {#if card.text}
            <div class="card-body">{card.text}</div>
          {/if}
          <div class="card-kind">{card.level > 0 ? `H${card.level}` : '正文'}</div>
        </div>
      {/each}
    </div>

    {#if marquee}
      <div
        class="whiteboard-marquee"
        style:left="{marquee.x}px"
        style:top="{marquee.y}px"
        style:width="{marquee.width}px"
        style:height="{marquee.height}px"
      ></div>
    {/if}

    {#if status !== 'ready'}
      <p class="whiteboard-state" class:error={status === 'error'}>
        {#if status === 'loading'}
          正在读取白板布局…
        {:else}
          白板加载失败：{error}
        {/if}
      </p>
    {:else if needsSections}
      <div class="whiteboard-guide">
        <p>正文的每个章节会变成卡片。</p>
        {#if onswitch}
          <button type="button" onclick={onswitch}>返回正文添加标题</button>
        {/if}
      </div>
    {/if}
  </div>

  <p class="whiteboard-hint">
    {notice || '拖动卡片摆放 · 拖空白处平移 · 滚轮缩放 · Shift+拖动框选 · 连线按钮后点两张卡片 · 0 适应视图 · Delete 删除所选连线'}
  </p>
</section>

<style>
  .whiteboard {
    display: flex;
    width: 100%;
    height: 100%;
    min-height: 360px;
    flex-direction: column;
    background: var(--color-bg, #0d0d0f);
    color: var(--color-text, #e6e6e8);
    font-family: var(--font-sans, system-ui, sans-serif);
  }

  .whiteboard-toolbar {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2, 8px);
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-bottom: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    background: var(--color-surface, #161618);
  }

  .title {
    font-size: var(--text-sm, 12px);
    font-weight: var(--weight-semibold, 600);
  }

  .counts {
    color: var(--color-text-muted, #8a8a90);
    font-size: var(--text-xs, 11px);
    font-variant-numeric: tabular-nums;
  }

  .badge {
    padding: 0 var(--space-2, 8px);
    border-radius: var(--radius-pill, 999px);
    background: var(--color-accent-soft, rgba(59, 130, 246, 0.16));
    color: var(--color-accent, #3b82f6);
    font-size: var(--text-xs, 11px);
    line-height: var(--control-height-sm, 24px);
  }

  .badge.warn {
    background: var(--color-warning-soft, rgba(234, 179, 8, 0.16));
    color: var(--color-warning, #eab308);
  }

  .badge.connect {
    background: var(--color-warning-soft, rgba(234, 179, 8, 0.16));
    color: var(--color-warning, #eab308);
  }

  .spacer {
    flex: 1 1 auto;
  }

  .whiteboard-toolbar button {
    height: var(--control-height-sm, 24px);
    padding: 0 var(--space-3, 12px);
    border: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    border-radius: var(--radius-control, 6px);
    background: var(--color-surface-raised, #1b1b1f);
    color: var(--color-text, #e6e6e8);
    font: var(--weight-medium, 500) var(--text-sm, 12px) / 1 var(--font-sans, system-ui, sans-serif);
    cursor: pointer;
  }

  .whiteboard-toolbar button[aria-pressed='true'] {
    border-color: var(--color-accent, #3b82f6);
    background: var(--color-accent-soft, rgba(59, 130, 246, 0.16));
    color: var(--color-accent, #3b82f6);
  }

  .whiteboard-toolbar button:disabled {
    color: var(--color-text-subtle, #5a5a60);
    cursor: not-allowed;
  }

  .whiteboard-stage {
    position: relative;
    flex: 1 1 auto;
    min-height: 280px;
    overflow: hidden;
    outline: none;
    touch-action: none;
    cursor: grab;
    background-image: radial-gradient(var(--color-border, #2a2a2e) 1px, transparent 1px);
    background-size: 24px 24px;
  }

  .whiteboard-stage:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--color-focus-ring, #3b82f6);
    outline-offset: calc(-1 * var(--focus-ring-width, 2px));
  }

  .whiteboard-world {
    position: absolute;
    top: 0;
    left: 0;
    width: 1px;
    height: 1px;
    transform-origin: 0 0;
    will-change: transform;
  }

  .whiteboard-edges {
    position: absolute;
    top: 0;
    left: 0;
    width: 1px;
    height: 1px;
    overflow: visible;
    pointer-events: none;
  }

  .whiteboard-edges path {
    fill: none;
    stroke: var(--color-border-strong, #3a3a40);
    stroke-width: 2;
  }

  .whiteboard-card {
    position: absolute;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: var(--space-3, 12px);
    border: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    border-radius: var(--radius-card, 10px);
    background: var(--color-surface, #161618);
    color: var(--color-text, #e6e6e8);
    font-size: var(--text-sm, 12px);
    line-height: var(--line-normal, 1.5);
    cursor: grab;
    overflow: hidden;
    user-select: none;
    contain: content;
  }

  .whiteboard-card.heading {
    border-color: var(--color-accent, #3b82f6);
  }

  .whiteboard-card.selected {
    border-color: var(--color-accent, #3b82f6);
    box-shadow: 0 0 0 2px var(--color-accent-soft, rgba(59, 130, 246, 0.35));
  }

  .whiteboard-card.source-connect {
    border-style: dashed;
    border-color: var(--color-warning, #eab308);
  }

  .card-title {
    font-weight: var(--weight-semibold, 600);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .card-body {
    flex: 1 1 auto;
    overflow: hidden;
    color: var(--color-text-muted, #8a8a90);
    white-space: pre-wrap;
  }

  .card-kind {
    color: var(--color-text-subtle, #5a5a60);
    font-size: var(--text-xs, 11px);
  }

  .whiteboard-marquee {
    position: absolute;
    border: var(--border-width, 1px) dashed var(--color-accent, #3b82f6);
    background: var(--color-accent-soft, rgba(59, 130, 246, 0.16));
    pointer-events: none;
  }

  .whiteboard-guide {
    position: absolute;
    inset-inline: var(--space-3);
    inset-block-end: var(--space-3);
    margin-inline: auto;
    width: fit-content;
    max-width: calc(100% - 2 * var(--space-3));
    padding: var(--space-3) var(--space-4);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-card);
    background: var(--color-surface);
    color: var(--color-text);
    box-shadow: var(--shadow-sm);
    text-align: center;
  }

  .whiteboard-guide p { margin: 0 0 var(--space-2); }

  .whiteboard-guide button {
    min-height: var(--control-height-sm);
    padding-inline: var(--space-3);
    border-radius: var(--radius-control);
    background: var(--color-accent);
    color: var(--color-accent-contrast);
  }

  .whiteboard-guide button:hover { background: var(--color-accent-hover); }

  .whiteboard-state {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    margin: 0;
    padding: var(--space-4, 16px);
    color: var(--color-text-muted, #8a8a90);
    font-size: var(--text-sm, 12px);
    text-align: center;
    pointer-events: none;
  }

  .whiteboard-state.error {
    color: var(--color-danger, #ef4444);
  }

  .whiteboard-hint {
    flex: none;
    margin: 0;
    padding: var(--space-1, 4px) var(--space-3, 12px);
    border-top: var(--border-width, 1px) solid var(--color-border, #2a2a2e);
    color: var(--color-text-subtle, #5a5a60);
    font-size: var(--text-xs, 11px);
  }
</style>
