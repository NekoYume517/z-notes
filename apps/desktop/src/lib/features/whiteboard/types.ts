/**
 * Shared types for the whiteboard view (node N35 rework).
 *
 * The whiteboard is a *view* of a note: the Markdown body stays the single
 * source of truth and these types only describe how the body's *sections* are
 * laid out on a canvas. Nothing here is persisted as a document format — the
 * layout rows live in the same index database the editor writes to.
 *
 * Identity is a section anchor (`Section.anchor`), never a block uid: the
 * editor saves by replacing every block row, so only document structure is
 * stable across a save. See `sections.ts` and the core `sections_of`.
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

/** One section of a note's Markdown (mirror of the core's `Section`). */
export interface Section {
  /** Stable anchor key; the `whiteboard_cards.anchor_key` value. */
  anchor: string;
  /** Heading level (`0` for the synthetic body section). */
  level: number;
  /** Heading text, or `正文` for the leading body section. */
  title: string;
  /** Section body with the heading line removed, trimmed. */
  text: string;
}

/** A card's persisted placement (matches `whiteboard_cards`). */
export interface CardPlacement {
  /** Section anchor this placement belongs to. */
  anchor: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A card ready to render: its placement plus the section it presents. */
export interface Card extends CardPlacement {
  title: string;
  text: string;
  /** Heading level; drives the card's visual role. */
  level: number;
  /** Whether the card is a heading (rendered with an accent border). */
  heading: boolean;
  /** Whether the placement came from storage (as opposed to auto-placed). */
  placed: boolean;
}

/** A visual link between two cards (matches `whiteboard_edges`). */
export interface Edge {
  /** Source section anchor. */
  from: string;
  /** Target section anchor. */
  to: string;
  label: string | null;
}

/** One note's whiteboard state as the backend returns it. */
export interface WhiteboardSnapshot {
  viewport: Viewport;
  cards: CardPlacement[];
  edges: Edge[];
  /** Stored cards whose section no longer exists (kept, never rendered). */
  orphans: string[];
}

/** Default size a newly placed card gets. Mirrors the core's default. */
export const DEFAULT_CARD_WIDTH = 260;
export const DEFAULT_CARD_HEIGHT = 120;

export const DEFAULT_VIEWPORT: Viewport = { zoom: 1, panX: 0, panY: 0 };
