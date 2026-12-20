/**
 * Motion for the in-editor find / replace bar.
 *
 * Three coordinated pieces of feedback, driven by WAAPI / rAF so React never
 * re-renders per frame:
 *
 *  - smooth scroll: the editor's scroll host eases to the active match over
 *    ~240–320ms (strong ease-out, the same curve as structural motion). A new
 *    request cancels the running loop and starts from the *current* scrollTop,
 *    so rapid typing / stepping never stacks or jitters. The target is
 *    clamped to the scrollable range, and a user wheel / touch scroll cancels
 *    the animation instead of fighting the gesture.
 *  - flying caret: a thin accent bar (`.znote-find-caret`) glides from the
 *    previous active match to the new one; the first appearance fades in
 *    instead of flying, losing matches fades out. When a step interrupts a
 *    running flight the next flight starts from the caret's *current drawn*
 *    point (computed from the flight progress before the old animation is
 *    cancelled), never from the previous target.
 *  - landing pulse: the active highlight gets a very light opacity pulse.
 *
 * Pure geometry / easing helpers are exported for unit tests. Everything is
 * decorative: no document / selection / history changes, every call is guarded
 * so a missing layout (jsdom) or missing WAAPI never throws, and
 * `prefers-reduced-motion: reduce` skips the motion (the scroll and the caret
 * still land on the active match instantly).
 */
import type { EditorView } from 'prosemirror-view';
import { revealBlockAtPos } from './blockReveal';

import { MOTION_EASE, motionPrefersReduced } from './structuralMotion';

export interface FindTarget {
  from: number;
  to: number;
}

export interface FindCaretPoint {
  left: number;
  top: number;
  height: number;
}

export interface FindScrollGeometry {
  /** Viewport-relative top of the active match (`coordsAtPos(...).top`). */
  matchTop: number;
  /** Viewport-relative top of the scroll host. */
  hostTop: number;
  /** Current scroll offset of the scroll host. */
  scrollTop: number;
  /** Visible height of the scroll host (`clientHeight`). */
  viewportHeight: number;
  /** Largest scrollable offset (`scrollHeight - clientHeight`), when known. */
  maxScroll?: number;
}

export interface FindScrollPlan {
  target: number;
  duration: number;
}

export const FIND_EASE = MOTION_EASE;
export const FIND_SCROLL_DURATION_MIN = 240;
export const FIND_SCROLL_DURATION_MAX = 320;
export const FIND_CARET_FLIGHT_MIN = 220;
export const FIND_CARET_FLIGHT_MAX = 420;
export const FIND_CARET_FADE_IN_DURATION = 160;
export const FIND_CARET_FADE_OUT_DURATION = 120;
export const FIND_PULSE_DURATION = 170;

const EPSILON = 0.5;
const SCROLL_DEVIATION = 1.5;

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

function cubicBezierCoordinate(t: number, p1: number, p2: number): number {
  const c = 3 * p1;
  const b = 3 * (p2 - p1) - c;
  const a = 1 - c - b;
  return ((a * t + b) * t + c) * t;
}

function cubicBezierDerivative(t: number, p1: number, p2: number): number {
  const c = 3 * p1;
  const b = 3 * (p2 - p1) - c;
  const a = 1 - c - b;
  return (3 * a * t + 2 * b) * t + c;
}

/** Evaluate the project's strong ease-out `cubic-bezier(0.16, 1, 0.3, 1)`. */
export function findEase(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  const x1 = 0.16;
  const y1 = 1;
  const x2 = 0.3;
  const y2 = 1;
  // Newton iterations on x(t) = progress, falling back to bisection.
  let t = progress;
  for (let i = 0; i < 8; i += 1) {
    const x = cubicBezierCoordinate(t, x1, x2) - progress;
    if (Math.abs(x) < 1e-6) return cubicBezierCoordinate(t, y1, y2);
    const dx = cubicBezierDerivative(t, x1, x2);
    if (Math.abs(dx) < 1e-6) break;
    t = Math.min(1, Math.max(0, t - x / dx));
  }
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i += 1) {
    t = (lo + hi) / 2;
    const x = cubicBezierCoordinate(t, x1, x2);
    if (Math.abs(x - progress) < 1e-6) break;
    if (x < progress) lo = t;
    else hi = t;
  }
  return cubicBezierCoordinate(t, y1, y2);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Scroll duration grows gently with distance and is capped at 320ms. */
