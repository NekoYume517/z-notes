/**
 * Remote collaborator overlay: coloured caret, collapsed dot, hover detail
 * and selection highlight for every online peer (plus the text-only presence
 * rail).
 *
 * * A non-empty remote selection is drawn as one translucent rectangle per
 *   line box (`.remote-cursor-selection`), tinted with the peer's colour.
 * * The caret itself is only a coloured bar spanning the real line height —
 *   no permanent name label covering the text. A small 75%-opaque dot sits at
 *   its top-right corner; moving the pointer onto the dot (or its detail)
 *   smoothly expands a 75%-opaque detail card just right of the caret top
 *   showing who is editing (account name + device).
 * * The caret glides between positions with WAAPI, reusing the local typing
 *   caret's curve and distance-based duration. Rapid updates cancel the old
 *   animation and continue from the caret's currently drawn point. The dot and
 *   detail travel with the caret; the caret bar alone does the landing scale
 *   settle so the detail text is never stretched.
 * * A peer leaving (or a selection collapsing) fades out instead of snapping
 *   away, and a new selection fades in (120–160 ms).
 * * `prefers-reduced-motion: reduce` skips WAAPI and the CSS expand/retract
 *   transitions (states swap directly); without geometry (jsdom) nothing is
 *   placed and nothing throws.
 */
import { useEffect, useLayoutEffect, useReducer, useRef, useState, type CSSProperties } from 'react';
import './RemoteCursors.css';
import type { Presence } from './collabModel';
import { presenceSummary } from './collabModel';
import { FIND_EASE, findEase, interpolateCaretPoint } from '../editor/findMotion';
import { TYPE_CARET_EASE, typeCaretDuration } from '../editor/typeMotion';
import { motionPrefersReduced } from '../editor/structuralMotion';

interface Point {
  left: number;
  top: number;
  /** Caret line height; optional for legacy `{left, top}` callers. */
  height?: number;
}

/** One line-box of a remote selection, relative to the editor root. */
export interface RemoteRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Caret + selection geometry resolved for one collaborator. */
export interface RemotePosition {
  caret: { left: number; top: number; height?: number } | null;
  selection?: readonly RemoteRect[];
}

interface CaretPoint {
  left: number;
  top: number;
  height: number;
}

interface PeerView {
  item: Presence;
  caret: CaretPoint | null;
  selection: readonly RemoteRect[];
}

interface Props {
  presence: readonly Presence[];
  /**
   * Resolve a collaborator to editor-root coordinates: either the full
   * `{ caret, selection }` geometry or a legacy `{ left, top }` caret point.
   */
  positions?: (presence: Presence) => Point | RemotePosition | null;
}

export const REMOTE_CARET_FADE_IN_MS = 140;
export const REMOTE_CARET_FADE_OUT_MS = 120;
export const REMOTE_SELECTION_FADE_MS = 140;
export const REMOTE_SELECTION_FADE_OUT_MS = 120;
export const REMOTE_DETAIL_FADE_IN_MS = 180;
export const REMOTE_DETAIL_FADE_OUT_MS = 180;
const LEGACY_CARET_HEIGHT = 22;
const EPSILON = 0.5;

/** ScaleY settle for the caret bar itself (never the name label). */
function caretScaleKeyframes(fromHeight: number, toHeight: number): Keyframe[] {
  const scaleFrom =
    fromHeight > 0 && toHeight > 0 ? Math.min(2, Math.max(0.5, fromHeight / toHeight)) : 1;
  return [
    { transform: `scaleY(${scaleFrom})`, offset: 0 },
    { transform: 'scaleY(1.05)', offset: 0.78 },
    { transform: 'scaleY(1)', offset: 1 },
  ];
}

function isGeometry(value: Point | RemotePosition | null): value is RemotePosition {
  return !!value && typeof value === 'object' && 'caret' in value;
}

function toPeerView(item: Presence, value: Point | RemotePosition | null): PeerView | null {
  if (!value) return null;
  if (isGeometry(value)) {
    const caret = value.caret;
    return {
      item,
      caret: caret
        ? {
            left: caret.left,
            top: caret.top,
            height: caret.height && caret.height > 0 ? caret.height : LEGACY_CARET_HEIGHT,
          }
        : null,
      selection: Array.isArray(value.selection) ? value.selection : [],
    };
  }
  return {
    item,
    caret: {
      left: value.left,
      top: value.top,
      height: value.height && value.height > 0 ? value.height : LEGACY_CARET_HEIGHT,
    },
    selection: [],
  };
}

interface AnimationLike {
  cancel?: () => void;
}

interface Flight {
  start: CaretPoint;
  end: CaretPoint;
  startedAt: number;
  duration: number;
}

