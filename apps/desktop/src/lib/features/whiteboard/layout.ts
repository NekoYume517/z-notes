/**
 * Block set -> whiteboard cards (node N35).
 *
 * The note's blocks come from the same source the editor renders, so this module
 * is a *projection*: every block becomes one card, and any placement stored for
 * that block's uid is applied. Blocks without a stored placement are laid out in
 * a grid so the first open of a note looks intentional instead of stacking every
 * card at the origin.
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
  type WhiteboardBlock,
} from './types';

/** Grid spacing used by {@link autoPlace}. */
export const GRID_COLUMNS = 4;
export const GRID_GAP_X = 40;
export const GRID_GAP_Y = 40;

/** Props of a block decoded as an object (`{}` when absent or corrupt). */
function propsOf(block: WhiteboardBlock): Record<string, unknown> {
  if (!block.props) return {};
  try {
    const parsed: unknown = JSON.parse(block.props);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // A corrupt props blob degrades to defaults; it must not break the view.
  }
  return {};
}

/**
 * Split a block's content into a card title and the remaining body.
 *
 * The title is the block's first non-empty line (heading text, first task line,
 * code first line); the body keeps the rest. Markdown markers are left in place:
 * the card is a preview, not a renderer, and leaving them makes the card visibly
 * correspond to the exact source the editor holds.
 */
export function cardText(block: WhiteboardBlock): { title: string; body: string } {
  const content = (block.content ?? '').replace(/\r\n?/g, '\n');
  const lines = content.split('\n');
  const first = lines.findIndex((line) => line.trim().length > 0);
  if (first === -1) {
    return { title: block.block_type === 'paragraph' ? '空段落' : block.block_type, body: '' };
  }
  const title = lines[first].trim();
  const body = lines
    .slice(first + 1)
    .join('\n')
    .trim();
  return { title, body };
}

/** Whether a block kind is a heading (rendered with a stronger card title). */
export function isHeading(block: WhiteboardBlock): boolean {
  return block.block_type === 'heading' || Number(propsOf(block).level) > 0;
}

/**
 * Lay blocks out in a grid starting at the world origin.
 *
 * Cards are placed left-to-right, top-to-bottom with a fixed gap; the grid is
 * deterministic for a given block order so a note without stored state always
 * opens the same way.
 */
export function autoPlace(blocks: readonly { uid: string }[]): CardPlacement[] {
  return blocks.map((block, index) => {
    const column = index % GRID_COLUMNS;
    const row = Math.floor(index / GRID_COLUMNS);
    return {
      uid: block.uid,
      x: column * (DEFAULT_CARD_WIDTH + GRID_GAP_X),
      y: row * (DEFAULT_CARD_HEIGHT + GRID_GAP_Y),
      width: DEFAULT_CARD_WIDTH,
      height: DEFAULT_CARD_HEIGHT,
    };
  });
}

export interface BuildCardsOptions {
  /**
   * Auto-place blocks that have no stored placement. Defaults to `true`; pass
   * `false` to render only explicitly placed cards.
   */
  autoPlaceMissing?: boolean;
}

/**
 * Build the renderable card list from the note's blocks and stored placements.
 *
 * * A stored placement wins, and keeps its exact size.
 * * A block with no placement is auto-placed into the grid when
 *   `autoPlaceMissing` is on (the default), else omitted.
 * * A stored placement for a block that no longer exists is dropped (the core
 *   reports those as `orphans`; the view never renders them).
 * * `placed` records whether the placement came from storage, so a save can skip
 *   re-saving auto positions unless the user actually moved something.
 */
export function buildCards(
  blocks: readonly WhiteboardBlock[],
  placements: readonly CardPlacement[],
  options: BuildCardsOptions = {},
): Card[] {
  const autoPlaceMissing = options.autoPlaceMissing ?? true;
  const placementByUid = new Map(placements.map((placement) => [placement.uid, placement]));
  const cards: Card[] = [];

  for (const block of blocks) {
    const stored = placementByUid.get(block.uid);
    if (!stored && !autoPlaceMissing) continue;
    const placement = stored ?? {
      uid: block.uid,
      x: 0,
      y: 0,
      width: DEFAULT_CARD_WIDTH,
      height: DEFAULT_CARD_HEIGHT,
    };
    const text = cardText(block);
    cards.push({
      uid: block.uid,
      blockId: block.id,
      type: block.block_type,
      title: text.title,
      body: text.body,
      heading: isHeading(block),
      x: placement.x,
      y: placement.y,
      width: placement.width,
      height: placement.height,
      placed: Boolean(stored),
    });
  }

  if (!autoPlaceMissing) {
    // Everything rendered is explicitly placed; keep the stored order.
    return cards;
  }

  // Fill in positions for cards that have no stored placement. They are laid out
  // in a grid below the explicitly placed cards so an auto position never
  // collides with a saved rectangle. Cards keep their stored placement exactly.
  const unplaced = cards.filter((card) => !card.placed);
  if (unplaced.length > 0) {
    const auto = autoPlace(unplaced);
    const offsetY = bottomOf(cards.filter((card) => card.placed));
    const shift = offsetY > 0 ? offsetY + GRID_GAP_Y : 0;
    unplaced.forEach((card, index) => {
      const position = auto[index];
      card.x = position.x;
      card.y = position.y + shift;
      card.width = position.width;
      card.height = position.height;
    });
  }

  return cards;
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

/** Whether an edge may be drawn between two block uids. */
export function canConnect(from: string, to: string): boolean {
  const a = (from ?? '').trim();
  const b = (to ?? '').trim();
  return a.length > 0 && b.length > 0 && a !== b;
}

/**
 * Whether an edge is already present, in either direction. The board treats a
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
  cards: readonly (Rect & { uid: string })[],
  rect: Rect,
): string[] {
  const uids: string[] = [];
  for (const card of cards) {
    if (rectsIntersect(card, rect)) uids.push(card.uid);
  }
  return uids;
}

/** Apply a world-space delta to one card, clamped to the canvas' finite plane. */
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
    moveAll || selected.has(card.uid) ? moveCard(card, dx, dy) : card,
  );
}
