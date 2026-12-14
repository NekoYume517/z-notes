import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import './GraphView.css';
  import { graphApi, isAbortError, loadGraph, refreshGraph, type GraphApi } from './graphApi';
  import { DEFAULT_MAX_NODES, sampleGraph } from './graphLogic';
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
type Status = 'loading' | 'ready' | 'empty' | 'error';

  function describeGraph(current: GraphSample | null, state: Status, message: string): string {
    if (state === 'error') return `关系图加载失败：${message}`;
    if (!current) return '正在读取关系图';
    const base = `${current.nodes.length} / ${current.totalNodes} 个节点，${current.edges.length} 条链接`;
    const focused =
      current.focusId === null ? '' : `，聚焦当前笔记与 ${current.focusNeighbours.length} 个相邻笔记`;
    return `${base}${focused}${current.sampled ? '（已采样）' : ''}`;
  }

function createGraphCanvas(stage: HTMLDivElement, surface: HTMLDivElement, canvas: HTMLCanvasElement,
  onopen: (id: number) => void, publish: (status: Status) => void) {
  const host = stage;
  let size: ViewSize = { width: 1, height: 1 };
  let theme = FALLBACK_SCENE_THEME;
  let hovered: number | null = null;
  let focusOnly = false;
  let sample: GraphSample | null = null;
  let status: Status = 'loading';
  // Non-reactive runtime state: the canvas is painted imperatively.
  let layout: ForceLayout | null = null;
  let camera: Camera = { cx: 0, cy: 0, zoom: 1 };
  let dpr = 1;
  let sized = false;
  let needsFit = true;
  let drag: { id: number; x: number; y: number; moved: boolean } | null = null;
  // The scene painted last; pointer picking reads it instead of rebuilding one.
  let lastScene: Scene | null = null;

  function applySize(): void {
    // The canvas fills the stage (toolbar and hint are outside it), so the
    // stage's box — not the whole component's — is the drawing area.
    const element = stage ?? host;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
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
    publish(status);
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

  // Compute the layout offscreen in bounded batches. Only the final positions
  // are painted, so a pointer target never moves between press and release.
  let pendingFrame = 0;
  let topology = '';

  function cancelLayout(): void {
    if (pendingFrame) cancelAnimationFrame(pendingFrame);
    pendingFrame = 0;
  }

  function applySample(next: GraphSample): void {
    cancelLayout();
    const key = JSON.stringify([
      next.nodes.map(node => node.id),
      next.edges.map(edge => [edge.source, edge.target]),
    ]);
    sample = next;
    hovered = null;
    if (next.nodes.length === 0) {
      layout = null;
      topology = '';
      status = 'empty';
      canvas?.getContext('2d')?.clearRect(0, 0, size.width, size.height);
      draw();
      return;
    }
    if (layout && key === topology) {
      status = 'ready';
      draw();
      return;
    }

    const firstFrame = !layout;
    layout = null;
    lastScene = null;
    status = 'loading';
    const candidate = new ForceLayout(next, { maxSteps: 120 });
    function solve(): void {
      pendingFrame = 0;
      const deadline = performance.now() + 7;
      do {
        candidate.step();
      } while (!candidate.settled && performance.now() < deadline);
      if (!candidate.settled) {
        pendingFrame = requestAnimationFrame(solve);
        return;
      }
      layout = candidate;
      topology = key;
      status = 'ready';
      needsFit = firstFrame;
      if (sized && needsFit) {
        fitAll(false);
        needsFit = false;
      }
      draw();
    }
    solve();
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
    surface?.focus({ preventScroll: true });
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

  function readTheme() {
    theme = resolveSceneTheme(name => getComputedStyle(document.documentElement).getPropertyValue(name));
    draw();
  }
  const observer = new MutationObserver(readTheme);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(applySize);
  resize?.observe(stage);
  const events = new AbortController();
  const { signal } = events;
  canvas.addEventListener('wheel', handleWheel, { passive: false, signal });
  canvas.addEventListener('pointerdown', handlePointerDown, { signal });
  canvas.addEventListener('pointermove', handlePointerMove, { signal });
  canvas.addEventListener('pointerup', handlePointerUp, { signal });
  canvas.addEventListener('pointercancel', handlePointerCancel, { signal });
  canvas.addEventListener('pointerleave', handlePointerLeave, { signal });
  surface.addEventListener('keydown', handleKeydown, { signal });
  readTheme();
  applySize();
  return {
    fitAll, fitFocus, applySample,
    toggle() { toggleFocusOnly(); return focusOnly; },
    destroy() {
      cancelLayout();
      events.abort();
      resize?.disconnect();
      observer.disconnect();
    },
  };
}

export default function GraphView({ dbPath, noteId = null, api = graphApi, maxNodes = DEFAULT_MAX_NODES, onopen }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const view = useRef<ReturnType<typeof createGraphCanvas> | null>(null);
  const open = useRef(onopen);
  open.current = onopen;
  const [graph, setGraph] = useState<GraphData>();
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const [neighbors, showNeighbors] = useState(false);
  const [refresh, reload] = useState(0);
  const sample = useMemo(() => graph ? sampleGraph(graph, { focusId: noteId, maxNodes }) : null, [graph, noteId, maxNodes]);
  const summary = describeGraph(sample, error ? 'error' : status, error);
  const ready = !!sample && status === 'ready' && !error;
  const options = useRef({ focusId: noteId, maxNodes });
  options.current = { focusId: noteId, maxNodes };

  useLayoutEffect(() => {
    const instance = createGraphCanvas(stage.current!, surface.current!, canvas.current!, id => open.current?.(id), setStatus);
    view.current = instance;
    return () => { instance.destroy(); view.current = null; };
  }, []);
  useLayoutEffect(() => {
    if (!sample) return;
    setStatus('loading');
    view.current?.applySample(sample);
  }, [sample]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setGraph(undefined);
    setError('');
    setProgress('');
    const load = refresh ? refreshGraph : loadGraph;
    void load(dbPath, api, {
      ...options.current, signal,
      onProgress: (done, total) => { if (!signal.aborted) setProgress(done + ' / ' + total); },
    }).then(result => {
      if (!signal.aborted) { setProgress(''); setGraph(result.graph); }
    }).catch(reason => {
      if (!signal.aborted && !isAbortError(reason)) setError(String(reason));
    });
    return () => controller.abort();
  }, [dbPath, api, refresh]);

  return <section className="graph-view">
    <header><strong>关系图</strong><small aria-live="polite">{summary}</small>
      <button disabled={!ready && !error && status !== 'empty'} onClick={() => reload(n => n + 1)}>刷新</button>
      <button disabled={!ready} onClick={() => view.current?.fitAll()}>适应视图</button>
      <button disabled={!ready || sample?.focusId == null} aria-pressed={neighbors}
        onClick={() => showNeighbors(view.current?.toggle() ?? false)}>仅看邻居</button>
      <button disabled={!ready || sample?.focusId == null} onClick={() => view.current?.fitFocus()}>聚焦当前笔记</button>
    </header>
    <div className="graph-stage" ref={stage}>
      <div role="application" tabIndex={0} ref={surface} aria-label={summary} style={{visibility: ready ? 'visible' : 'hidden'}}>
        <canvas ref={canvas} aria-hidden="true" />
      </div>
      {!ready && <p role={error ? 'alert' : 'status'}>{error ? summary : sample && status === 'empty'
        ? '还没有可显示的笔记链接。' : '正在读取链接… ' + progress}</p>}
    </div>
    <small>拖拽平移 · 滚轮缩放 · 点击节点打开笔记 · 方向键平移 · 0 适应视图</small>
  </section>;
}
