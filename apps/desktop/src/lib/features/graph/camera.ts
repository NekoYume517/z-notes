// Pan / zoom camera and viewport maths for the graph canvas (N25).
//
// The camera stores the world point at the canvas centre plus a zoom factor, so
// world -> screen is a pure affine transform. Culling uses the same transform,
// which keeps "what is drawn" and "what is clickable" consistent.

import type { Camera, Point, ViewSize, WorldRect } from './types';

export const MIN_ZOOM = 0.03;
export const MAX_ZOOM = 6;

export function clampZoom(zoom: number, min = MIN_ZOOM, max = MAX_ZOOM): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(max, Math.max(min, zoom));
}

export function worldToScreen(point: Point, camera: Camera, size: ViewSize): Point {
  return {
    x: (point.x - camera.cx) * camera.zoom + size.width / 2,
    y: (point.y - camera.cy) * camera.zoom + size.height / 2,
  };
}

export function screenToWorld(point: Point, camera: Camera, size: ViewSize): Point {
  return {
    x: (point.x - size.width / 2) / camera.zoom + camera.cx,
    y: (point.y - size.height / 2) / camera.zoom + camera.cy,
  };
}

/**
 * Pan by a screen-space delta where the content follows the pointer (drag
 * semantics): dragging right moves the graph right, so the camera centre moves
 * left by `dx / zoom`.
 */
export function panCamera(camera: Camera, dxScreen: number, dyScreen: number): Camera {
  return {
    cx: camera.cx - dxScreen / camera.zoom,
    cy: camera.cy - dyScreen / camera.zoom,
    zoom: camera.zoom,
  };
}

/**
 * Multiply the zoom by `factor`, keeping the world point under `anchor` pinned
 * to the same screen pixel (wheel zoom at the cursor).
 */
export function zoomCamera(
  camera: Camera,
  factor: number,
  anchor: Point,
  size: ViewSize,
  min = MIN_ZOOM,
  max = MAX_ZOOM,
): Camera {
  const zoom = clampZoom(camera.zoom * factor, min, max);
  if (zoom === camera.zoom) return camera;
  const world = screenToWorld(anchor, camera, size);
  return {
    cx: world.x - (anchor.x - size.width / 2) / zoom,
    cy: world.y - (anchor.y - size.height / 2) / zoom,
    zoom,
  };
}

/** Camera centred on one world point. */
export function centerCamera(point: Point, zoom: number): Camera {
  return { cx: point.x, cy: point.y, zoom: clampZoom(zoom) };
}

/**
 * Fit a set of world points into the viewport with `padding` screen pixels on
 * every side. Degenerates to a centred 1× view for an empty set or a single
 * point.
 */
export function fitCamera(
  points: Iterable<Point>,
  size: ViewSize,
  padding = 48,
  maxZoom = 2.5,
): Camera {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (const point of points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
    count += 1;
  }
  if (count === 0) return { cx: 0, cy: 0, zoom: 1 };

  const width = Math.max(1, size.width);
  const height = Math.max(1, size.height);
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const availableX = Math.max(1, width - padding * 2);
  const availableY = Math.max(1, height - padding * 2);
  const zoom = clampZoom(Math.min(availableX / spanX, availableY / spanY), MIN_ZOOM, maxZoom);
  return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, zoom };
}

/**
 * The world-space rectangle currently visible, expanded by `screenMargin`
 * pixels. Used for culling before projection.
 */
export function visibleWorldRect(
  camera: Camera,
  size: ViewSize,
  screenMargin = 0,
): WorldRect {
  const halfWidth = (Math.max(1, size.width) / 2 + screenMargin) / camera.zoom;
  const halfHeight = (Math.max(1, size.height) / 2 + screenMargin) / camera.zoom;
  return {
    minX: camera.cx - halfWidth,
    maxX: camera.cx + halfWidth,
    minY: camera.cy - halfHeight,
    maxY: camera.cy + halfHeight,
  };
}
