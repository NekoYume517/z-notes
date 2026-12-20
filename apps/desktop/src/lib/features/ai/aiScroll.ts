/**
 * Scroll-follow helpers for the AI conversation list.
 *
 * Kept free of React so the bottom-detection and reduced-motion rules are
 * unit-testable. `scrollMessagesToBottom` prefers native smooth scrolling and
 * falls back to an instant scrollTop write (jsdom / older engines).
 */

/** Distance from the bottom (px) still considered "at the bottom". */
export const AI_SCROLL_BOTTOM_THRESHOLD = 48;

export interface ScrollMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

/** Whether the scroll position is within the follow threshold of the bottom. */
export function isNearBottom(
  metrics: ScrollMetrics,
  threshold: number = AI_SCROLL_BOTTOM_THRESHOLD,
): boolean {
  const remaining = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return remaining <= threshold;
}

/** Whether the user prefers reduced motion (instant jumps, no animations). */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
}

/**
 * Scroll an element to its bottom.
 *
 * `smooth` uses `Element.scrollTo({ top, behavior: 'smooth' })` when
 * available; otherwise (and for `auto`) it writes `scrollTop` directly.
 */
export function scrollMessagesToBottom(
  element: Pick<HTMLElement, 'scrollHeight' | 'scrollTop'> & {
    scrollTo?: HTMLElement['scrollTo'];
  },
  behavior: 'smooth' | 'auto',
): void {
  const top = element.scrollHeight;
  if (behavior === 'smooth' && typeof element.scrollTo === 'function') {
    try {
      element.scrollTo({ top, behavior: 'smooth' });
      return;
    } catch {
      /* fall through to an instant scroll */
    }
  }
  element.scrollTop = top;
}