export function findScrollDuration(distance: number): number {
  const d = Number.isFinite(distance) ? Math.abs(distance) : 0;
  return Math.round(
    clamp(FIND_SCROLL_DURATION_MIN + d * 0.1, FIND_SCROLL_DURATION_MIN, FIND_SCROLL_DURATION_MAX),
  );
}

/** Caret flight duration grows with the travel distance, capped at 420ms. */
export function findCaretFlightDuration(distance: number): number {
  const d = Number.isFinite(distance) ? Math.abs(distance) : 0;
  return Math.round(
    clamp(FIND_CARET_FLIGHT_MIN + d * 0.08, FIND_CARET_FLIGHT_MIN, FIND_CARET_FLIGHT_MAX),
  );
}

/**
 * Where the scroll host should rest for the active match, or null when no
 * scrolling is needed. Keeps the original placement rule: leave the third of
 * the viewport above the match; a match already on the first screen when
 * scrollTop is 0 needs nothing. The target never exceeds `maxScroll`.
 */
export function findScrollPlan(geometry: FindScrollGeometry): FindScrollPlan | null {
  const { matchTop, hostTop, scrollTop, viewportHeight, maxScroll } = geometry;
  if (!Number.isFinite(matchTop) || !Number.isFinite(hostTop) || !Number.isFinite(scrollTop)) {
    return null;
  }
  if (!(viewportHeight > 0)) return null;
  const top = matchTop - hostTop + scrollTop;
  if (scrollTop === 0 && top < viewportHeight) return null;
  let target = Math.max(0, top - viewportHeight / 3);
  if (typeof maxScroll === 'number' && Number.isFinite(maxScroll) && maxScroll >= 0) {
    target = Math.min(target, maxScroll);
  }
  const distance = Math.abs(target - scrollTop);
  if (distance < 1) return null;
  return { target, duration: findScrollDuration(distance) };
}

/** Caret point in `.znote-editor` coordinates from viewport coords + root rect. */
export function caretPointFromCoords(
  coords: { left: number; top: number; bottom: number },
  rootRect: { left: number; top: number },
): FindCaretPoint | null {
  if (
    !Number.isFinite(coords?.left) ||
    !Number.isFinite(coords?.top) ||
    !Number.isFinite(coords?.bottom) ||
    !Number.isFinite(rootRect?.left) ||
    !Number.isFinite(rootRect?.top)
  ) {
    return null;
  }
  const height = coords.bottom - coords.top;
  if (!(height > 0)) return null;
  return {
    left: coords.left - rootRect.left,
    top: coords.top - rootRect.top,
    height,
  };
}

/** Interpolate a caret point at eased progress `t`. */
export function interpolateCaretPoint(
  from: FindCaretPoint,
  to: FindCaretPoint,
  eased: number,
): FindCaretPoint {
  const t = clamp(eased, 0, 1);
  return {
    left: from.left + (to.left - from.left) * t,
    top: from.top + (to.top - from.top) * t,
    height: from.height + (to.height - from.height) * t,
  };
}

