// Pure windowing math for the fixed-height note list (N9).
//
// The list is a single scroll container of `itemCount * rowHeight` pixels with
// rows absolutely positioned by index. To avoid mounting thousands of DOM nodes
// we render only the slice of indices that intersects the viewport, padded by
// `overscan` rows on each side so fast scrolling doesn't flash blank.
//
// Keeping this as plain functions (no Svelte, no DOM) makes the tricky index
// clamping unit-testable in isolation.

/** Default row height in pixels — matches the CSS in `NoteList.svelte`. */
export const ROW_HEIGHT = 64;

/** Rows rendered above and below the visible window to absorb fast scrolls. */
export const OVERSCAN = 4;

export interface VirtualWindowInput {
  /** Current vertical scroll offset of the container, in pixels. */
  scrollTop: number;
  /** Visible height of the scroll container, in pixels. */
  viewportHeight: number;
  /** Fixed height of every row, in pixels. */
  rowHeight: number;
  /** Total number of rows currently loaded. */
  itemCount: number;
  /** Extra rows to render on each side (defaults to {@link OVERSCAN}). */
  overscan?: number;
}

export interface VirtualWindow {
  /** First rendered index (inclusive). */
  start: number;
  /** One past the last rendered index (exclusive). */
  end: number;
  /** Pixel offset of `start` within the scroll canvas. */
  topPad: number;
  /** Full height of the scroll canvas (`itemCount * rowHeight`). */
  totalHeight: number;
  /** Number of rows that fully/partially fit in the viewport. */
  visibleCount: number;
}

/** Compute the slice of rows to render for the given scroll state. */
export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindow {
  const rowHeight = Math.max(1, input.rowHeight);
  const itemCount = Math.max(0, Math.floor(input.itemCount));
  const overscan = Math.max(0, Math.floor(input.overscan ?? OVERSCAN));
  const totalHeight = itemCount * rowHeight;

  if (itemCount === 0) {
    return { start: 0, end: 0, topPad: 0, totalHeight: 0, visibleCount: 0 };
  }

  const scrollTop = Math.max(0, input.scrollTop);
  const viewportHeight = Math.max(0, input.viewportHeight);
  const visibleCount = Math.max(1, Math.ceil(viewportHeight / rowHeight));

  const firstVisible = Math.floor(scrollTop / rowHeight);
  const start = Math.min(Math.max(0, firstVisible - overscan), itemCount);
  const end = Math.min(itemCount, firstVisible + visibleCount + overscan);

  return {
    start,
    end: Math.max(start, end),
    topPad: start * rowHeight,
    totalHeight,
    visibleCount,
  };
}
