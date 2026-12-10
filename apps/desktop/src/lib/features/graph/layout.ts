// Force-directed layout for the backlink graph (N25).
//
// A compact Verlet-style simulation: repulsion comes from a uniform spatial
// grid (so a frame is O(n) instead of O(n²) at the 2000-node cap), links pull
// their endpoints toward an ideal length, and a light gravity keeps the cloud
// centred. It is deterministic for a given `seed`, which makes the behaviour
// testable and keeps a reopened graph visually stable.

import { degreesOf } from './graphLogic';
import type { GraphData, Point } from './types';

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export interface ForceLayoutOptions {
  /** Rest length of a link, in world units. */
  idealLength?: number;
  /** Repulsion constant (force at one unit of distance). */
  repulsion?: number;
  /** Spring strength toward `idealLength`. */
  springStrength?: number;
  /** Pull toward the origin, per world unit. */
  gravity?: number;
  /** Velocity retained each step. */
  damping?: number;
  /** Velocity clamp, which also caps forces. */
  maxSpeed?: number;
  /** Hard stop for the ticker. */
  maxSteps?: number;
  /** Initial-placement jitter seed. */
  seed?: number;
}

type ResolvedOptions = Required<ForceLayoutOptions>;

const DEFAULT_OPTIONS: ResolvedOptions = {
  idealLength: 80,
  repulsion: 8200,
  springStrength: 0.02,
  gravity: 0.0004,
  damping: 0.86,
  maxSpeed: 16,
  maxSteps: 600,
  seed: 1,
};