/** Measure the caret point for a document position; null without layout. */
export function measureCaretPoint(
  view: EditorView,
  pos: number,
  rootEl: HTMLElement | null | undefined,
): FindCaretPoint | null {
  try {
    const root = rootEl ?? (view.dom as HTMLElement);
    const rect = root.getBoundingClientRect();
    const coords = view.coordsAtPos(pos);
    return caretPointFromCoords(coords, rect);
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

interface AnimationLike {
  cancel?: () => void;
  addEventListener?: (type: string, listener: () => void) => void;
}

export interface FindMotionDeps {
  /** Create a WAAPI animation (defaults to `el.animate`). */
  animate?: (
    el: HTMLElement,
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions,
  ) => AnimationLike | null;
  requestFrame?: (callback: FrameRequestCallback) => number;
  cancelFrame?: (handle: number) => void;
  /** Current time used for flight interpolation (defaults to performance.now). */
  now?: () => number;
  reduced?: () => boolean;
  measure?: (
    view: EditorView,
    pos: number,
    rootEl: HTMLElement | null | undefined,
  ) => FindCaretPoint | null;
}

export interface FindMotionControllerOptions {
  getView: () => EditorView | null;
  getRootEl: () => HTMLElement | undefined | null;
  getCaretEl: () => HTMLElement | undefined | null;
  getScrollHost: () => HTMLElement | null;
  deps?: FindMotionDeps;
}

export interface FindMotionNotifyOptions {
  active: FindTarget | null;
  scroll?: boolean;
  pulse?: boolean;
}

export interface FindMotionController {
  notify(options: FindMotionNotifyOptions): void;
  cancelScroll(): void;
  hide(options?: { immediate?: boolean }): void;
  clear(): void;
  destroy(): void;
}

function defaultAnimate(
  el: HTMLElement,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
): AnimationLike | null {
  if (typeof el.animate !== 'function') return null;
  try {
    return el.animate(keyframes, options) as unknown as AnimationLike;
  } catch {
    return null;
  }
}

function defaultMeasure(
  view: EditorView,
  pos: number,
  rootEl: HTMLElement | null | undefined,
): FindCaretPoint | null {
  return measureCaretPoint(view, pos, rootEl);
}

interface CaretFlight {
  start: FindCaretPoint;
  end: FindCaretPoint;
  startedAt: number;
  duration: number;
}

export function createFindMotionController(
  options: FindMotionControllerOptions,
): FindMotionController {
  const { getView, getRootEl, getCaretEl, getScrollHost } = options;
  const deps = options.deps ?? {};

  const prefersReduced = (): boolean => {
    if (deps.reduced) return deps.reduced();
    return motionPrefersReduced();
  };
  const animate = deps.animate ?? defaultAnimate;
  const measure = deps.measure ?? defaultMeasure;
  const now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));

  const requestFrame = (callback: FrameRequestCallback): number | null => {
    if (deps.requestFrame) return deps.requestFrame(callback);
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      return window.requestAnimationFrame(callback);
    }
    return null;
  };
  const cancelFrame = (handle: number): void => {
    try {
      if (deps.cancelFrame) deps.cancelFrame(handle);
      else if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(handle);
      }
    } catch {
      // Ignore frames already flushed.
    }
  };

  let lastPoint: FindCaretPoint | null = null;
  let caretVisible = false;
  let flight: CaretFlight | null = null;
  const caretAnimations = new Set<AnimationLike>();
  const pulseAnimations = new Set<AnimationLike>();
  let scrollFrame: number | null = null;
  let scrollCleanup: (() => void) | null = null;
  let scrollToken = 0;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelSet(set: Set<AnimationLike>): void {
    set.forEach((animation) => {
      try {
        animation.cancel?.();
      } catch {
        // Ignore animations already finished or detached.
      }
    });
    set.clear();
  }

  function track(set: Set<AnimationLike>, animation: AnimationLike): void {
    set.add(animation);
    const cleanup = (): void => {
      set.delete(animation);
    };
    try {
      animation.addEventListener?.('finish', cleanup);
      animation.addEventListener?.('cancel', cleanup);
    } catch {
      // Test doubles may omit listeners; cleanup is best-effort.
    }
  }

  function play(
    set: Set<AnimationLike>,
    el: HTMLElement,
    keyframes: Keyframe[],
    timing: KeyframeAnimationOptions,
  ): void {
    try {
      const animation = animate(el, keyframes, timing);
      if (animation) track(set, animation);
    } catch {
      // Decorative only: never break editing if WAAPI fails.
    }
  }

  function cancelScroll(): void {
    scrollToken += 1;
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (scrollFrame !== null) {
      cancelFrame(scrollFrame);
      scrollFrame = null;
    }
    if (scrollCleanup) {
      try {
        scrollCleanup();
      } catch {
        // Host may already be detached.
      }
      scrollCleanup = null;
    }
  }

  /**
   * After the eased scroll finishes, content-visibility may render the
   * destination's neighbours with their real heights and shift the match out
   * of view. Wait one paint, verify the match is inside the viewport, and if
   * not retry the eased scroll from the new layout (bounded attempts).
   */
  function scheduleSettle(
    token: number,
    view: EditorView,
    host: HTMLElement,
    match: FindTarget,
    attempt: number,
    useTimer = false,
  ): boolean {
    const maxPasses = 24;
    let passes = attempt;
    let insideAt = 0;
    if (!(host.clientHeight > 0)) return false;
    const check = (): void => {
      if (token !== scrollToken) return;
      settleTimer = null;
      scrollFrame = null;
      let coords: { top: number; bottom: number } | null = null;
      try {
        coords = view.coordsAtPos(match.from);
      } catch {
        coords = null;
      }
      if (!coords) {
        cancelScroll();
        return;
      }
      const hostRect = host.getBoundingClientRect();
      const top = hostRect.top;
      const bottom = top + host.clientHeight;
      if (coords.top >= top + 4 && coords.bottom <= bottom - 4) {
        const now = Date.now();
        if (insideAt === 0) {
          insideAt = now;
          updateCaret(view, getRootEl(), getCaretEl(), match);
        }
        // Content-visibility blocks around the destination can still finish
        // laying out a few frames after the scroll; wait briefly and verify the
        // match stays inside the viewport before declaring success.
        if (now - insideAt < 180) {
          settleTimer = setTimeout(check, 200 - (now - insideAt));
          return;
        }
        cancelScroll();
        updateCaret(view, getRootEl(), getCaretEl(), match);
        return;
      }
      insideAt = 0;
      if (passes >= maxPasses) {
        cancelScroll();
        updateCaret(view, getRootEl(), getCaretEl(), match);
        return;
      }
      passes += 1;
      // Iterative correction: content-visibility gives never-rendered blocks
      // approximate heights, so the active match can still be below the
      // viewport after the first (even clamped) scroll. Move by the measured
      // delta, wait for the newly-near blocks to lay out, then re-measure.
      const desiredTop = top + Math.max(24, Math.min(host.clientHeight / 3, Math.max(24, host.clientHeight - 80)));
      const delta = coords.top - desiredTop;
      revealBlockAtPos(view, match.from, 3200);
      if (Math.abs(delta) >= 2) {
        const maxScroll = Math.max(0, (host.scrollHeight || 0) - host.clientHeight);
        const next = Math.max(0, Math.min(maxScroll, (host.scrollTop || 0) + delta));
        if (Math.abs(next - (host.scrollTop || 0)) >= 0.5) host.scrollTop = next;
      }
      const scheduleNext = (): void => {
        if (token !== scrollToken) return;
        if (useTimer) {
          settleTimer = setTimeout(check, 24);
          return;
        }
        const afterPaint = (): void => {
          if (token !== scrollToken) return;
          scrollFrame = null;
          const inner = requestFrame(check);
          if (inner === null) check();
          else scrollFrame = inner;
        };
        const outer = requestFrame(afterPaint);
        if (outer === null) check();
        else scrollFrame = outer;
      };
      scheduleNext();
    };
    if (useTimer) {
      // Reduced motion jumps synchronously; verify/correct with timers so no
      // animation frame is queued.
      settleTimer = setTimeout(check, 60);
      return true;
    }
    const afterPaint = (): void => {
      if (token !== scrollToken) return;
      scrollFrame = null;
      const inner = requestFrame(check);
      if (inner === null) check();
      else scrollFrame = inner;
    };
    const outer = requestFrame(afterPaint);
    if (outer === null) {
      check();
      return true;
    }
    scrollFrame = outer;
    return true;
  }

  function scrollToMatch(view: EditorView, match: FindTarget, attempt = 0): void {
    cancelScroll();
    try {
      const host = getScrollHost() ?? (view.dom as HTMLElement);
      if (!host) return;
      const token = scrollToken;
      const coords = view.coordsAtPos(match.from);
      const hostRect = host.getBoundingClientRect();
      const viewportHeight = host.clientHeight || 0;
      const scrollHeight = host.scrollHeight || 0;
      const plan = findScrollPlan({
        matchTop: coords.top,
        hostTop: hostRect.top,
        scrollTop: Math.max(0, host.scrollTop || 0),
        viewportHeight,
        maxScroll:
          viewportHeight > 0 && scrollHeight > 0
            ? Math.max(0, scrollHeight - viewportHeight)
            : undefined,
      });
      if (!plan) return;
      const start = Math.max(0, host.scrollTop || 0);
      const { target, duration } = plan;
      if (prefersReduced()) {
        host.scrollTop = target;
        if (!scheduleSettle(token, view, host, match, attempt, true)) cancelScroll();
        return;
      }
      // A user wheel / touch gesture takes over the scroll: stop the loop and
      // leave the scroll offset where the gesture puts it.
      const interrupt = (): void => {
        cancelScroll();
      };
      try {
        host.addEventListener('wheel', interrupt, { passive: true });
        host.addEventListener('touchstart', interrupt, { passive: true });
      } catch {
        // EventListeners are best-effort.
      }
      scrollCleanup = () => {
        try {
          host.removeEventListener('wheel', interrupt);
          host.removeEventListener('touchstart', interrupt);
        } catch {
          // Ignore detached hosts.
        }
      };
      let startTime: number | null = null;
      let expected = start;
      let lastScrollHeight = host.scrollHeight || 0;
      const step = (timestamp: number): void => {
        scrollFrame = null;
        // The user (scrollbar drag, keyboard, another programmatic scroll)
        // moved the host away from where this loop last wrote: yield to them.
        // Content-visibility layout/scroll-anchoring can also move scrollTop
        // while scrollHeight is changing — replan from the new offset instead
        // of aborting, otherwise the match stays far offscreen.
        if (Math.abs((host.scrollTop || 0) - expected) > SCROLL_DEVIATION) {
          const scrollHeight = host.scrollHeight || 0;
          if (scrollHeight !== lastScrollHeight && attempt < 6) {
            cancelScroll();
            scrollToMatch(view, match, attempt + 1);
            return;
          }
          cancelScroll();
          return;
        }
        lastScrollHeight = host.scrollHeight || 0;
        const t =
          typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : now();
        if (startTime === null) startTime = t;
        const elapsed = Math.max(0, t - startTime);
        const progress = duration > 0 ? Math.min(1, elapsed / duration) : 1;
        if (progress >= 1) {
          host.scrollTop = target;
          expected = target;
          if (scheduleSettle(token, view, host, match, attempt)) return;
          cancelScroll();
          return;
        }
        const next = start + (target - start) * findEase(progress);
        host.scrollTop = next;
        expected = next;
        const handle = requestFrame(step);
        if (handle === null) {
          host.scrollTop = target;
          cancelScroll();
          return;
        }
        scrollFrame = handle;
      };
      const first = requestFrame(step);
      if (first === null) {
        host.scrollTop = target;
        cancelScroll();
        return;
      }
      scrollFrame = first;
    } catch {
      // No layout (jsdom): scrolling is a no-op.
      cancelScroll();
    }
  }

  function hide(options: { immediate?: boolean } = {}): void {
    const caretEl = getCaretEl();
    const wasVisible = caretVisible;
    caretVisible = false;
    lastPoint = null;
    flight = null;
    cancelSet(caretAnimations);
    if (!caretEl) return;
    try {
      caretEl.style.opacity = '0';
    } catch {
      // Detached element: ignore.
    }
    if (options.immediate || !wasVisible || prefersReduced()) return;
    play(
      caretAnimations,
      caretEl,
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: FIND_CARET_FADE_OUT_DURATION, easing: FIND_EASE },
    );
  }

  function pulseActiveMatch(rootEl: HTMLElement | null | undefined): void {
    if (!rootEl || prefersReduced()) return;
    let span: HTMLElement | null = null;
    try {
      span = rootEl.querySelector<HTMLElement>(
        '.znote-surface .znote-find-match-current, .znote-find-match-current',
      );
    } catch {
      span = null;
    }
    if (!span) return;
    cancelSet(pulseAnimations);
    play(
      pulseAnimations,
      span,
      [{ opacity: 0.45 }, { opacity: 1 }],
      { duration: FIND_PULSE_DURATION, easing: FIND_EASE },
    );
  }

  /** Where the caret is drawn right now (mid-flight aware). */
  function currentCaretPoint(): FindCaretPoint | null {
    if (!lastPoint) return null;
    if (!flight || prefersReduced()) return lastPoint;
    const elapsed = Math.max(0, now() - flight.startedAt);
    const progress = flight.duration > 0 ? Math.min(1, elapsed / flight.duration) : 1;
    return interpolateCaretPoint(flight.start, flight.end, findEase(progress));
  }

  function updateCaret(
    view: EditorView,
    rootEl: HTMLElement | null | undefined,
    caretEl: HTMLElement | null | undefined,
    active: FindTarget | null,
  ): void {
    if (!caretEl) return;
    if (!active) {
      hide();
      return;
    }
    const point = measure(view, active.from, rootEl);
    if (!point) {
      hide({ immediate: true });
      return;
    }
    const wasVisible = caretVisible;
    // Measure the current drawn point BEFORE cancelling the old animation so
    // an interrupted flight continues from where the caret visually is.
    const previous = currentCaretPoint();
    const reduced = prefersReduced();
    cancelSet(caretAnimations);
    flight = null;
    try {
      caretEl.style.left = `${point.left}px`;
      caretEl.style.top = `${point.top}px`;
      caretEl.style.height = `${point.height}px`;
      caretEl.style.opacity = '1';
    } catch {
      return;
    }
    caretVisible = true;
    lastPoint = point;
    if (reduced) return;
    if (!wasVisible || !previous) {
      // First appearance (or coming back from no match): fade in on the spot.
      play(
        caretAnimations,
        caretEl,
        [
          { opacity: 0, transform: 'scaleY(0.6)' },
          { opacity: 1, transform: 'scaleY(1)' },
        ],
        { duration: FIND_CARET_FADE_IN_DURATION, easing: FIND_EASE },
      );
      return;
    }
    const dx = previous.left - point.left;
    const dy = previous.top - point.top;
    const heightChanged = Math.abs(previous.height - point.height) >= EPSILON;
    if (Math.abs(dx) < EPSILON && Math.abs(dy) < EPSILON && !heightChanged) return;
    const scaleY =
      point.height > 0 && previous.height > 0
        ? clamp(previous.height / point.height, 0.5, 2)
        : 1;
    const duration = findCaretFlightDuration(Math.hypot(dx, dy));
    play(
      caretAnimations,
      caretEl,
      [
        {
          transform: `translate(${dx}px, ${dy}px) scaleY(${scaleY})`,
          opacity: 0.75,
        },
        { transform: 'translate(0px, 0px) scaleY(1)', opacity: 1 },
      ],
      { duration, easing: FIND_EASE },
    );
    flight = { start: previous, end: point, startedAt: now(), duration };
  }

  function notify({ active, scroll = false, pulse = false }: FindMotionNotifyOptions): void {
    const view = getView();
    if (!view) return;
    const rootEl = getRootEl();
    if (!active) {
      // No active match (empty query / no result): stop anything still
      // heading for the old target and fade the caret out.
      cancelScroll();
      cancelSet(pulseAnimations);
      updateCaret(view, rootEl, getCaretEl(), null);
      return;
    }
    if (scroll) scrollToMatch(view, active);
    else cancelScroll();
    if (pulse) pulseActiveMatch(rootEl);
    updateCaret(view, rootEl, getCaretEl(), active);
  }

  function clear(): void {
    cancelScroll();
    cancelSet(pulseAnimations);
    hide({ immediate: true });
  }

  function destroy(): void {
    clear();
    lastPoint = null;
    caretVisible = false;
    flight = null;
  }

  return { notify, cancelScroll, hide, clear, destroy };
}
