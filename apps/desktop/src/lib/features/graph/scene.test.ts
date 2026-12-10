// Unit tests for scene projection/culling (N25) and the canvas painter.

import { describe, expect, it } from 'vitest';
import { buildScene, pickNode } from './scene';
import { FALLBACK_SCENE_THEME, drawScene, resolveSceneTheme, shortLabel } from './render';
import type { Camera, GraphSample, Point, Scene, SceneTheme, ViewSize } from './types';

const size: ViewSize = { width: 400, height: 300 };
const camera: Camera = { cx: 0, cy: 0, zoom: 1 };

function sample(
  nodes: Array<{ id: number; title?: string }>,
  edges: Array<[number, number]>,
  extra: Partial<GraphSample> = {},
): GraphSample {
  return {
    nodes: nodes.map((node) => ({
      id: node.id,
      title: node.title ?? `笔记 ${node.id}`,
      nodeType: 'note',
    })),
    edges: edges.map(([source, target]) => ({ source, target })),
    totalNodes: nodes.length,
    totalEdges: edges.length,
    sampled: false,
    focusId: null,
    focusNeighbours: [],
    ...extra,
  };
}

describe('buildScene', () => {
  it('projects world points into screen space', () => {
    const positions = new Map<number, Point>([[1, { x: 0, y: 0 }]]);
    const scene = buildScene(sample([{ id: 1 }], []), positions, camera, size);
    expect(scene.nodes).toHaveLength(1);
    expect(scene.nodes[0].sx).toBe(200);
    expect(scene.nodes[0].sy).toBe(150);
    expect(scene.width).toBe(400);
  });

  it('culls nodes outside the viewport but keeps the margin', () => {
    const positions = new Map<number, Point>([
      [1, { x: 0, y: 0 }],
      [2, { x: 500, y: 0 }],
      [3, { x: 210, y: 0 }],
    ]);
    const scene = buildScene(sample([{ id: 1 }, { id: 2 }, { id: 3 }], [[2, 3]]), positions, camera, size, {
      margin: 24,
    });
    const ids = scene.nodes.map((node) => node.id);
    expect(ids).toContain(1);
    expect(ids).not.toContain(2); // 500px right of centre: far outside + margin
    expect(ids).toContain(3); // just inside the margin
  });

  it('drops edges whose endpoints are both offscreen', () => {
    const positions = new Map<number, Point>([
      [1, { x: 0, y: 0 }],
      [2, { x: 900, y: 900 }],
      [3, { x: 1000, y: 900 }],
    ]);
    const scene = buildScene(
      sample([{ id: 1 }, { id: 2 }, { id: 3 }], [[1, 2], [2, 3]]),
      positions,
      camera,
      size,
      { margin: 0 },
    );
    expect(scene.edges).toHaveLength(1);
    expect(scene.edges[0]).toMatchObject({ ax: 200, ay: 150 });
  });

  it('keeps an edge that crosses the viewport from two offscreen endpoints', () => {
    const positions = new Map<number, Point>([
      [1, { x: -400, y: 0 }],
      [2, { x: 400, y: 0 }],
    ]);
    const scene = buildScene(sample([{ id: 1 }, { id: 2 }], [[1, 2]]), positions, camera, size, {
      margin: 0,
    });
    expect(scene.nodes).toHaveLength(0);
    expect(scene.edges).toHaveLength(1);
  });

  it('marks focus and neighbour roles and paints focus nodes last', () => {
    const positions = new Map<number, Point>([
      [1, { x: 0, y: 0 }],
      [2, { x: 30, y: 0 }],
      [3, { x: -30, y: 0 }],
    ]);
    const scene = buildScene(
      sample([{ id: 1 }, { id: 2 }, { id: 3 }], [[1, 2], [1, 3]], {
        focusId: 1,
        focusNeighbours: [2, 3],
      }),
      positions,
      camera,
      size,
    );
    expect(scene.focusId).toBe(1);
    expect(scene.nodes[scene.nodes.length - 1].role).toBe('focus');
    expect(scene.nodes.filter((node) => node.role === 'neighbour')).toHaveLength(2);
    expect(scene.edges.every((edge) => edge.role === 'focus')).toBe(true);
  });

  it('only labels nodes at a legible zoom', () => {
    const positions = new Map<number, Point>([
      [1, { x: 0, y: 0 }],
      [2, { x: 20, y: 0 }],
    ]);
    const data = sample([{ id: 1 }, { id: 2 }], [[1, 2]], { focusId: 1, focusNeighbours: [2] });
    const far = buildScene(data, positions, { ...camera, zoom: 0.2 }, size);
    expect(far.nodes.some((node) => node.label)).toBe(false);
    const near = buildScene(data, positions, { ...camera, zoom: 1 }, size);
    expect(near.nodes.find((node) => node.id === 1)?.label).toBe(true);
  });

  it('carries the hovered node through', () => {
    const positions = new Map<number, Point>([[1, { x: 0, y: 0 }]]);
    const scene = buildScene(sample([{ id: 1 }], []), positions, camera, size, { hoveredId: 1 });
    expect(scene.nodes[0].hovered).toBe(true);
  });

  it('keeps only the focus neighbourhood in focusOnly mode', () => {
    const positions = new Map<number, Point>([
      [1, { x: 0, y: 0 }],
      [2, { x: 30, y: 0 }],
      [3, { x: -30, y: 0 }],
    ]);
    const data = sample([{ id: 1 }, { id: 2 }, { id: 3 }], [[1, 2], [2, 3]], {
      focusId: 1,
      focusNeighbours: [2],
    });
    const scene = buildScene(data, positions, camera, size, { focusOnly: true });
    expect(scene.nodes.map((node) => node.id).sort()).toEqual([1, 2]);
    expect(scene.edges).toHaveLength(1);
    expect(scene.edges[0]).toMatchObject({ role: 'focus' });
  });
});

