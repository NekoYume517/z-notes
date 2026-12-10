// Unit tests for the force layout (N25): determinism, settling and geometry.

import { describe, expect, it } from 'vitest';
import { ForceLayout } from './layout';
import type { GraphData } from './types';

function chain(count: number): GraphData {
  const nodes = Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    title: `笔记 ${index + 1}`,
    nodeType: 'note',
  }));
  const edges = Array.from({ length: count - 1 }, (_, index) => ({
    source: index + 1,
    target: index + 2,
  }));
  return { nodes, edges };
}

function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

describe('ForceLayout', () => {
  it('is deterministic for a given seed', () => {
    const first = new ForceLayout(chain(12), { seed: 7 });
    const second = new ForceLayout(chain(12), { seed: 7 });
    first.settle();
    second.settle();
    const a = first.positionOf(5);
    const b = second.positionOf(5);
    expect(a).not.toBeNull();
    expect(a).toEqual(b);
  });

  it('reports every node and only known positions', () => {
    const layout = new ForceLayout(chain(5));
    expect(layout.positions().size).toBe(5);
    expect(layout.positionOf(3)).not.toBeNull();
    expect(layout.positionOf(99)).toBeNull();
  });

  it('settles a small graph and stops consuming steps', () => {
    const layout = new ForceLayout(chain(8));
    layout.settle(2000);
    expect(layout.settled).toBe(true);
    const steps = layout.steps;
    expect(layout.step()).toBe(0);
    expect(layout.steps).toBe(steps);
  });

  it('brings linked nodes closer than the graph diameter', () => {
    const layout = new ForceLayout(chain(10));
    layout.settle(2000);
    const positions = layout.positions();
    const linked = distance(positions.get(1)!, positions.get(2)!);
    let farthest = 0;
    const points = [...positions.values()];
    for (let a = 0; a < points.length; a += 1) {
      for (let b = a + 1; b < points.length; b += 1) {
        farthest = Math.max(farthest, distance(points[a], points[b]));
      }
    }
    expect(linked).toBeLessThan(farthest);
  });

  it('handles an empty graph without throwing', () => {
    const layout = new ForceLayout({ nodes: [], edges: [] });
    expect(layout.step()).toBe(0);
    expect(layout.settled).toBe(true);
    expect(layout.positions().size).toBe(0);
  });
});
