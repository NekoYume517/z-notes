// Canvas painting for the graph view (N25).
//
// The renderer is a pure function over a `Scene`, so it can be unit-tested with
// a recording 2D-context stub. All colours come from the N2/N40 design tokens,
// resolved once by `resolveSceneTheme` (Canvas cannot use `var(--…)`).

import type { Scene, SceneTheme } from './types';

/** Fallbacks mirror tokens.css so the canvas still paints before tokens load. */
export const FALLBACK_SCENE_THEME: SceneTheme = {
  background: '#0d0d0f',
  edge: '#3a3a40',
  edgeFocus: '#3b82f6',
  node: '#161618',
  nodeBorder: '#3a3a40',
  nodeFocus: '#3b82f6',
  nodeNeighbour: '#7c5cff',
  label: '#e6e6e8',
  labelMuted: '#8a8a90',
  fontFamily: "'Segoe UI', system-ui, sans-serif",
  fontSize: 11,
};

function pick(read: (name: string) => string, name: string, fallback: string): string {
  const value = read(name).trim();
  return value || fallback;
}

/** Resolve a theme from `getComputedStyle(document.documentElement)`. */
export function resolveSceneTheme(read: (name: string) => string): SceneTheme {
  return {
    background: pick(read, '--color-bg', FALLBACK_SCENE_THEME.background),
    edge: pick(read, '--color-border-strong', FALLBACK_SCENE_THEME.edge),
    edgeFocus: pick(read, '--color-accent', FALLBACK_SCENE_THEME.edgeFocus),
    node: pick(read, '--color-surface', FALLBACK_SCENE_THEME.node),
    nodeBorder: pick(read, '--color-border-strong', FALLBACK_SCENE_THEME.nodeBorder),
    nodeFocus: pick(read, '--color-accent', FALLBACK_SCENE_THEME.nodeFocus),
    nodeNeighbour: pick(read, '--color-accent-2', FALLBACK_SCENE_THEME.nodeNeighbour),
    label: pick(read, '--color-text', FALLBACK_SCENE_THEME.label),
    labelMuted: pick(read, '--color-text-muted', FALLBACK_SCENE_THEME.labelMuted),
    fontFamily: pick(read, '--font-sans', FALLBACK_SCENE_THEME.fontFamily),
    fontSize: FALLBACK_SCENE_THEME.fontSize,
  };
}

export interface DrawStats {
  nodes: number;
  edges: number;
  labels: number;
}

/** Shorten a node title for its on-canvas label. */
export function shortLabel(title: string, max = 18): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) return '未命名';
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

/**
 * Paint a scene. Callers must already have applied the device-pixel-ratio
 * transform, so all coordinates here are CSS pixels.
 */
export function drawScene(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  theme: SceneTheme,
): DrawStats {
  ctx.save();
  ctx.fillStyle = theme.background;
  ctx.fillRect(0, 0, scene.width, scene.height);

  let edges = 0;
  for (const edge of scene.edges) {
    ctx.strokeStyle = edge.role === 'focus' ? theme.edgeFocus : theme.edge;
    ctx.globalAlpha = edge.role === 'focus' ? 0.9 : 0.45;
    ctx.lineWidth = edge.role === 'focus' ? 1.5 : 1;
    ctx.beginPath();
    ctx.moveTo(edge.ax, edge.ay);
    ctx.lineTo(edge.bx, edge.by);
    ctx.stroke();
    edges += 1;
  }
  ctx.globalAlpha = 1;

  for (const node of scene.nodes) {
    ctx.beginPath();
    ctx.arc(node.sx, node.sy, node.radius, 0, Math.PI * 2);
    ctx.fillStyle =
      node.role === 'focus'
        ? theme.nodeFocus
        : node.role === 'neighbour'
          ? theme.nodeNeighbour
          : theme.node;
    ctx.fill();
    ctx.strokeStyle = node.hovered ? theme.label : theme.nodeBorder;
    ctx.lineWidth = node.hovered ? 2 : 1;
    ctx.stroke();
    if (node.role === 'focus') {
      ctx.beginPath();
      ctx.arc(node.sx, node.sy, node.radius + 3, 0, Math.PI * 2);
      ctx.globalAlpha = 0.7;
      ctx.strokeStyle = theme.nodeFocus;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  let labels = 0;
  ctx.font = `${theme.fontSize}px ${theme.fontFamily}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (const node of scene.nodes) {
    if (!node.label) continue;
    ctx.fillStyle = node.role === 'focus' ? theme.label : theme.labelMuted;
    ctx.fillText(shortLabel(node.title), node.sx, node.sy + node.radius + 4);
    labels += 1;
  }

  ctx.restore();
  return { nodes: scene.nodes.length, edges, labels };
}