describe('pickNode', () => {
  const positions = new Map<number, Point>([
    [1, { x: 0, y: 0 }],
    [2, { x: 40, y: 0 }],
  ]);
  const scene = buildScene(sample([{ id: 1 }, { id: 2 }], [[1, 2]]), positions, camera, size);

  it('hits a node within its radius', () => {
    expect(pickNode(scene, { x: 200, y: 150 })?.id).toBe(1);
  });

  it('misses empty space', () => {
    expect(pickNode(scene, { x: 20, y: 20 })).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Renderer                                                                    */
/* -------------------------------------------------------------------------- */

interface Recorded {
  calls: string[];
  fills: string[];
  strokes: string[];
  texts: Array<{ text: string; x: number; y: number }>;
}

/** A minimal 2D-context recorder covering only what `drawScene` uses. */
function recorder(): { ctx: CanvasRenderingContext2D; log: Recorded } {
  const log: Recorded = { calls: [], fills: [], strokes: [], texts: [] };
  let fillStyle = '';
  let strokeStyle = '';
  const ctx = {
    get fillStyle(): string {
      return fillStyle;
    },
    set fillStyle(value: string) {
      fillStyle = value;
    },
    get strokeStyle(): string {
      return strokeStyle;
    },
    set strokeStyle(value: string) {
      strokeStyle = value;
    },
    globalAlpha: 1,
    lineWidth: 1,
    font: '',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    save: () => log.calls.push('save'),
    restore: () => log.calls.push('restore'),
    beginPath: () => log.calls.push('beginPath'),
    fillRect: () => {
      log.calls.push('fillRect');
      log.fills.push(fillStyle);
    },
    arc: () => log.calls.push('arc'),
    moveTo: () => log.calls.push('moveTo'),
    lineTo: () => log.calls.push('lineTo'),
    fill: () => {
      log.calls.push('fill');
      log.fills.push(fillStyle);
    },
    stroke: () => {
      log.calls.push('stroke');
      log.strokes.push(strokeStyle);
    },
    fillText: (text: string, x: number, y: number) => {
      log.calls.push('fillText');
      log.texts.push({ text, x, y });
    },
  } as unknown as CanvasRenderingContext2D;
  return { ctx, log };
}

const theme: SceneTheme = FALLBACK_SCENE_THEME;

function sceneWith(nodes: Scene['nodes'], edges: Scene['edges'] = []): Scene {
  return { nodes, edges, width: 400, height: 300, focusId: null };
}

function sceneNode(overrides: Partial<Scene['nodes'][number]> = {}): Scene['nodes'][number] {
  return {
    id: 1,
    title: '笔记 1',
    nodeType: 'note',
    sx: 100,
    sy: 100,
    radius: 5,
    degree: 1,
    role: 'normal',
    label: false,
    hovered: false,
    ...overrides,
  };
}

describe('drawScene', () => {
  it('clears the canvas with the background token', () => {
    const { ctx, log } = recorder();
    const stats = drawScene(ctx, sceneWith([sceneNode()]), theme);
    expect(log.calls[0]).toBe('save');
    expect(log.fills[0]).toBe(theme.background);
    expect(log.calls[log.calls.length - 1]).toBe('restore');
    expect(stats).toEqual({ nodes: 1, edges: 0, labels: 0 });
  });

  it('paints edges before nodes and focus edges in the accent colour', () => {
    const { ctx, log } = recorder();
    drawScene(
      ctx,
      sceneWith(
        [sceneNode()],
        [
          { ax: 0, ay: 0, bx: 1, by: 1, role: 'normal' },
          { ax: 0, ay: 0, bx: 2, by: 2, role: 'focus' },
        ],
      ),
      theme,
    );
    const firstArc = log.calls.indexOf('arc');
    const lastStrokeEdge = log.calls.lastIndexOf('stroke');
    expect(log.strokes).toContain(theme.edgeFocus);
    expect(log.strokes).toContain(theme.edge);
    expect(firstArc).toBeLessThan(lastStrokeEdge);
  });

  it('draws a ring and label for the focus node', () => {
    const { ctx, log } = recorder();
    const stats = drawScene(
      ctx,
      sceneWith([sceneNode({ role: 'focus', label: true, title: '当前笔记' })]),
      theme,
    );
    expect(log.fills).toContain(theme.nodeFocus);
    expect(stats.labels).toBe(1);
    expect(log.texts[0].text).toBe('当前笔记');
  });

  it('skips labels on nodes that did not earn one', () => {
    const { ctx, log } = recorder();
    const stats = drawScene(ctx, sceneWith([sceneNode({ label: false })]), theme);
    expect(stats.labels).toBe(0);
    expect(log.texts).toHaveLength(0);
  });
});

describe('resolveSceneTheme', () => {
  it('reads the semantic tokens and falls back when empty', () => {
    const values: Record<string, string> = {
      '--color-bg': '#000',
      '--color-accent': '#0af',
      '--font-sans': 'Test Sans',
    };
    const resolved = resolveSceneTheme((name) => values[name] ?? '');
    expect(resolved.background).toBe('#000');
    expect(resolved.edgeFocus).toBe('#0af');
    expect(resolved.fontFamily).toBe('Test Sans');
    expect(resolved.edge).toBe(FALLBACK_SCENE_THEME.edge);
  });
});

describe('shortLabel', () => {
  it('truncates long titles and names empty ones', () => {
    expect(shortLabel('短标题')).toBe('短标题');
    expect(shortLabel('  ')).toBe('未命名');
    const long = shortLabel('一'.repeat(40), 10);
    expect(long).toHaveLength(10);
    expect(long.endsWith('…')).toBe(true);
  });
});
