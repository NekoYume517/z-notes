// Unit tests for the whiteboard camera (N35): screen <-> world round-trips,
// pan/zoom pivots, culling and fit.

import { describe, expect, it } from 'vitest';
import {
  MAX_ZOOM,
  MIN_ZOOM,
  clampZoom,
  fitViewport,
  normalizeViewport,
  panViewport,
  screenDeltaToWorld,
  screenToWorld,
  visibleWorldRect,
  worldToScreen,
  zoomViewportAt,
} from './camera';
import { DEFAULT_VIEWPORT, type Size, type Viewport } from './types';

const size: Size = { width: 800, height: 600 };
const viewport: Viewport = { zoom: 2, panX: 100, panY: -50 };

describe('worldToScreen / screenToWorld', () => {
  it('maps the camera centre to the middle of the viewport', () => {
    const centre = worldToScreen({ x: 100, y: -50 }, viewport, size);
    expect(centre).toEqual({ x: 400, y: 300 });
  });

  it('round-trips every point back to itself', () => {
    const points = [
      { x: 0, y: 0 },
      { x: -1234.5, y: 987.25 },
      { x: 42, y: -42 },
    ];
    for (const point of points) {
      const screen = worldToScreen(point, viewport, size);
      const back = screenToWorld(screen, viewport, size);
      expect(back.x).toBeCloseTo(point.x, 10);
      expect(back.y).toBeCloseTo(point.y, 10);
    }
  });

  it('scales with the zoom factor', () => {
    // Same pan, two zooms: a 10-world-unit offset is 10 px at zoom 1, 20 px at 2.
    const atOne = worldToScreen({ x: 110, y: -50 }, { zoom: 1, panX: 100, panY: -50 }, size);
    const atTwo = worldToScreen({ x: 110, y: -50 }, viewport, size);
    expect(atOne.x - 400).toBeCloseTo(10, 10);
    expect(atTwo.x - 400).toBeCloseTo(20, 10);
  });

  it('is unaffected by zoom at the pan point itself', () => {
    for (const zoom of [0.5, 1, 3]) {
      const screen = worldToScreen({ x: 100, y: -50 }, { zoom, panX: 100, panY: -50 }, size);
      expect(screen).toEqual({ x: 400, y: 300 });
    }
  });
});

describe('panViewport', () => {
  it('moves the content with the pointer', () => {
    const before = worldToScreen({ x: 100, y: -50 }, viewport, size);
    const panned = panViewport(viewport, 40, 20);
    const after = worldToScreen({ x: 100, y: -50 }, panned, size);
    expect(after.x - before.x).toBeCloseTo(40, 10);
    expect(after.y - before.y).toBeCloseTo(20, 10);
  });

  it('leaves the zoom alone', () => {
    expect(panViewport(viewport, 10, 10).zoom).toBe(viewport.zoom);
  });
});

describe('zoomViewportAt', () => {
  it('keeps the world point under the anchor pinned', () => {
    const anchor = { x: 120, y: 510 };
    const before = screenToWorld(anchor, viewport, size);
    const zoomed = zoomViewportAt(viewport, 1.6, anchor, size);
    const after = screenToWorld(anchor, zoomed, size);
    expect(after.x).toBeCloseTo(before.x, 8);
    expect(after.y).toBeCloseTo(before.y, 8);
    expect(zoomed.zoom).toBeCloseTo(3.2, 10);
  });

  it('clamps at the zoom bounds and reports no change', () => {
    const maxed = zoomViewportAt(viewport, 100, { x: 0, y: 0 }, size);
    expect(maxed.zoom).toBe(MAX_ZOOM);
    const unchanged = zoomViewportAt(maxed, 2, { x: 0, y: 0 }, size);
    expect(unchanged).toBe(maxed);
  });

  it('clamps negative and non-finite factors', () => {
    expect(clampZoom(0)).toBe(MIN_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(1000)).toBe(MAX_ZOOM);
  });
});

describe('normalizeViewport', () => {
  it('repairs a stored viewport with an unusable zoom', () => {
    expect(normalizeViewport({ zoom: 0, panX: 5, panY: 6 })).toEqual({
      zoom: MIN_ZOOM,
      panX: 5,
      panY: 6,
    });
    expect(normalizeViewport({ zoom: Number.NaN, panX: Number.NaN, panY: 1 })).toEqual({
      zoom: 1,
      panX: 0,
      panY: 1,
    });
    expect(normalizeViewport(null)).toEqual(DEFAULT_VIEWPORT);
  });
});

describe('screenDeltaToWorld', () => {
  it('converts a screen drag into world units', () => {
    expect(screenDeltaToWorld(viewport, 100, -50)).toEqual({ x: 50, y: -25 });
  });
});

describe('visibleWorldRect', () => {
  it('covers the viewport plus the margin', () => {
    const rect = visibleWorldRect({ zoom: 1, panX: 0, panY: 0 }, size, 0);
    expect(rect).toEqual({ x: -400, y: -300, width: 800, height: 600 });

    const padded = visibleWorldRect({ zoom: 2, panX: 0, panY: 0 }, size, 200);
    expect(padded.width).toBeCloseTo((800 + 400) / 2, 10);
  });
});

describe('fitViewport', () => {
  it('centres the rectangle and picks a zoom that fits it', () => {
    const fitted = fitViewport({ x: 0, y: 0, width: 400, height: 300 }, size, 0, 4);
    expect(fitted.panX).toBe(200);
    expect(fitted.panY).toBe(150);
    expect(fitted.zoom).toBeCloseTo(2, 10);

    const topLeft = worldToScreen({ x: 0, y: 0 }, fitted, size);
    expect(topLeft.x).toBeCloseTo(0, 8);
    expect(topLeft.y).toBeCloseTo(0, 8);
  });

  it('caps the zoom so one card does not fill the screen', () => {
    const fitted = fitViewport({ x: 0, y: 0, width: 1, height: 1 }, size, 0, 2);
    expect(fitted.zoom).toBe(2);
  });

  it('handles a degenerate rectangle', () => {
    const fitted = fitViewport({ x: 0, y: 0, width: 0, height: 0 }, size, 48);
    expect(fitted.zoom).toBe(2);
    expect(fitted.panX).toBe(0);
  });
});
