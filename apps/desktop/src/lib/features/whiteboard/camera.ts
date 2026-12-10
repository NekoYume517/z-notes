/**
 * Screen <-> world transform for the whiteboard canvas (node N35).
 *
 * The stored viewport is `{ zoom, panX, panY }` where `panX`/`panY` are the
 * *world* point at the canvas centre. That makes both directions pure affine
 * maps with no mutable state, so hit testing, culling and rendering all agree by
 * construction:
 *
 *     screenX = (worldX - panX) * zoom + width / 2
 *     worldX  = (screenX - width / 2) / zoom + panX
 *
 * The same transform is applied by the DOM world layer's CSS `translate+scale`,
 * so what is painted and what is clickable never drift.
 */

import type { Point, Rect, Size, Viewport } from './types';
import { DEFAULT_VIEWPORT } from './types';

/** Zoom bounds: below 3% nothing is readable, above 8x cards are unusable. */
export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;

/** Clamp a zoom factor into [`MIN_ZOOM`], [`MAX_ZOOM`]; non-finite falls to 1. */
export function clampZoom(zoom: number, min = MIN_ZOOM, max = MAX_ZOOM): number {
  if (!Number.isFinite(zoom)) return DEFAULT_VIEWPORT.zoom;
  return Math.min(max, Math.max(min, zoom));
}

/** Normalise a viewport read from storage into a usable camera. */
export function normalizeViewport(viewport: Viewport | null | undefined): Viewport {
  if (!viewport) return DEFAULT_VIEWPORT;
  return {
    zoom: clampZoom(viewport.zoom),
    panX: Number.isFinite(viewport.panX) ? viewport.panX : 0,
    panY: Number.isFinite(viewport.panY) ? viewport.panY : 0,
  };
}

/** World point -> screen point. */
export function worldToScreen(point: Point, viewport: Viewport, size: Size): Point {
  return {
    x: (point.x - viewport.panX) * viewport.zoom + size.width / 2,
    y: (point.y - viewport.panY) * viewport.zoom + size.height / 2,
  };
}

/** Screen point -> world point (the inverse of {@link worldToScreen}). */
export function screenToWorld(point: Point, viewport: Viewport, size: Size): Point {
  return {
    x: (point.x - size.width / 2) / viewport.zoom + viewport.panX,
    y: (point.y - size.height / 2) / viewport.zoom + viewport.panY,
  };
}

/**
 * Pan by a screen-space delta with drag semantics: dragging right moves the
 * content right, so the camera centre moves left by `dx / zoom`.
 */
export function panViewport(
  viewport: Viewport,
  dxScreen: number,
  dyScreen: number,
): Viewport {
  return {
    zoom: viewport.zoom,
    panX: viewport.panX - dxScreen / viewport.zoom,
    panY: viewport.panY - dyScreen / viewport.zoom,
  };
}

/**
 * Multiply the zoom by `factor`, keeping the world point under `anchor` on the
 * same screen pixel (wheel zoom at the cursor).
 */
export function zoomViewportAt(
  viewport: Viewport,
  factor: number,
  anchor: Point,
  size: Size,
  min = MIN_ZOOM,
  max = MAX_ZOOM,
): Viewport {
  const zoom = clampZoom(viewport.zoom * factor, min, max);
  if (zoom === viewport.zoom) return viewport;
  const world = screenToWorld(anchor, viewport, size);
  return {
    panX: world.x - (anchor.x - size.width / 2) / zoom,
    panY: world.y - (anchor.y - size.height / 2) / zoom,
    zoom,
  };
}

/** A screen-space delta expressed in world units at the current zoom. */
export function screenDeltaToWorld(viewport: Viewport, dx: number, dy: number): Point {
  return { x: dx / viewport.zoom, y: dy / viewport.zoom };
}

/** The world-space rectangle currently visible, expanded by `margin` pixels. */
export function visibleWorldRect(viewport: Viewport, size: Size, margin = 0): Rect {
  const halfWidth = (Math.max(1, size.width) / 2 + margin) / viewport.zoom;
  const halfHeight = (Math.max(1, size.height) / 2 + margin) / viewport.zoom;
  return {
    x: viewport.panX - halfWidth,
    y: viewport.panY - halfHeight,
    width: halfWidth * 2,
    height: halfHeight * 2,
  };
}

/**
 * Frame `rect` in the viewport with `padding` screen pixels on every side.
 *
 * Degenerates to a centred 1x camera for a zero-area rect, which is what a note
 * with no cards should show.
 */
export function fitViewport(rect: Rect, size: Size, padding = 48, maxZoom = 2): Viewport {
  const width = Math.max(1, size.width);
  const height = Math.max(1, size.height);
  const availableX = Math.max(1, width - padding * 2);
  const availableY = Math.max(1, height - padding * 2);
  const spanX = Math.max(1, rect.width);
  const spanY = Math.max(1, rect.height);
  return {
    zoom: clampZoom(Math.min(availableX / spanX, availableY / spanY), MIN_ZOOM, maxZoom),
    panX: rect.x + rect.width / 2,
    panY: rect.y + rect.height / 2,
  };
}
