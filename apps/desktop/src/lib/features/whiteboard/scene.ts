/**
 * Projection, hit testing and edge geometry for the whiteboard (node N35).
 *
 * Everything here is a pure function of the card rectangles and the camera, so
 * the view can convert what it *paints* into what it *hits* with the exact same
 * code, and tests can pin the geometry without a DOM.
 *
 * Performance note: the view paints cards as DOM nodes in one transformed world
 * layer, so a pan/zoom costs a single CSS transform and a drag costs one
 * transform per dragged card — never a rebuild of the card list. The helpers
 * below are the cheap per-frame parts (projection of a handful of rectangles,
 * culling against the viewport, one path per edge).
 */

import { screenToWorld, visibleWorldRect } from './camera';
import type { Card, Edge, Point, Rect, Size, Viewport } from './types';

/** The world-space rectangle of a card. */
export function cardRect(card: Rect): Rect {
  return { x: card.x, y: card.y, width: card.width, height: card.height };
}

/** A world rectangle projected into screen space (axis-aligned, zoom-scaled). */
export function projectRect(rect: Rect, viewport: Viewport, size: Size): Rect {
  const topLeft = {
    x: (rect.x - viewport.panX) * viewport.zoom + size.width / 2,
    y: (rect.y - viewport.panY) * viewport.zoom + size.height / 2,
  };
  return {
    x: topLeft.x,
    y: topLeft.y,
    width: rect.width * viewport.zoom,
    height: rect.height * viewport.zoom,
  };
}

/** Whether two axis-aligned rectangles overlap (touching edges count). */
export function rectsOverlap(a: Rect, b: Rect): boolean {
  return (
    a.x <= b.x + b.width &&
    b.x <= a.x + a.width &&
    a.y <= b.y + b.height &&
    b.y <= a.y + a.height
  );
}

/** Whether a world point lies inside a world rectangle. */
export function rectContains(rect: Rect, point: Point): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

/**
 * The topmost card under a screen point, or `null`.
 *
 * Later cards are drawn on top, so the search walks the list backwards. Passing
 * a screen point (not a world one) keeps callers from having to remap pointer
 * coordinates themselves.
 */
export function hitTest(
  cards: readonly Card[],
  point: Point,
  viewport: Viewport,
  size: Size,
): Card | null {
  const world = screenToWorld(point, viewport, size);
  for (let index = cards.length - 1; index >= 0; index -= 1) {
    if (rectContains(cardRect(cards[index]), world)) return cards[index];
  }
  return null;
}

/**
 * Cards touched by a marquee, given its two screen-space corners.
 *
 * The marquee is normalised (dragged in any direction) and converted to world
 * space before the overlap test, so selection is independent of zoom.
 */
export function marqueeSelection(
  cards: readonly Card[],
  start: Point,
  end: Point,
  viewport: Viewport,
  size: Size,
): string[] {
  const worldRect = normaliseRect(screenToWorld(start, viewport, size), screenToWorld(end, viewport, size));
  if (worldRect.width === 0 && worldRect.height === 0) return [];
  return cards
    .filter((card) => rectsOverlap(cardRect(card), worldRect))
    .map((card) => card.anchor);
}

/** Two corners -> a rect with non-negative width/height. */
export function normaliseRect(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

/** Cards that intersect the visible world rectangle, expanded by `margin` px. */
export function visibleCards(
  cards: readonly Card[],
  viewport: Viewport,
  size: Size,
  margin = 64,
): Card[] {
  const visible = visibleWorldRect(viewport, size, margin);
  return cards.filter((card) => rectsOverlap(cardRect(card), visible));
}

/** A cubic path plus the two anchor points it runs between (world space). */
export interface EdgeGeometry {
  /** SVG path in world coordinates. */
  d: string;
  /** Where the line leaves the source card. */
  from: Point;
  /** Where the line meets the target card. */
  to: Point;
  /** Midpoint, used to place an edge label. */
  mid: Point;
}

/**
 * The centre-to-centre line between two cards, clipped to each card's border.
 *
 * Clipping (rather than drawing from the centres) keeps arrowheads and labels
 * outside the cards, so a card's text is never covered by its own edges.
 */
export function edgeGeometry(from: Rect, to: Rect): EdgeGeometry | null {
  const fromCentre = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  const toCentre = { x: to.x + to.width / 2, y: to.y + to.height / 2 };
  const start = exitPoint(from, fromCentre, toCentre);
  const end = exitPoint(to, toCentre, fromCentre);
  if (!start || !end) return null;
  const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  const bend = Math.max(24, Math.abs(end.x - start.x) * 0.35);
  const d = `M ${round(start.x)} ${round(start.y)} C ${round(start.x + bend)} ${round(start.y)} ${round(end.x - bend)} ${round(end.y)} ${round(end.x)} ${round(end.y)}`;
  return { d, from: start, to: end, mid };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Where the ray `centre -> target` leaves `rect`.
 *
 * Returns `null` for a degenerate ray (the two centres coincide), which the
 * caller renders as no edge rather than a NaN path.
 */
function exitPoint(rect: Rect, centre: Point, target: Point): Point | null {
  const dx = target.x - centre.x;
  const dy = target.y - centre.y;
  if (dx === 0 && dy === 0) return null;
  const halfWidth = rect.width / 2;
  const halfHeight = rect.height / 2;
  const scaleX = dx === 0 ? Infinity : halfWidth / Math.abs(dx);
  const scaleY = dy === 0 ? Infinity : halfHeight / Math.abs(dy);
  const scale = Math.min(scaleX, scaleY);
  return { x: centre.x + dx * scale, y: centre.y + dy * scale };
}

/** Look up an edge's two card rectangles; `null` when a card is missing. */
export function edgeRectPair(
  edge: Edge,
  byUid: ReadonlyMap<string, Card>,
): { from: Rect; to: Rect } | null {
  const from = byUid.get(edge.from);
  const to = byUid.get(edge.to);
  if (!from || !to) return null;
  return { from: cardRect(from), to: cardRect(to) };
}

/** The bounding box of every card (the origin for an empty list). */
export function cardsBounds(cards: readonly Card[]): Rect {
  if (cards.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const card of cards) {
    minX = Math.min(minX, card.x);
    minY = Math.min(minY, card.y);
    maxX = Math.max(maxX, card.x + card.width);
    maxY = Math.max(maxY, card.y + card.height);
  }
  return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
}

/** The CSS transform that maps the world layer onto the screen. */
export function worldTransform(viewport: Viewport, size: Size): string {
  const translateX = size.width / 2 - viewport.panX * viewport.zoom;
  const translateY = size.height / 2 - viewport.panY * viewport.zoom;
  return `translate(${round(translateX)}px, ${round(translateY)}px) scale(${round(viewport.zoom)})`;
}
