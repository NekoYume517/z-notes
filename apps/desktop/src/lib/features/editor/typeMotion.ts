/**
 * Smooth motion for the rich-text typing caret.
 *
 * The browser's native caret jumps instantly between positions. While the
 * editor is focused, the selection is a collapsed text selection, the editor
 * is not read-only and no IME composition is active, a thin accent bar
 * overlay (`.znote-caret`) is shown inside `.znote-editor` instead; the
 * native caret is made transparent through `.znote-editor.show-type-caret`.
 *
 *  - Position changes glide with WAAPI (`translate(dx,dy) scaleY(...) → 0`)
 *    using the project's strong ease-out curve; duration adapts to distance
 *    (short hops ~120–180ms, long jumps up to ~300ms).
 *  - Rapid typing / stepping never queues animations: each new target cancels
 *    the previous animation first and starts from the caret's *currently
 *    drawn* point (mid-flight progress is interpolated), so fast input keeps
 *    up with the text without flashing back to an old spot.
 *  - Blinking is a finite ~10 s session after focus/typing/selection moves:
 *    the overlay gets `.is-blinking` (CSS animation, 10 iterations of 1 s)
 *    and a timer removes it afterwards, leaving a steady solid caret so no
 *    perpetual animation burns CPU while idle. Reduced motion never blinks.
 *  - First appearance fades in on the spot instead of flying across the page.
 *  - Non-empty selections, blur, IME composition, read-only sessions and
 *    find-bar overlap hide the overlay and restore the native caret.
 *  - `prefers-reduced-motion: reduce` skips WAAPI entirely: the overlay lands
 *    statically on the new position (and keeps its blink); a missing
 *    `Element.animate` or missing layout never throws.
 */
import type { EditorView } from 'prosemirror-view';
import { TextSelection } from 'prosemirror-state';

import {
  FIND_EASE,
  findEase,
  interpolateCaretPoint,
  measureCaretPoint,
  type FindCaretPoint,
} from './findMotion';
import { motionPrefersReduced } from './structuralMotion';

export type TypeCaretPoint = FindCaretPoint;

export const TYPE_CARET_EASE = FIND_EASE;
export const TYPE_CARET_DURATION_MIN = 120;
export const TYPE_CARET_DURATION_MAX = 300;
export const TYPE_CARET_FADE_IN_DURATION = 140;
export const TYPE_CARET_BLINK_MS = 10_000;

const EPSILON = 0.5;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Flight duration grows with the travel distance and is capped at 300ms. */
export function typeCaretDuration(distance: number): number {
  const d = Number.isFinite(distance) ? Math.abs(distance) : 0;
  return Math.round(
    clamp(TYPE_CARET_DURATION_MIN + d * 0.45, TYPE_CARET_DURATION_MIN, TYPE_CARET_DURATION_MAX),
  );
}

/** True when two caret points describe the same drawn caret. */
export function sameCaretPoint(a: TypeCaretPoint, b: TypeCaretPoint): boolean {
  return (
    Math.abs(a.left - b.left) < EPSILON &&
    Math.abs(a.top - b.top) < EPSILON &&
    Math.abs(a.height - b.height) < EPSILON
  );
}

/**
 * Keyframes moving the caret from its old position to the new one: start at
 * the old offset (so the overlay, placed at the new position, appears to leave
 * from the old spot), arrive with a very slight vertical settle (landing
 * pulse), and end exactly on the target.
 */
export function typeCaretKeyframes(from: TypeCaretPoint, to: TypeCaretPoint): Keyframe[] {
  const dx = from.left - to.left;
  const dy = from.top - to.top;
  const scaleY = from.height > 0 && to.height > 0 ? clamp(from.height / to.height, 0.5, 2) : 1;
  return [
    { transform: `translate(${dx}px, ${dy}px) scaleY(${scaleY})`, offset: 0 },
    { transform: 'translate(0px, 0px) scaleY(1.05)', offset: 0.78 },
    { transform: 'translate(0px, 0px) scaleY(1)', offset: 1 },
  ];
}

