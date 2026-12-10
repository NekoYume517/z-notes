/**
 * Sections -> whiteboard cards (N35 rework).
 *
 * The note's Markdown is split into sections (`sectionsOf`) — one card per
 * section. Any placement stored for a section's anchor is applied; sections
 * without a stored placement are laid out in a grid so the first open of a note
 * looks intentional instead of stacking every card at the origin.
 *
 * The module is pure (no DOM, no IPC) so the layout rules are testable and the
 * view can memoise them.
 */

import {
  DEFAULT_CARD_HEIGHT,
  DEFAULT_CARD_WIDTH,
  type Card,
  type CardPlacement,
  type Edge,
  type Rect,
  type Section,
} from './types';

/** Grid spacing used by {@link autoPlace}. */
export const GRID_COLUMNS = 4;
export const GRID_GAP_X = 40;
export const GRID_GAP_Y = 40;

/**
 * Lay sections out in a grid starting at the world origin.
 *
 * Cards are placed left-to-right, top-to-bottom with a fixed gap; the grid is
 * deterministic for a given section order so a note without stored state always
 * opens the same way.
 */
export function autoPlace(sections: readonly { anchor: string }[]): CardPlacement[] {
  return sections.map((section, index) => {
    const column = index % GRID_COLUMNS;
    const row = Math.floor(index / GRID_COLUMNS);
    return {
      anchor: section.anchor,
      x: column * (DEFAULT_CARD_WIDTH + GRID_GAP_X),
      y: row * (DEFAULT_CARD_HEIGHT + GRID_GAP_Y),
      width: DEFAULT_CARD_WIDTH,
      height: DEFAULT_CARD_HEIGHT,
    };
  });
}

export interface BuildCardsOptions {
  /**
   * Auto-place sections that have no stored placement. Defaults to `true`; pass
   * `false` to render only explicitly placed cards.
   */
  autoPlaceMissing?: boolean;
  /**
   * The set of anchors that have a stored placement. When provided, `placed` is
   * derived from it; otherwise a card is "placed" when `placements` contained
   * its anchor. This lets the view keep one complete `placements` array (auto
   * positions included) while still knowing which ones the user has committed.
   */
  persisted?: ReadonlySet<string>;
}

/**
 * Build the renderable card list from the note's sections and stored placements.
 *
 * * A stored placement wins, and keeps its exact size.
 * * A section with no placement is auto-placed into the grid when
 *   `autoPlaceMissing` is on (the default), else omitted.
 * * A stored placement for a missing section simply never matches a section, so
 *   it is dropped (the core reports those as `orphans`; the view never renders
 *   them).
 */
export function buildCards(
  sections: readonly Section[],
  placements: readonly CardPlacement[],
  options: BuildCardsOptions = {},
): Card[] {
  const autoPlaceMissing = options.autoPlaceMissing ?? true;
  const placementByAnchor = new Map(placements.map((placement) => [placement.anchor, placement]));

  const cards: Card[] = [];
  const unplaced: Card[] = [];

  for (const section of sections) {
    const stored = placementByAnchor.get(section.anchor);
    if (!stored && !autoPlaceMissing) continue;
    const placement = stored ?? {
      anchor: section.anchor,
      x: 0,
      y: 0,
      width: DEFAULT_CARD_WIDTH,
      height: DEFAULT_CARD_HEIGHT,
    };
    const placed = options.persisted
      ? options.persisted.has(section.anchor)
      : Boolean(stored);
    const card: Card = {
      anchor: section.anchor,
      title: section.title,
      text: section.text,
      level: section.level,
      heading: section.level > 0,
      x: placement.x,
      y: placement.y,
      width: placement.width,
      height: placement.height,
      placed,
    };
    cards.push(card);
    if (!stored) unplaced.push(card);
  }

  if (unplaced.length > 0) {
    // Auto cards go in a grid below the explicitly placed cards so an auto
    // position never collides with a saved rectangle.
    const auto = autoPlace(unplaced);
    const shift = bottomOf(cards.filter((card) => card.placed)) + GRID_GAP_Y;
    unplaced.forEach((card, index) => {
      card.x = auto[index].x;
      card.y = auto[index].y + (shift > GRID_GAP_Y ? shift : 0);
      card.width = auto[index].width;
      card.height = auto[index].height;
    });
  }

  return cards;
}

/**
 * Produce a complete placement array covering every section.
 *
 * Stored placements are kept verbatim; missing sections are auto-placed below
 * them. The view seeds its drag state with this so *every* rendered card is in
 * the array — the fix for the bug where a dragged auto-placed card was not in
 * `placements` and so the pointerup persist was a no-op.
 */
export function seedPlacements(
  sections: readonly Section[],
  stored: readonly CardPlacement[],
): CardPlacement[] {
  return buildCards(sections, stored).map((card) => ({
    anchor: card.anchor,
    x: card.x,
    y: card.y,
    width: card.width,
    height: card.height,
  }));
}

/** Bottom edge of the lowest card (0 for an empty list). */
export function bottomOf(cards: readonly Rect[]): number {
  let bottom = 0;
  for (const card of cards) bottom = Math.max(bottom, card.y + card.height);
  return bottom;
}

/** The bounding rectangle of a set of cards, or a zero rect for none. */
export function boundsOf(cards: readonly Rect[]): Rect {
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
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Whether a card rectangle intersects a world rectangle (edges inclusive). */
export function rectsIntersect(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

/** Whether a world point lies inside a card rectangle. */
export function rectContains(rect: Rect, point: { x: number; y: number }): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

/** Whether an edge may be drawn between two section anchors. */
export function canConnect(from: string, to: string): boolean {
  const a = (from ?? '').trim();
  const b = (to ?? '').trim();
  return a.length > 0 && b.length > 0 && a !== b;
}

/**
 * Whether an edge is already present, in the given direction. The board treats a
 * link as undirected for the purpose of rejecting duplicates, but stores the
 * direction the user drew.
 */
export function hasEdge(edges: readonly Edge[], from: string, to: string): boolean {
  return edges.some((edge) => edge.from === from && edge.to === to);
}

/** Whether the same pair is linked in the opposite direction. */
export function hasReverseEdge(edges: readonly Edge[], from: string, to: string): boolean {
  return edges.some((edge) => edge.from === to && edge.to === from);
}

/** Cards whose rectangle intersects the marquee selection rectangle. */
export function cardsInRect(
  cards: readonly (Rect & { anchor: string })[],
  rect: Rect,
): string[] {
  const anchors: string[] = [];
  for (const card of cards) {
    if (rectsIntersect(card, rect)) anchors.push(card.anchor);
  }
  return anchors;
}

/** Apply a world-space delta to one card. */
export function moveCard(card: Card, dx: number, dy: number): Card {
  return {
    ...card,
    x: card.x + dx,
    y: card.y + dy,
  };
}

/**
 * Translate a set of cards by a world delta, preserving their order and sizes.
 * Only the cards in `selected` move (an empty selection moves all of them).
 */
export function moveCards(
  cards: readonly Card[],
  selected: ReadonlySet<string>,
  dx: number,
  dy: number,
): Card[] {
  const moveAll = selected.size === 0;
  return cards.map((card) =>
    moveAll || selected.has(card.anchor) ? moveCard(card, dx, dy) : card,
  );
}
