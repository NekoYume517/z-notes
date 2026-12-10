// Scene projection and viewport culling for the graph canvas (N25).
//
// Every frame projects the sampled graph through the camera, drops nodes and
// edges outside the visible rectangle (plus a small margin), assigns focus
// roles and decides which labels are legible at the current zoom. The renderer
// only sees what actually needs painting.

import { degreesOf } from './graphLogic';
import { worldToScreen } from './camera';
import type {
  Camera,
  GraphSample,
  Point,
  Scene,
  SceneEdge,
  SceneNode,
  SceneOptions,
  ViewSize,
} from './types';

const ROLE_ORDER: Record<SceneNode['role'], number> = {
  normal: 0,
  neighbour: 1,
  focus: 2,
};

/**
 * Degree cache keyed by the sample object. Sampling returns a fresh object, so
 * an entry never goes stale; rebuilding the adjacency map on every animation
 * frame would otherwise repeat the same O(E) work.
 */
const degreeCache = new WeakMap<GraphSample, Map<number, number>>();

function degreesFor(sample: GraphSample): Map<number, number> {
  let degrees = degreeCache.get(sample);
  if (!degrees) {
    degrees = degreesOf(sample);
    degreeCache.set(sample, degrees);
  }
  return degrees;
}

function nodeRadius(degree: number): number {
  return 4 + Math.min(6, Math.sqrt(degree) * 1.6);
}

/**
 * Project and cull the graph into a flat scene.
 *
 * Node culling is screen-space (the radius is included); edge culling is a
 * simple expanded bounding-box test, so an edge that crosses the viewport from
 * two offscreen endpoints still renders. Nodes are ordered normal → neighbour →
 * focus so the current note paints on top.
 */
export function buildScene(
  sample: GraphSample,
  positions: Map<number, Point>,
  camera: Camera,
  size: ViewSize,
  options: SceneOptions = {},
): Scene {
  const degrees = degreesFor(sample);
  const focusId = sample.focusId;
  const neighbours = new Set(sample.focusNeighbours);
  const margin = options.margin ?? 24;
  const width = size.width;
  const height = size.height;

  const screen = new Map<number, Point>();
  for (const node of sample.nodes) {
    const position = positions.get(node.id);
    if (!position) continue;
    screen.set(node.id, worldToScreen(position, camera, size));
  }

  const nodes: SceneNode[] = [];
  for (const node of sample.nodes) {
    const projected = screen.get(node.id);
    if (!projected) continue;
    const role: SceneNode['role'] =
      node.id === focusId ? 'focus' : neighbours.has(node.id) ? 'neighbour' : 'normal';
    if (options.focusOnly && focusId !== null && role === 'normal') continue;
    const degree = degrees.get(node.id) ?? 0;
    const radius = nodeRadius(degree);
    if (
      projected.x < -radius - margin ||
      projected.x > width + radius + margin ||
      projected.y < -radius - margin ||
      projected.y > height + radius + margin
    ) {
      continue;
    }
    const label =
      role !== 'normal' ? camera.zoom >= 0.45 : camera.zoom >= 0.9 && degree >= 1;
    nodes.push({
      ...node,
      sx: projected.x,
      sy: projected.y,
      radius,
      degree,
      role,
      label,
      hovered: node.id === options.hoveredId,
    });
  }

  const kept = options.focusOnly && focusId !== null ? new Set(nodes.map((node) => node.id)) : null;

  const edges: SceneEdge[] = [];
  for (const edge of sample.edges) {
    if (kept && (!kept.has(edge.source) || !kept.has(edge.target))) continue;
    const source = screen.get(edge.source);
    const target = screen.get(edge.target);
    if (!source || !target) continue;
    if (
      Math.max(source.x, target.x) < -margin ||
      Math.min(source.x, target.x) > width + margin ||
      Math.max(source.y, target.y) < -margin ||
      Math.min(source.y, target.y) > height + margin
    ) {
      continue;
    }
    const isFocusEdge = focusId !== null && (edge.source === focusId || edge.target === focusId);
    edges.push({
      ax: source.x,
      ay: source.y,
      bx: target.x,
      by: target.y,
      role: isFocusEdge ? 'focus' : 'normal',
    });
  }

  nodes.sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
  edges.sort((a, b) => (a.role === b.role ? 0 : a.role === 'normal' ? -1 : 1));

  return { nodes, edges, width, height, focusId };
}

/** Hit-test a screen point against the painted nodes (topmost first). */
export function pickNode(scene: Scene, point: Point): SceneNode | null {
  let best: SceneNode | null = null;
  let bestDistance = Infinity;
  for (let i = scene.nodes.length - 1; i >= 0; i -= 1) {
    const node = scene.nodes[i];
    const dx = point.x - node.sx;
    const dy = point.y - node.sy;
    const distance = dx * dx + dy * dy;
    const reach = node.radius + 4;
    if (distance <= reach * reach && distance < bestDistance) {
      best = node;
      bestDistance = distance;
    }
  }
  return best;
}