interface CaretMotion {
  point: CaretPoint;
  flight: Flight | null;
  /** Running animations: the cursor translate, the caret scale, fade-ins. */
  animations: AnimationLike[];
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function reduced(): boolean {
  return motionPrefersReduced();
}

function playAnimate(
  el: Element | null | undefined,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
): AnimationLike | null {
  if (!el || reduced()) return null;
  const animate = (el as HTMLElement).animate;
  if (typeof animate !== 'function') return null;
  try {
    return animate.call(el as HTMLElement, keyframes, options) as unknown as AnimationLike;
  } catch {
    return null;
  }
}

function samePoint(a: CaretPoint, b: CaretPoint): boolean {
  return (
    Math.abs(a.left - b.left) < EPSILON &&
    Math.abs(a.top - b.top) < EPSILON &&
    Math.abs(a.height - b.height) < EPSILON
  );
}

function rectSignature(rect: RemoteRect): string {
  return `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)}`;
}

/**
 * One remote caret: the coloured bar (height = the real line height), a small
 * dot at its top-right, and a hover/focus detail card showing who is editing.
 * The detail only appears while the pointer is over the dot/card or the dot
 * has keyboard focus, so the body text stays unobstructed.
 */
interface RemoteCursorProps {
  clientId: number;
  displayName: string;
  device?: string;
  color: string;
  caret: CaretPoint;
}

function RemoteCursor({ clientId, displayName, device, color, caret }: RemoteCursorProps) {
  const [open, setOpen] = useState(false);
  const name = displayName || '用户 ' + clientId;
  return (
    <span
      className={'cursor' + (open ? ' open' : '')}
      data-client-id={clientId}
      data-open={open ? 'true' : 'false'}
      style={
        {
          left: caret.left,
          top: caret.top,
          height: caret.height,
          '--cursor-color': color,
        } as CSSProperties
      }
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <span className="caret" aria-hidden="true" />
      <span
        className="remote-cursor-dot"
        role="img"
        tabIndex={0}
        aria-label={'协作者：' + name + (device ? '（' + device + '）' : '')}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => {
          // Pressing the dot must not move the local caret or steal focus
          // from the editor.
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false);
        }}
      />
      <span className="remote-cursor-detail" role="tooltip">
        <span className="remote-cursor-name">{name}</span>
        {device && <span className="remote-cursor-device">{device}</span>}
      </span>
    </span>
  );
}

interface SelectionRectProps {
  rect: RemoteRect;
  color: string;
  /** `true` for a rect kept briefly after the selection collapsed. */
  ghost?: boolean;
  index: number;
  clientId: number;
}

function SelectionRect({ rect, color, ghost, index, clientId }: SelectionRectProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const signature = rectSignature(rect);
  useEffect(() => {
    if (ghost) return;
    const el = ref.current;
    playAnimate(
      el,
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: REMOTE_SELECTION_FADE_MS, easing: TYPE_CARET_EASE, fill: 'both' },
    );
    // A geometry change restarts the soft fade on the same line element.
  }, [signature, ghost]);
  return (
    <div
      ref={ref}
      className={'remote-cursor-selection' + (ghost ? ' leaving' : '')}
      data-client-id={clientId}
      data-line={index}
      aria-hidden="true"
      style={
        {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          '--cursor-color': color,
        } as CSSProperties
      }
    />
  );
}