/** Fade-in keyframes for the first appearance (no flight). */
export function typeCaretFadeInKeyframes(): Keyframe[] {
  return [
    { opacity: 0, transform: 'scaleY(0.85)' },
    { opacity: 1, transform: 'scaleY(1)' },
  ];
}

interface AnimationLike {
  cancel?: () => void;
  addEventListener?: (type: string, listener: () => void) => void;
}

export interface TypeCaretDeps {
  animate?: (
    el: HTMLElement,
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions,
  ) => AnimationLike | null;
  now?: () => number;
  reduced?: () => boolean;
  measure?: (
    view: EditorView,
    pos: number,
    rootEl: HTMLElement | null | undefined,
  ) => TypeCaretPoint | null;
}

export interface TypeCaretControllerOptions {
  getView: () => EditorView | null;
  getRootEl: () => HTMLElement | undefined | null;
  getCaretEl: () => HTMLElement | undefined | null;
  /**
   * Whether the overlay may show right now: focused editor, not read-only,
   * not composing, and not shadowed by the find bar. Collapsed-selection
   * checks live in the controller itself.
   */
  shouldShow: () => boolean;
  /** Called whenever the overlay visibility flips (for root class binding). */
  onVisibilityChange?: (visible: boolean) => void;
  deps?: TypeCaretDeps;
}

export interface TypeCaretController {
  /** Re-measure the current selection and update the overlay. */
  sync(options?: { animate?: boolean }): void;
  /** Hide immediately and cancel any running motion. */
  hide(): void;
  /** Hide and forget the last position so the next sync fades in. */
  reset(): void;
  destroy(): void;
}