/** Small deterministic PRNG (mulberry32). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export class ForceLayout {
  private readonly ids: number[];
  private readonly index: Map<number, number>;
  private readonly xs: Float64Array;
  private readonly ys: Float64Array;
  private readonly vxs: Float64Array;
  private readonly vys: Float64Array;
  private readonly edgeIndices: Array<[number, number]>;
  private readonly options: ResolvedOptions;
  private stepCount = 0;
  private calmSteps = 0;
  private stable = false;
  private readonly positionCache = new Map<number, Point>();

  constructor(data: GraphData, options: ForceLayoutOptions = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    const degrees = degreesOf(data);

    // High-degree notes start near the centre; the spiral then spreads outward
    // so the initial frame is already legible before the simulation settles.
    const order = [...data.nodes].sort((a, b) => {
      const byDegree = (degrees.get(b.id) ?? 0) - (degrees.get(a.id) ?? 0);
      return byDegree !== 0 ? byDegree : a.id - b.id;
    });
    this.ids = order.map((node) => node.id);
    this.index = new Map(this.ids.map((id, position) => [id, position]));

    const count = this.ids.length;
    this.xs = new Float64Array(count);
    this.ys = new Float64Array(count);
    this.vxs = new Float64Array(count);
    this.vys = new Float64Array(count);

    const random = mulberry32(this.options.seed);
    for (let position = 0; position < count; position += 1) {
      const radius = this.options.idealLength * 0.55 * Math.sqrt(position + 1);
      const angle = position * GOLDEN_ANGLE + random() * 0.6;
      this.xs[position] = Math.cos(angle) * radius;
      this.ys[position] = Math.sin(angle) * radius;
    }

    this.edgeIndices = [];
    for (const edge of data.edges) {
      const source = this.index.get(edge.source);
      const target = this.index.get(edge.target);
      if (source === undefined || target === undefined || source === target) continue;
      this.edgeIndices.push([source, target]);
    }
  }

  /** Advance one simulation step. Returns the largest displacement. */
  step(): number {
    if (this.stable) return 0;
    const { idealLength, repulsion, springStrength, gravity, damping, maxSpeed, maxSteps } =
      this.options;
    const count = this.ids.length;
    if (count === 0) {
      this.stable = true;
      return 0;
    }

    const fx = new Float64Array(count);
    const fy = new Float64Array(count);

    // Repulsion: only nodes in the 3×3 cell neighbourhood can be within the
    // force radius, which keeps a 2000-node frame cheap.
    const cell = Math.max(idealLength, 32);
    const buckets = new Map<string, number[]>();
    for (let i = 0; i < count; i += 1) {
      const key = `${Math.floor(this.xs[i] / cell)},${Math.floor(this.ys[i] / cell)}`;
      const bucket = buckets.get(key);
      if (bucket) bucket.push(i);
      else buckets.set(key, [i]);
    }
    for (let i = 0; i < count; i += 1) {
      const cellX = Math.floor(this.xs[i] / cell);
      const cellY = Math.floor(this.ys[i] / cell);
      for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
        for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
          const bucket = buckets.get(`${cellX + offsetX},${cellY + offsetY}`);
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue;
            let dx = this.xs[i] - this.xs[j];
            let dy = this.ys[i] - this.ys[j];
            let distanceSquared = dx * dx + dy * dy;
            if (distanceSquared < 1) {
              dx = (i + 1) * 0.01;
              dy = (j + 1) * 0.01;
              distanceSquared = dx * dx + dy * dy;
            }
            const distance = Math.sqrt(distanceSquared);
            const force = Math.min(repulsion / Math.max(distanceSquared, 1), maxSpeed);
            const ux = dx / distance;
            const uy = dy / distance;
            fx[i] += ux * force;
            fy[i] += uy * force;
            fx[j] -= ux * force;
            fy[j] -= uy * force;
          }
        }
      }
    }

    // Springs along wiki links.
    for (const [source, target] of this.edgeIndices) {
      let dx = this.xs[target] - this.xs[source];
      let dy = this.ys[target] - this.ys[source];
      let distance = Math.sqrt(dx * dx + dy * dy);
      if (distance < 0.01) {
        dx = 0.01;
        dy = 0;
        distance = 0.01;
      }
      const force = clamp((distance - idealLength) * springStrength, -maxSpeed, maxSpeed);
      const ux = dx / distance;
      const uy = dy / distance;
      fx[source] += ux * force;
      fy[source] += uy * force;
      fx[target] -= ux * force;
      fy[target] -= uy * force;
    }

    // Gravity + integration.
    let maxDisplacement = 0;
    for (let i = 0; i < count; i += 1) {
      fx[i] -= this.xs[i] * gravity;
      fy[i] -= this.ys[i] * gravity;
      let vx = (this.vxs[i] + fx[i]) * damping;
      let vy = (this.vys[i] + fy[i]) * damping;
      const speed = Math.hypot(vx, vy);
      if (speed > maxSpeed) {
        const scale = maxSpeed / speed;
        vx *= scale;
        vy *= scale;
      }
      this.vxs[i] = vx;
      this.vys[i] = vy;
      this.xs[i] += vx;
      this.ys[i] += vy;
      maxDisplacement = Math.max(maxDisplacement, Math.abs(vx), Math.abs(vy));
    }

    this.stepCount += 1;
    if (maxDisplacement < 0.08) this.calmSteps += 1;
    else this.calmSteps = 0;
    if (this.calmSteps >= 2 || this.stepCount >= maxSteps) this.stable = true;
    return maxDisplacement;
  }

  /** Run steps until the simulation settles or `maxSteps` is reached. */
  settle(maxSteps = this.options.maxSteps): void {
    for (let i = 0; i < maxSteps && !this.stable; i += 1) {
      this.step();
    }
  }

  /**
   * All node positions. The map and its point objects are reused across calls,
   * so the render loop can read it every frame without allocating; callers that
   * keep the values must copy them.
   */
  positions(): Map<number, Point> {
    for (let i = 0; i < this.ids.length; i += 1) {
      const point = this.positionCache.get(this.ids[i]);
      if (point) {
        point.x = this.xs[i];
        point.y = this.ys[i];
      } else {
        this.positionCache.set(this.ids[i], { x: this.xs[i], y: this.ys[i] });
      }
    }
    return this.positionCache;
  }

  positionOf(id: number): Point | null {
    const index = this.index.get(id);
    if (index === undefined) return null;
    return { x: this.xs[index], y: this.ys[index] };
  }

  get settled(): boolean {
    return this.stable;
  }

  get steps(): number {
    return this.stepCount;
  }
}