export default function RemoteCursors({ presence, positions }: Props) {
  const [, forceRender] = useReducer((n: number) => n + 1, 0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  /** Drawn caret point / running flight per live client id. */
  const motionRef = useRef<Map<number, CaretMotion>>(new Map());
  /** Last live view per client id (kept while fading out). */
  const lastViewsRef = useRef<Map<number, PeerView>>(new Map());
  /** Peers that just left: rendered while their fade-out runs. */
  const leavingRef = useRef<Map<number, PeerView>>(new Map());
  /** Live peers whose selection just collapsed: rects fading out. */
  const selectionGhostsRef = useRef<Map<number, readonly RemoteRect[]>>(new Map());
  /** Last live selection per client id, for change detection. */
  const selectionRef = useRef<Map<number, readonly RemoteRect[]>>(new Map());
  /** Running fade-out animations for peers / collapsed selections. */
  const fadeAnimsRef = useRef<Map<string, AnimationLike>>(new Map());
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const reducedMotion = reduced();

  // Resolve the live peers for this render.
  const views: PeerView[] = [];
  for (const item of presence) {
    const view = toPeerView(item, positions?.(item) ?? null);
    if (view) views.push(view);
  }
  const liveIds = new Set(views.map((view) => view.item.clientId));

  // Derive the retention state synchronously so a disappearing peer (or
  // selection) stays on screen on the very render that drops it, letting the
  // layout effect below animate it out before removal.
  if (!reducedMotion) {
    for (const view of views) leavingRef.current.delete(view.item.clientId);
    for (const [id, view] of lastViewsRef.current) {
      if (!liveIds.has(id)) leavingRef.current.set(id, view);
    }
  } else {
    leavingRef.current.clear();
    selectionGhostsRef.current.clear();
  }
  for (const view of views) {
    const id = view.item.clientId;
    const previous = selectionRef.current.get(id);
    if (!reducedMotion && previous && previous.length > 0 && view.selection.length === 0) {
      selectionGhostsRef.current.set(id, previous);
    } else if (view.selection.length > 0) {
      selectionGhostsRef.current.delete(id);
    }
    selectionRef.current.set(id, view.selection);
    lastViewsRef.current.set(id, view);
  }
  for (const id of [...selectionGhostsRef.current.keys()]) {
    if (!liveIds.has(id)) selectionGhostsRef.current.delete(id);
  }

  // Render live peers first, then retained leaving peers.
  const rendered: PeerView[] = [...views];
  for (const [id, view] of leavingRef.current) {
    if (!liveIds.has(id)) rendered.push(view);
  }

  const schedule = (key: string, delay: number, run: () => void): void => {
    if (timersRef.current.has(key)) return;
    const timer = setTimeout(() => {
      timersRef.current.delete(key);
      run();
    }, delay);
    timersRef.current.set(key, timer);
  };

  useEffect(() => {
    for (const id of [...lastViewsRef.current.keys()]) {
      if (!liveIds.has(id)) lastViewsRef.current.delete(id);
    }
    for (const id of [...selectionRef.current.keys()]) {
      if (!liveIds.has(id)) selectionRef.current.delete(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presence, positions]);

  useEffect(
    () => () => {
      for (const timer of timersRef.current.values()) clearTimeout(timer);
      timersRef.current.clear();
      for (const animation of fadeAnimsRef.current.values()) animation.cancel?.();
      fadeAnimsRef.current.clear();
      for (const motion of motionRef.current.values()) {
        for (const running of motion.animations) running.cancel?.();
      }
      motionRef.current.clear();
    },
    [],
  );

  // After each commit: glide carets, fade in/out peers and selections.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    // 1. Live carets.
    for (const view of views) {
      const id = view.item.clientId;
      const point = view.caret;
      if (!point) {
        motionRef.current.delete(id);
        continue;
      }
      const el = root.querySelector<HTMLElement>(`.cursor[data-client-id="${id}"]`);
      const caretEl = el?.querySelector<HTMLElement>('.caret') ?? null;
      const motion = motionRef.current.get(id) ?? null;
      if (!motion) {
        // First appearance: fade in on the spot, no flight across the page.
        // The wrapper only fades; the caret bar does the scale settle so the
        // name label is never squashed.
        const fade = playAnimate(
          el,
          [{ opacity: 0 }, { opacity: 1 }],
          { duration: REMOTE_CARET_FADE_IN_MS, easing: TYPE_CARET_EASE, fill: 'both' },
        );
        const grow = playAnimate(
          caretEl,
          [{ transform: 'scaleY(0.85)' }, { transform: 'scaleY(1)' }],
          { duration: REMOTE_CARET_FADE_IN_MS, easing: TYPE_CARET_EASE, fill: 'both' },
        );
        motionRef.current.set(id, {
          point,
          flight: null,
          animations: [fade, grow].filter((a): a is AnimationLike => a !== null),
        });
        continue;
      }
      // Where the caret is drawn right now (mid-flight aware).
      let drawn = motion.point;
      if (motion.flight && !reducedMotion) {
        const elapsed = Math.max(0, nowMs() - motion.flight.startedAt);
        const progress =
          motion.flight.duration > 0 ? Math.min(1, elapsed / motion.flight.duration) : 1;
        drawn = interpolateCaretPoint(
          motion.flight.start,
          motion.flight.end,
          findEase(progress),
        );
      }
      if (motion.flight && samePoint(motion.flight.end, point)) continue;
      if (!motion.flight && samePoint(motion.point, point)) continue;
      for (const running of motion.animations) running.cancel?.();
      const dx = drawn.left - point.left;
      const dy = drawn.top - point.top;
      const heightChanged = Math.abs(drawn.height - point.height) >= EPSILON;
      if (Math.abs(dx) < EPSILON && Math.abs(dy) < EPSILON && !heightChanged) {
        motionRef.current.set(id, { point, flight: null, animations: [] });
        continue;
      }
      const distance = Math.hypot(dx, dy);
      const duration = typeCaretDuration(distance);
      const timing: KeyframeAnimationOptions = {
        duration,
        easing: TYPE_CARET_EASE,
        fill: 'both',
      };
      // The wrapper glides (carrying the name label), while the caret bar
      // alone scales from its old line height and settles at the landing
      // point — a scale on the wrapper would stretch the label text.
      const glide = playAnimate(
        el,
        [
          { transform: `translate(${dx}px, ${dy}px)`, offset: 0 },
          { transform: 'translate(0px, 0px)', offset: 1 },
        ],
        timing,
      );
      const settle = playAnimate(
        caretEl,
        caretScaleKeyframes(drawn.height, point.height),
        timing,
      );
      const animations = [glide, settle].filter((a): a is AnimationLike => a !== null);
      motionRef.current.set(id, {
        point,
        flight: glide
          ? { start: drawn, end: point, startedAt: nowMs(), duration }
          : null,
        animations,
      });
    }
    for (const id of [...motionRef.current.keys()]) {
      if (!liveIds.has(id)) {
        for (const running of motionRef.current.get(id)?.animations ?? []) running.cancel?.();
        motionRef.current.delete(id);
      }
    }

    // A peer that came back mid-fade cancels its fade-out and is drawn fully.
    for (const [key, animation] of [...fadeAnimsRef.current]) {
      if (key.startsWith('peer-') && liveIds.has(Number(key.slice(5)))) {
        animation.cancel?.();
        fadeAnimsRef.current.delete(key);
      }
    }

    // 2. Leaving peers fade out as a group, then unmount.
    for (const [id, view] of [...leavingRef.current]) {
      if (liveIds.has(id)) {
        leavingRef.current.delete(id);
        continue;
      }
      const key = `peer-${id}`;
      if (reducedMotion) {
        leavingRef.current.delete(id);
        continue;
      }
      if (timersRef.current.has(key)) continue;
      const group = root.querySelector<HTMLElement>(`.remote-peer[data-peer-id="${id}"]`);
      const animation = playAnimate(group, [{ opacity: 1 }, { opacity: 0 }], {
        duration: REMOTE_CARET_FADE_OUT_MS,
        easing: FIND_EASE,
        fill: 'both',
      });
      if (animation) fadeAnimsRef.current.set(key, animation);
      schedule(key, REMOTE_CARET_FADE_OUT_MS, () => {
        fadeAnimsRef.current.delete(key);
        leavingRef.current.delete(id);
        forceRender();
      });
      void view;
    }

    // 3. Collapsed selections fade out, then unmount.
    for (const [id, rects] of [...selectionGhostsRef.current]) {
      if (!liveIds.has(id)) {
        selectionGhostsRef.current.delete(id);
        continue;
      }
      const key = `selection-${id}`;
      if (reducedMotion) {
        selectionGhostsRef.current.delete(id);
        continue;
      }
      if (timersRef.current.has(key)) continue;
      const layer = root.querySelector<HTMLElement>(
        `.remote-peer[data-peer-id="${id}"] .remote-cursor-selection.leaving`,
      );
      const animation = playAnimate(layer, [{ opacity: 1 }, { opacity: 0 }], {
        duration: REMOTE_SELECTION_FADE_OUT_MS,
        easing: FIND_EASE,
        fill: 'both',
      });
      if (animation) fadeAnimsRef.current.set(key, animation);
      schedule(key, REMOTE_SELECTION_FADE_OUT_MS, () => {
        fadeAnimsRef.current.delete(key);
        selectionGhostsRef.current.delete(id);
        forceRender();
      });
      void rects;
    }
  });

  const rail = presence.filter((item) => !positions || !toPeerView(item, positions(item) ?? null));
  return (
    <div className="remote-cursors" aria-live="polite" ref={rootRef}>
      {rendered.map(({ item, caret, selection }) => {
        const id = item.clientId;
        const color = item.color;
        const style = { '--cursor-color': color } as CSSProperties;
        const ghosts = selectionGhostsRef.current.get(id) ?? [];
        const leavingPeer = !liveIds.has(id);
        return (
          <div
            className={'remote-peer' + (leavingPeer ? ' leaving' : '')}
            key={id}
            data-peer-id={id}
            style={style}
          >
            {(leavingPeer ? selection : [...selection, ...ghosts]).map((rect, index) => (
              <SelectionRect
                key={(index >= selection.length && !leavingPeer ? 'g' : 'l') + index}
                rect={rect}
                color={color}
                index={index}
                clientId={id}
                ghost={!leavingPeer && index >= selection.length}
              />
            ))}
            {caret && (
              <RemoteCursor
                clientId={id}
                displayName={item.displayName}
                device={item.device}
                color={color}
                caret={caret}
              />
            )}
          </div>
        );
      })}
      <div className="presence-rail" role="status">
        <span className="summary">{presenceSummary(presence)}</span>
        {!!rail.length && (
          <ul className="rail-list">
            {rail.map((item) => (
              <li
                className="rail-item"
                key={item.clientId}
                style={{ '--cursor-color': item.color } as CSSProperties}
              >
                <span className="dot" aria-hidden="true" />
                <span className="rail-name">{item.displayName || '用户 ' + item.clientId}</span>
                {item.section && <span className="rail-section">{item.section}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