interface CaretFlight {
  start: TypeCaretPoint;
  end: TypeCaretPoint;
  startedAt: number;
  duration: number;
  /** Fade-in appearance (first show) vs. a glide between two positions. */
  kind: 'fade' | 'fly';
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

export function createTypeCaretController(
  options: TypeCaretControllerOptions,
): TypeCaretController {
  const { getView, getRootEl, getCaretEl, shouldShow, onVisibilityChange } = options;
  const deps = options.deps ?? {};
  const animate = deps.animate ?? defaultAnimate;
  const now =
    deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const prefersReduced = (): boolean => {
    if (deps.reduced) return deps.reduced();
    return motionPrefersReduced();
  };
  const measure = deps.measure ?? measureCaretPoint;

  let visible = false;
  let lastPoint: TypeCaretPoint | null = null;
  let lastHead: number | null = null;
  let lastDoc: unknown = null;
  let suspended = false;
  let flight: CaretFlight | null = null;
  let flightAnimation: AnimationLike | null = null;
  let flightTimer: ReturnType<typeof setTimeout> | undefined;
  let blinkTimer: ReturnType<typeof setTimeout> | undefined;
  let listeners: Array<() => void> = [];
  let destroyed = false;

  function clearFlightTimer(): void {
    if (flightTimer !== undefined) {
      clearTimeout(flightTimer);
      flightTimer = undefined;
    }
  }

  function cancelAnimation(): void {
    const animation = flightAnimation;
    flightAnimation = null;
    clearFlightTimer();
    flight = null;
    if (!animation) return;
    try {
      animation.cancel?.();
    } catch {
      // Ignore animations already finished or detached.
    }
  }

  function emitVisibility(next: boolean): void {
    if (visible === next) return;
    visible = next;
    if (!destroyed) onVisibilityChange?.(next);
  }

  function updateCaretClasses(
    caretEl: HTMLElement | null | undefined,
    nextVisible: boolean,
    moving: boolean,
  ): void {
    if (!caretEl) return;
    try {
      caretEl.classList.toggle('is-visible', nextVisible);
      caretEl.classList.toggle('is-moving', nextVisible && moving);
      if (!nextVisible) caretEl.classList.remove('is-blinking');
    } catch {
      // Detached element: ignore.
    }
  }

  function clearBlink(caretEl?: HTMLElement | null): void {
    if (blinkTimer !== undefined) {
      clearTimeout(blinkTimer);
      blinkTimer = undefined;
    }
    const target = caretEl ?? getCaretEl();
    if (!target) return;
    try {
      target.classList.remove('is-blinking');
    } catch {
      // Detached element: ignore.
    }
  }

  /** Start/restart the finite ~10 s blink session; ends in a steady solid caret. */
  function restartBlink(caretEl: HTMLElement): void {
    if (blinkTimer !== undefined) {
      clearTimeout(blinkTimer);
      blinkTimer = undefined;
    }
    if (prefersReduced()) {
      try {
        caretEl.classList.remove('is-blinking');
      } catch {
        // Detached element: ignore.
      }
      return;
    }
    try {
      // Re-add the class without forcing a synchronous style recalculation:
      // `getComputedStyle(caretEl)` flushed style for the whole document and
      // cost ~180 ms on long notes. The finite session timer below still
      // removes the class after 10 s; toggling in the same task keeps the
      // blink running without blocking the main thread.
      caretEl.classList.remove('is-blinking');
      caretEl.classList.add('is-blinking');
    } catch {
      // Detached element: ignore.
    }
    blinkTimer = setTimeout(() => {
      blinkTimer = undefined;
      try {
        caretEl.classList.remove('is-blinking');
      } catch {
        // Detached element: ignore.
      }
    }, TYPE_CARET_BLINK_MS);
  }

  function hide(): void {
    const caretEl = getCaretEl();
    cancelAnimation();
    clearBlink(caretEl);
    lastPoint = null;
    lastHead = null;
    lastDoc = null;
    suspended = false;
    updateCaretClasses(caretEl, false, false);
    emitVisibility(false);
  }

  /**
   * Hide the overlay while the window/page is inactive without dropping the
   * last measured position. On focus return `sync()` can restore the caret
   * from that cached point instead of forcing a fresh layout measurement of
   * a possibly very large document.
   */
  function suspend(): void {
    if (!lastPoint) {
      hide();
      return;
    }
    const caretEl = getCaretEl();
    cancelAnimation();
    clearBlink(caretEl);
    updateCaretClasses(caretEl, false, false);
    emitVisibility(false);
    suspended = true;
  }

  function reset(): void {
    hide();
  }

  /** Where the caret is drawn right now (mid-flight aware). */
  function currentDrawnPoint(): TypeCaretPoint | null {
    if (!lastPoint) return null;
    if (!flight || prefersReduced()) return lastPoint;
    const elapsed = Math.max(0, now() - flight.startedAt);
    const progress = flight.duration > 0 ? Math.min(1, elapsed / flight.duration) : 1;
    return interpolateCaretPoint(flight.start, flight.end, findEase(progress));
  }

  function finishFlight(animation: AnimationLike | null): void {
    // Stale callbacks from a superseded animation must not touch the new one.
    if (animation !== null && flightAnimation !== animation) return;
    if (flightAnimation === null) return;
    clearFlightTimer();
    flightAnimation = null;
    flight = null;
    if (destroyed) return;
    const caretEl = getCaretEl();
    updateCaretClasses(caretEl, visible, false);
  }

  function playAnimation(
    caretEl: HTMLElement,
    keyframes: Keyframe[],
    timing: KeyframeAnimationOptions,
    onDone: (animation: AnimationLike) => void,
  ): boolean {
    let animation: AnimationLike | null = null;
    try {
      animation = animate(caretEl, keyframes, timing);
    } catch {
      animation = null;
    }
    if (!animation) return false;
    onDone(animation);
    return true;
  }

  function place(
    caretEl: HTMLElement,
    point: TypeCaretPoint,
  ): void {
    try {
      caretEl.style.left = `${point.left}px`;
      caretEl.style.top = `${point.top}px`;
      caretEl.style.height = `${point.height}px`;
    } catch {
      // Detached element: ignore.
    }
  }

  function sync(syncOptions: { animate?: boolean; blink?: boolean } = {}): void {
    if (destroyed) return;
    const view = getView();
    const caretEl = getCaretEl();
    if (!view || !caretEl) {
      hide();
      return;
    }
    const previousHead = lastHead;
    const previousDoc = lastDoc;
    const selection = view.state.selection;
    // Collapsed text caret only: a non-empty selection shows the native
    // highlight and never the overlay.
    const allowed =
      selection instanceof TextSelection && selection.empty && shouldShow();
    if (!allowed) {
      hide();
      return;
    }
    const reusePoint =
      suspended &&
      lastPoint !== null &&
      lastHead === selection.head &&
      lastDoc === view.state.doc
        ? lastPoint
        : null;
    suspended = false;
    const rootEl = getRootEl();
    let point = reusePoint;
    if (!point) {
      point = measure(view, selection.head, rootEl);
    }
    if (!point) {
      // No layout (jsdom / detached): stay hidden, keep the native caret.
      hide();
      return;
    }
    const selectionMoved = previousHead !== selection.head || previousDoc !== view.state.doc;
    const blinkRequested = syncOptions.blink === true || selectionMoved;
    lastHead = selection.head;
    lastDoc = view.state.doc;

    const animateEnabled = syncOptions.animate !== false;
    const reduced = prefersReduced();

    if (!visible) {
      // First appearance (or returning from a non-empty selection / blur):
      // fade in on the spot instead of flying across the page.
      cancelAnimation();
      place(caretEl, point);
      lastPoint = point;
      emitVisibility(true);
      restartBlink(caretEl);
      if (reduced || !animateEnabled) {
        updateCaretClasses(caretEl, true, false);
        return;
      }
      updateCaretClasses(caretEl, true, true);
      const started = playAnimation(
        caretEl,
        typeCaretFadeInKeyframes(),
        { duration: TYPE_CARET_FADE_IN_DURATION, easing: TYPE_CARET_EASE },
        (animation) => {
          flightAnimation = animation;
          flight = { start: point, end: point, startedAt: now(), duration: TYPE_CARET_FADE_IN_DURATION, kind: 'fade' };
          try {
            animation.addEventListener?.('finish', () => finishFlight(animation));
            animation.addEventListener?.('cancel', () => finishFlight(animation));
          } catch {
            // Best-effort listener on test doubles.
          }
          flightTimer = setTimeout(() => finishFlight(animation), TYPE_CARET_FADE_IN_DURATION + 30);
        },
      );
      if (!started) {
        flightAnimation = null;
        flight = null;
        updateCaretClasses(caretEl, true, false);
      }
      return;
    }

    // A click that follows a focus right away lands while the caret is still
    // fading in at the old selection: re-fade at the actual target instead of
    // flying across the page on first appearance.
    const wasFading = flight?.kind === 'fade';

    // Already visible: same target → restart the finite blink session only
    // when focus/typing/selection requested it, otherwise nothing to do.
    if (flight && sameCaretPoint(flight.end, point)) {
      if (blinkRequested) restartBlink(caretEl);
      return;
    }
    if (!flight && lastPoint && sameCaretPoint(lastPoint, point)) {
      if (blinkRequested) restartBlink(caretEl);
      return;
    }

    // Measure the currently drawn point BEFORE cancelling the old animation so
    // an interrupted flight continues from where the caret visually is.
    const previous = currentDrawnPoint();
    cancelAnimation();
    place(caretEl, point);
    lastPoint = point;
    restartBlink(caretEl);

    if (!animateEnabled || reduced || !previous) {
      updateCaretClasses(caretEl, true, false);
      return;
    }

    if (wasFading) {
      // First appearance, corrected to where the user actually clicked.
      updateCaretClasses(caretEl, true, true);
      const restarted = playAnimation(
        caretEl,
        typeCaretFadeInKeyframes(),
        { duration: TYPE_CARET_FADE_IN_DURATION, easing: TYPE_CARET_EASE },
        (animation) => {
          flightAnimation = animation;
          flight = { start: point, end: point, startedAt: now(), duration: TYPE_CARET_FADE_IN_DURATION, kind: 'fade' };
          try {
            animation.addEventListener?.('finish', () => finishFlight(animation));
            animation.addEventListener?.('cancel', () => finishFlight(animation));
          } catch {
            // Best-effort listener on test doubles.
          }
          flightTimer = setTimeout(() => finishFlight(animation), TYPE_CARET_FADE_IN_DURATION + 30);
        },
      );
      if (!restarted) {
        flightAnimation = null;
        flight = null;
        updateCaretClasses(caretEl, true, false);
      }
      return;
    }

    const dx = previous.left - point.left;
    const dy = previous.top - point.top;
    const heightChanged = Math.abs(previous.height - point.height) >= EPSILON;
    if (Math.abs(dx) < EPSILON && Math.abs(dy) < EPSILON && !heightChanged) {
      updateCaretClasses(caretEl, true, false);
      return;
    }

    const distance = Math.hypot(dx, dy);
    const duration = typeCaretDuration(distance);
    updateCaretClasses(caretEl, true, true);
    const started = playAnimation(
      caretEl,
      typeCaretKeyframes(previous, point),
      { duration, easing: TYPE_CARET_EASE },
      (animation) => {
        flightAnimation = animation;
        flight = { start: previous, end: point, startedAt: now(), duration, kind: 'fly' };
        try {
          animation.addEventListener?.('finish', () => finishFlight(animation));
          animation.addEventListener?.('cancel', () => finishFlight(animation));
        } catch {
          // Best-effort listener on test doubles.
        }
        flightTimer = setTimeout(() => finishFlight(animation), duration + 30);
      },
    );
    if (!started) {
      flightAnimation = null;
      flight = null;
      updateCaretClasses(caretEl, true, false);
    }
  }

  function attach(): void {
    const view = getView();
    if (!view || typeof view.dom?.addEventListener !== 'function') return;
    const dom = view.dom as HTMLElement;
    const doc = dom.ownerDocument;
    const win = doc?.defaultView ?? null;

    const on = (
      target: EventTarget | null | undefined,
      type: string,
      handler: EventListener,
      options?: AddEventListenerOptions,
    ): void => {
      if (!target) return;
      try {
        target.addEventListener(type, handler, options);
        listeners.push(() => {
          try {
            target.removeEventListener(type, handler, options);
          } catch {
            // Target already gone.
          }
        });
      } catch {
        // Listener registration is best-effort.
      }
    };

    const onSync = (): void => {
      sync();
    };
    const onSyncBlink = (): void => {
      sync({ blink: true });
    };
    const onHide = (): void => {
      suspend();
    };
    const onVisibility = (): void => {
      if (doc?.visibilityState === 'hidden') suspend();
      else sync({ blink: true });
    };
    const onResize = (): void => {
      sync({ animate: false });
    };

    on(dom, 'focus', onSyncBlink);
    on(dom, 'blur', () => {
      const docFocused =
        typeof document === 'undefined' ||
        typeof document.hasFocus !== 'function' ||
        document.hasFocus();
      if (docFocused) sync();
      else suspend();
    });
    on(dom, 'compositionstart', onSync);
    on(dom, 'compositionend', onSync);
    on(doc, 'selectionchange', onSync);
    on(doc, 'mouseup', onSyncBlink);
    on(doc, 'pointerup', onSyncBlink);
    on(doc, 'keyup', onSyncBlink);
    on(doc, 'visibilitychange', onVisibility);
    on(win, 'focus', onSyncBlink);
    on(win, 'blur', onHide);
    on(win, 'resize', onResize);
  }

  function destroy(): void {
    if (destroyed) return;
    cancelAnimation();
    clearBlink();
    if (blinkTimer !== undefined) clearTimeout(blinkTimer);
    blinkTimer = undefined;
    const caretEl = getCaretEl();
    updateCaretClasses(caretEl, false, false);
    visible = false;
    lastPoint = null;
    destroyed = true;
    onVisibilityChange?.(false);
    listeners.forEach((remove) => remove());
    listeners = [];
  }

  attach();

  return { sync, hide, reset, destroy };
}
