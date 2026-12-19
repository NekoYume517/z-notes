import { showToast } from '../../components/toast';
import { useLayoutEffect, useReducer, useState } from 'react';
import './Whiteboard.css';
import { panViewport, zoomViewportAt, normalizeViewport, fitViewport } from './camera';
import { buildCards, seedPlacements } from './layout';
import { sectionsOf } from './sections';
import { cardsBounds, marqueeSelection, normaliseRect, worldTransform, edgeGeometry } from './scene';
import { createSaveScheduler, type SaveScheduler } from './scheduler';
import { isBackendMissing, loadSnapshot, whiteboardApi, type WhiteboardApi } from './whiteboardApi';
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

function createBoard({ dbPath, noteId, markdown, api }: Props, refresh: () => void) {
  let stage: HTMLElement | null = null;
  let world: HTMLElement | null = null;
  let status: Status = 'loading';
  let error = '';
  let viewport = DEFAULT_VIEWPORT;
  let size: Size = { width: 1, height: 1 };
  let placements: CardPlacement[] = [];
  let edges: Edge[] = [];
  let orphans: string[] = [];
  let stored = new Set<string>();
  let selected: string[] = [];
  let marquee: { x: number; y: number; width: number; height: number } | null = null;
  let connectMode = false;
  let connectFrom: string | null = null;
  let notice = '';
  let readOnly = false;
  let sections = sectionsOf(markdown);
  let cards: Card[] = [];
  let gesture: Gesture | null = null;
  const elements = new Map<string, HTMLElement>();
  let placementsSaver: SaveScheduler<CardPlacement[]> | null = null;
  let viewportSaver: SaveScheduler<Viewport> | null = null;
  let backend: WhiteboardApi | null = null;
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
          showToast(`布局保存失败：${cause instanceof Error ? cause.message : String(cause)}`, 'error');
        }
      } finally {
        if (!destroyed) refresh();
      }
    });
    viewportSaver = createSaveScheduler<Viewport>(async (value) => {
      try {
        await current.saveViewport(db, note, value);
      } catch (cause) {
        if (!isBackendMissing(cause)) {
          showToast(`视图保存失败：${cause instanceof Error ? cause.message : String(cause)}`, 'error');
        }
      } finally {
        if (!destroyed) refresh();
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
      showToast(pruned.length > 0 ? `已清理 ${pruned.length} 个孤儿布局` : '没有可清理的孤儿布局', pruned.length ? 'success' : 'info');
    } catch (cause) {
      if (!isBackendMissing(cause)) {
        showToast(`清理失败：${cause instanceof Error ? cause.message : String(cause)}`, 'error');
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
      showToast('不能把卡片连到它自己', 'warning');
      notice = '点击一张卡片作为起点，再点另一张完成连线（Esc 取消）';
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
          showToast(`连线失败：${cause instanceof Error ? cause.message : String(cause)}`, 'error');
        }
      }
    })().finally(refresh);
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
        const removal = edges.filter((edge) => selected.includes(edge.from) || selected.includes(edge.to));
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

  function update(md: string) {
    if (md === markdown) return;
    markdown = md;
    sections = sectionsOf(md);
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
    refresh();
  }
  function mount() {
    destroyed = false;
    backend = api ?? whiteboardApi();
    makeSavers(backend, dbPath, noteId);
    void load(noteId).finally(refresh);
    const element = stage!;
    const resize = () => {
      const { width, height } = element.getBoundingClientRect();
      size = { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
      refresh();
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize);
    observer?.observe(element);
    resize();
    const wheel = (event: WheelEvent) => {
      handleWheel(event);
      refresh();
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => {
      destroyed = true;
      observer?.disconnect();
      element.removeEventListener('wheel', wheel);
      void placementsSaver?.flush();
      void viewportSaver?.flush();
    };
  }
  function render(onswitch: Props['onswitch']) {
    cards = buildCards(sections, placements, { persisted: stored });
    const summary = `${cards.length} 张卡片，${edges.length} 条连线${selected.length ? `，已选 ${selected.length} 张` : ''}`;
    const byAnchor = new Map(cards.map((card) => [card.anchor, card]));
    return (
      <section className="whiteboard" data-status={status} aria-label="白板">
        <header className="whiteboard-toolbar">
          <span className="title">白板</span>
          <span className="counts">{summary}</span>
          {readOnly && <span className="badge warn">只读（未接入布局存储）</span>}
          {connectMode && <span className="badge connect">连线中{connectFrom && '（已选起点）'}</span>}
          {!!orphans.length && <span className="badge warn">{orphans.length} 个章节已删除</span>}
          <span className="spacer" />
          {!!orphans.length && (
            <button
              disabled={status !== 'ready' || readOnly}
              onClick={() => void pruneOrphans().finally(refresh)}
            >
              清理孤儿布局
            </button>
          )}
          <button
            disabled={status !== 'ready'}
            onClick={() => {
              fitAll();
              refresh();
            }}
          >
            适应视图
          </button>
          <button
            aria-pressed={connectMode}
            onClick={() => {
              toggleConnectMode();
              refresh();
            }}
            disabled={status !== 'ready' || readOnly}
          >
            连线
          </button>
          {onswitch && <button onClick={onswitch}>切换到编辑器</button>}
        </header>
        <div
          className="whiteboard-stage"
          role="application"
          aria-label={summary}
          tabIndex={0}
          ref={(node) => {
            stage = node;
          }}
          onPointerDown={(e) => {
            handleSurfacePointerDown(e.nativeEvent);
            refresh();
          }}
          onPointerMove={(e) => {
            if (gesture) {
              handlePointerMove(e.nativeEvent);
              if (gesture.kind !== 'drag') refresh();
            }
          }}
          onPointerUp={(e) => {
            handlePointerUp(e.nativeEvent);
            refresh();
          }}
          onPointerCancel={(e) => {
            handlePointerCancel(e.nativeEvent);
            refresh();
          }}
          onKeyDown={(e) => {
            handleKeydown(e.nativeEvent);
            refresh();
          }}
        >
          <div
            className="whiteboard-world"
            ref={(node) => {
              world = node;
            }}
            style={{ transform: worldTransform(viewport, size) }}
          >
            <svg className="whiteboard-edges" aria-hidden="true">
              {edges.map((edge) => {
                const a = byAnchor.get(edge.from),
                  b = byAnchor.get(edge.to);
                const line = a && b && edgeGeometry(a, b);
                return line && <path key={JSON.stringify([edge.from, edge.to])} d={line.d} />;
              })}
            </svg>
            {cards.map((card) => (
              <div
                key={card.anchor}
                role="button"
                tabIndex={-1}
                data-anchor={card.anchor}
                aria-label={card.title}
                className={[
                  'whiteboard-card',
                  isSelected(card.anchor) && 'selected',
                  card.heading && 'heading',
                  connectFrom === card.anchor && 'source-connect',
                ]
                  .filter(Boolean)
                  .join(' ')}
                ref={(node) => (node ? trackCard(node, card.anchor).destroy : undefined)}
                style={{ left: card.x, top: card.y, width: card.width, height: card.height }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  handleCardPointerDown(e.nativeEvent, card);
                  refresh();
                }}
              >
                <div className="card-title">{card.title}</div>
                {card.text && <div className="card-body">{card.text}</div>}
                <div className="card-kind">{card.level ? 'H' + card.level : '正文'}</div>
              </div>
            ))}
          </div>
          {marquee && (
            <div
              className="whiteboard-marquee"
              style={{ left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height }}
            />
          )}
          {status !== 'ready' ? (
            <p className={'whiteboard-state' + (status === 'error' ? ' error' : '')}>
              {status === 'loading' ? '正在读取白板布局…' : '白板加载失败：' + error}
            </p>
          ) : (
            !sections.some((s) => s.level > 0) && (
              <div className="whiteboard-guide">
                <p>正文的每个章节会变成卡片。</p>
                {onswitch && <button onClick={onswitch}>返回正文添加标题</button>}
              </div>
            )
          )}
        </div>
        <p className="whiteboard-hint">
          {notice ||
            '拖动卡片摆放 · 拖空白处平移 · 滚轮缩放 · Shift+拖动框选 · 连线按钮后点两张卡片 · 0 适应视图 · Delete 删除所选连线'}
        </p>
      </section>
    );
  }
  return { render, mount, update };
}

function BoardSession(props: Props) {
  const [, refresh] = useReducer((n) => n + 1, 0);
  const [board] = useState(() => createBoard(props, refresh));
  useLayoutEffect(board.mount, [board]);
  useLayoutEffect(() => board.update(props.markdown), [board, props.markdown]);
  return board.render(props.onswitch);
}

export default function Whiteboard(props: Props) {
  return <BoardSession key={JSON.stringify([props.dbPath, props.noteId])} {...props} />;
}
