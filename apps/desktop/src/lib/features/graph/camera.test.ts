// Unit tests for the camera maths (N25): transforms, pan, zoom anchoring and
// the viewport fit.

import { describe, expect, it } from 'vitest';
import {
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
import type { Camera, ViewSize } from './types';

const size: ViewSize = { width: 800, height: 600 };
const camera: Camera = { cx: 0, cy: 0, zoom: 1 };

describe('world/screen transforms', () => {
  it('puts the camera centre at the viewport centre', () => {
    expect(worldToScreen({ x: 0, y: 0 }, camera, size)).toEqual({ x: 400, y: 300 });
    expect(worldToScreen({ x: 10, y: -10 }, { ...camera, zoom: 2 }, size)).toEqual({
      x: 420,
      y: 280,
    });
  });

  it('round-trips through screenToWorld', () => {
    const custom: Camera = { cx: 120, cy: -40, zoom: 1.75 };
    const world = { x: 33, y: 87 };
    const screen = worldToScreen(world, custom, size);
    const back = screenToWorld(screen, custom, size);
    expect(back.x).toBeCloseTo(world.x, 10);
    expect(back.y).toBeCloseTo(world.y, 10);
  });
});

describe('panCamera', () => {
  it('moves the centre opposite to the drag so content follows the pointer', () => {
    const panned = panCamera({ ...camera, zoom: 2 }, 20, -10);
    expect(panned.cx).toBe(-10);
    expect(panned.cy).toBe(5);
    expect(panned.zoom).toBe(2);
  });
});

describe('zoomCamera', () => {
  it('keeps the anchored world point under the same screen pixel', () => {
    const anchor = { x: 620, y: 180 };
    const before = screenToWorld(anchor, camera, size);
    const zoomed = zoomCamera(camera, 1.5, anchor, size);
    const after = screenToWorld(anchor, zoomed, size);
    expect(after.x).toBeCloseTo(before.x, 10);
    expect(after.y).toBeCloseTo(before.y, 10);
    expect(zoomed.zoom).toBeCloseTo(1.5, 10);
  });

  it('clamps to the zoom limits and is a no-op at the bound', () => {
    const atMax: Camera = { ...camera, zoom: MAX_ZOOM };
    expect(zoomCamera(atMax, 2, { x: 400, y: 300 }, size)).toBe(atMax);
    const far = zoomCamera(camera, 0.0001, { x: 400, y: 300 }, size);
    expect(far.zoom).toBe(MIN_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);
  });
});

describe('fitCamera and visibleWorldRect', () => {
  it('fits all points inside the padded viewport', () => {
    const points = [
      { x: -100, y: -50 },
      { x: 100, y: 50 },
    ];
    const fitted = fitCamera(points, size, 48);
    expect(fitted.cx).toBeCloseTo(0, 10);
    expect(fitted.cy).toBeCloseTo(0, 10);
    for (const point of points) {
      const screen = worldToScreen(point, fitted, size);
      expect(screen.x).toBeGreaterThanOrEqual(0);
      expect(screen.x).toBeLessThanOrEqual(size.width);
      expect(screen.y).toBeGreaterThanOrEqual(0);
      expect(screen.y).toBeLessThanOrEqual(size.height);
    }
  });

  it('falls back to a centred 1× camera for an empty set', () => {
    expect(fitCamera([], size)).toEqual({ cx: 0, cy: 0, zoom: 1 });
  });

  it('centres a single point at the zoom cap', () => {
    const fitted = fitCamera([{ x: 25, y: 30 }], size);
    expect(fitted).toEqual({ cx: 25, cy: 30, zoom: 2.5 });
  });

  it('derives the visible world rectangle with an optional margin', () => {
    const rect = visibleWorldRect({ cx: 0, cy: 0, zoom: 2 }, size, 40);
    expect(rect.minX).toBe(-220);
    expect(rect.maxX).toBe(220);
    expect(rect.minY).toBe(-170);
    expect(rect.maxY).toBe(170);
  });

  it('centers a camera on a point', () => {
    expect(centerCamera({ x: 5, y: 6 }, 1.2)).toEqual({ cx: 5, cy: 6, zoom: 1.2 });
  });
});
