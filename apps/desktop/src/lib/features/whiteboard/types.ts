/**
 * Shared types for the whiteboard view (node N35).
 *
 * The whiteboard is a *view* of a note: the Markdown body stays the single
 * source of truth and these types only describe how the body's blocks are laid
 * out on a canvas. Nothing here is persisted as a document format — the layout
 * rows live in the same index database the editor writes to.
 *
 * Coordinate systems
 * ------------------
 * * **World** — the canvas plane. Card rectangles and edge endpoints live here,
 *   so a card keeps its place when the camera zooms or pans.
 * * **Screen** — pixels inside the viewport element. Pointer events and the
 *   marquee are expressed here; `camera.ts` converts between the two.
 */

/** A point in either space; the meaning depends on the function taking it. */
export interface Point {
  x: number;
  y: number;
}

/** An axis-aligned rectangle (`x`/`y` is the top-left corner). */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The viewport element's drawing area, in screen pixels. */
export interface Size {
  width: number;
  height: number;
}

/**
 * The camera, in the same shape the core stores (`whiteboard_layouts`): the
 * world point at the canvas centre plus a zoom factor.
 */
export interface Viewport {
  zoom: number;
  panX: number;
  panY: number;
}

/** A block as the whiteboard needs to see it (a subset of `NoteBlockDto`). */
export interface WhiteboardBlock {
  /** Rowid; only used as a display identity, never as a layout key. */
  id: number;
  /** Stable uid — the key `whiteboard_cards.block_uid` stores. */
  uid: string;
  /** Block kind (`paragraph`, `heading`, `code`, …). */
  block_type: string;
  content: string;
  props?: string | null;
  parent_block_id?: number | null;
  sort: number;
}

/** A card's persisted placement (matches `whiteboard_cards`). */
export interface CardPlacement {
  uid: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A card ready to render: its placement plus the block it presents. */
export interface Card extends CardPlacement {
  /** Block rowid, for selection hooks. */
  blockId: number;
  /** Block kind, used to pick the card's visual role. */
  type: string;
  /** First line / heading text shown as the card title. */
  title: string;
  /** Remaining text, clamped by the card body style. */
  body: string;
  /** Whether the card is a heading (rendered with an accent border). */
  heading: boolean;
  /** Whether the placement came from storage (as opposed to auto-placed). */
  placed: boolean;
}

/** A visual link between two cards (matches `whiteboard_edges`). */
export interface Edge {
  from: string;
  to: string;
  label: string | null;
}

/** One note's whiteboard state as the backend returns it. */
export interface WhiteboardSnapshot {
  viewport: Viewport;
  cards: CardPlacement[];
  edges: Edge[];
  /** Stored cards whose block no longer exists (kept, never rendered). */
  orphans: string[];
}

/** Default size a newly placed card gets. Mirrors the core's default. */
export const DEFAULT_CARD_WIDTH = 260;
export const DEFAULT_CARD_HEIGHT = 120;

export const DEFAULT_VIEWPORT: Viewport = { zoom: 1, panX: 0, panY: 0 };
