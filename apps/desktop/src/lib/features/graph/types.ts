// Shared types for the backlink graph view (N25).
//
// The view is deliberately split into three layers:
//
//   graphApi.ts   — reads `links` data (`list_tree` + one bulk `list_links`)
//   graphLogic.ts — pure build / sample / focus helpers (unit-tested)
//   layout.ts, camera.ts, scene.ts, render.ts — pure layout / culling / draw
//   GraphView.svelte — Canvas host, ticker and pointer interaction
//
// Keeping the data shape plain (`GraphData`) lets tests and future callers feed
// the graph without a Tauri WebView.

/** One note row the graph draws. Folders are filtered out by the loader. */
export interface GraphNode {
  id: number;
  title: string;
  nodeType: string;
}

/** One resolved wiki-link edge, source note -> target note. */
export interface GraphEdge {
  source: number;
  target: number;
}

/** The complete (already de-duplicated) graph input. */
export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface SampleOptions {
  /** Maximum number of rendered nodes. Defaults to 2000. */
  maxNodes?: number;
  /** The current note; it and its direct neighbours are always kept. */
  focusId?: number | null;
}

/** A graph after degree-based sampling, ready for the layout. */
export interface GraphSample extends GraphData {
  /** Note count in the full graph before sampling. */
  totalNodes: number;
  /** Edge count in the full graph before sampling. */
  totalEdges: number;
  /** True when nodes were dropped to honour `maxNodes`. */
  sampled: boolean;
  /** The focus note, when it survived sampling. */
  focusId: number | null;
  /** Direct neighbours of the focus note that survived sampling. */
  focusNeighbours: number[];
}

export interface Point {
  x: number;
  y: number;
}

/**
 * Camera in world coordinates: `(cx, cy)` is the world point at the canvas
 * centre and `zoom` is screen pixels per world unit.
 */
export interface Camera {
  cx: number;
  cy: number;
  zoom: number;
}

export interface ViewSize {
  width: number;
  height: number;
}

export interface WorldRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export type NodeRole = 'focus' | 'neighbour' | 'normal';

/** One node projected to screen space, ready for the renderer. */
export interface SceneNode extends GraphNode {
  sx: number;
  sy: number;
  radius: number;
  degree: number;
  role: NodeRole;
  label: boolean;
  hovered: boolean;
}

export interface SceneEdge {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  role: 'focus' | 'normal';
}

/** The culled, projected frame the renderer paints. */
export interface Scene {
  nodes: SceneNode[];
  edges: SceneEdge[];
  width: number;
  height: number;
  focusId: number | null;
}

export interface SceneOptions {
  hoveredId?: number | null;
  /** Extra screen-space margin kept alive around the viewport, in px. */
  margin?: number;
  /** Keep only the focus note and its direct neighbours. */
  focusOnly?: boolean;
}

/** Concrete canvas colours resolved from the N40/N2 tokens. */
export interface SceneTheme {
  background: string;
  edge: string;
  edgeFocus: string;
  node: string;
  nodeBorder: string;
  nodeFocus: string;
  nodeNeighbour: string;
  label: string;
  labelMuted: string;
  fontFamily: string;
  fontSize: number;
}

export interface TickerState {
  /** Page Visibility API: `document.hidden`. */
  hidden: boolean;
  /** The canvas scrolled out of the window (IntersectionObserver). */
  offscreen?: boolean;
  /** `prefers-reduced-motion: reduce`. */
  reducedMotion: boolean;
  /** The force simulation reached rest. */
  settled: boolean;
}
