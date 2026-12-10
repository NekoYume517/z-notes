/**
 * Active-heading tracking and outline navigation (node N15).
 *
 * Two behaviours live here:
 *
 * * **Highlight** — which heading section is currently at the top of the
 *   viewport? This is a scroll-position calculation (not IntersectionObserver):
 *   it is deterministic, works when several headings share a viewport, and can
 *   be tested with plain numbers.
 * * **Jump** — scroll the editor to the heading a row was clicked on, using the
 *   ProseMirror position recorded by `extractHeadings`.
 *
 * The pure function {@link pickActiveHeading} carries the rule; the DOM-side
 * {@link createOutlineTracker} only measures and calls it, so the rule is
 * covered without a layout engine.
 */
/** A heading's offset inside the scroll container's content. */
export interface HeadingOffset {
  id: string;
  /** Distance from the top of the scrollable content, in CSS pixels. */
  top: number;
}

/** Minimal read-only view of an `EditorView` needed to scroll to a position. */
export interface HeadingScrollTarget {
  nodeDOM(pos: number): Node | null;
}

/**
 * The last heading at or above the activation line.
 *
 * `offsets` are in document order (which is also top order). The activation
 * line sits `activationOffset` pixels below the container's top edge so a
 * heading does not flicker in and out exactly at y = 0. When the first heading
 * is still below that line it stays highlighted, so the outline always names
 * the section you are reading.
 */
export function pickActiveHeading(
  offsets: readonly HeadingOffset[],
  scrollTop: number,
  activationOffset = 8,
): string | null {
  if (offsets.length === 0) return null;
  const line = scrollTop + activationOffset;
  let active = offsets[0].id;
  for (const offset of offsets) {
    if (offset.top > line) break;
    active = offset.id;
  }
  return active;
}

/**
 * Scroll the rich editor to the heading at `pos` (the position reported by
 * `extractHeadings`). Returns false when the position has no DOM node, e.g. a
 * stale outline for a document that has since been replaced.
 */
export function scrollToHeading(
  view: HeadingScrollTarget,
  pos: number,
  options: { behavior?: ScrollBehavior; block?: ScrollLogicalPosition } = {},
): boolean {
  const target = view.nodeDOM(pos);
  if (!target || typeof (target as Element).scrollIntoView !== 'function') return false;
  (target as Element).scrollIntoView({
    block: options.block ?? 'start',
    behavior: options.behavior ?? 'smooth',
  });
  return true;
}

/** One heading element the tracker measures. */
export interface TrackedHeading {
  id: string;
  element: HTMLElement | null;
}

export interface OutlineTrackerOptions {
  /** The scrolling element that holds the rendered headings. */
  container: HTMLElement;
  /** Current heading elements in document order (may be re-queried). */
  headings: () => readonly TrackedHeading[];
  onActive: (id: string | null) => void;
  activationOffset?: number;
}

export interface OutlineTracker {
  /** Re-measure now and emit the active id (also used for the initial paint). */
  refresh(): void;
  /** Detach listeners and cancel a pending frame. */
  destroy(): void;
}

/**
 * Watch a scroll container and report the active heading.
 *
 * Scroll events are coalesced into one animation frame so a fast scroll cannot
 * queue a measurement per event. `refresh()` measures synchronously, which is
 * what tests and the initial render use.
 */
export function createOutlineTracker(options: OutlineTrackerOptions): OutlineTracker {
  let frame: number | null = null;
  let destroyed = false;

  function measure(): void {
    if (destroyed) return;
    const containerRect = options.container.getBoundingClientRect();
    const scrollTop = options.container.scrollTop;
    const offsets: HeadingOffset[] = [];
    for (const heading of options.headings()) {
      const element = heading.element;
      if (!element) continue;
      offsets.push({
        id: heading.id,
        top: element.getBoundingClientRect().top - containerRect.top + scrollTop,
      });
    }
    options.onActive(pickActiveHeading(offsets, scrollTop, options.activationOffset));
  }

  function schedule(): void {
    if (destroyed || frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      measure();
    });
  }

  options.container.addEventListener('scroll', schedule, { passive: true });
  measure();

  return {
    refresh: measure,
    destroy() {
      destroyed = true;
      options.container.removeEventListener('scroll', schedule);
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    },
  };
}
