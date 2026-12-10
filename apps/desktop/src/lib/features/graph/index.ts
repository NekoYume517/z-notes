// Public surface of the backlink graph feature (N25).
//
// `GraphView` is the mountable Canvas component; the remaining modules are the
// pure logic layer, exported so hosts and tests can compose them directly.

export { default as GraphView } from './GraphView.svelte';

export type {
  Camera,
  GraphData,
  GraphEdge,
  GraphNode,
  GraphSample,
  NodeRole,
  Point,
  Scene,
  SceneEdge,
  SceneNode,
  SceneOptions,
  SceneTheme,
  TickerState,
  ViewSize,
  WorldRect,
} from './types';

export {
  DEFAULT_MAX_NODES,
  adjacencyOf,
  degreesOf,
  edgeFromBacklink,
  mapLimit,
  neighbourhood,
  normaliseGraph,
  sampleGraph,
  tickerShouldRun,
} from './graphLogic';

export { ForceLayout } from './layout';
export type { ForceLayoutOptions } from './layout';

export {
  MAX_ZOOM,
  MIN_ZOOM,
  centerCamera,
  clampZoom,
  fitCamera,
  panCamera,
  screenToWorld,
  visibleWorldRect,
  worldToScreen,
  zoomCamera,
} from './camera';

export { buildScene, pickNode } from './scene';

export { drawScene, resolveSceneTheme, shortLabel, FALLBACK_SCENE_THEME } from './render';
export type { DrawStats } from './render';

export {
  abortError,
  cachedGraph,
  clearGraphCache,
  createGraphApi,
  createProgressThrottle,
  graphApi,
  isAbortError,
  loadGraph,
  refreshGraph,
  throwIfAborted,
} from './graphApi';
export type {
  GraphApi,
  GraphReadOptions,
  LoadedGraph,
  LoadGraphOptions,
  ProgressThrottle,
  ProgressThrottleOptions,
} from './graphApi';
