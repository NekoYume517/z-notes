// Unit tests for whiteboard projection, hit testing and edge geometry (N35):
// marquee selection, topmost hit, culling and the world-layer transform.

import { describe, expect, it } from 'vitest';
import {
  cardsBounds,
  edgeGeometry,
  hitTest,
  marqueeSelection,
  normaliseRect,
  projectRect,
  rectContains,
  rectsOverlap,
  visibleCards,
  worldTransform,
} from './scene';
import type { Card, Size, Viewport } from './types';

const size: Size = { width: 800, height: 600 };
const viewport: Viewport = { zoom: 1, panX: 0, panY: 0 };

function card(uid: string, x: number, y: number, width = 100, height = 50): Card {
  return {
    uid,
    blockId: Number(uid.replace(/\D/g, '') || 1),
    type: 'paragraph',
    title: uid,
    body: '',
    heading: false,
    x,
    y,
    width,
    height,
    placed: true,
  };
}

describe('rect geometry', () => {
  it('detects overlap and containment', () => {
    expect(rectsOverlap({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 5, width: 10, height: 10 })).toBe(true);
    expect(rectsOverlap({ x: 0, y: 0, width: 10, height: 10 }, { x: 20, y: 20, width: 1, height: 1 })).toBe(false);
    expect(rectContains({ x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 10 })).toBe(true);
    expect(rectContains({ x: 0, y: 0, width: 10, height: 10 }, { x: 11, y: 5 })).toBe(false);
  });

  it('normalises a rectangle dragged in any direction', () => {
    expect(normaliseRect({ x: 40, y: 30 }, { x: 10, y: 5 })).toEqual({
      x: 10,
      y: 5,
      width: 30,
      height: 25,
    });
  });
});

describe('projectRect', () => {
  it('maps a world rectangle into screen space', () => {
    const projected = projectRect({ x: -100, y: 100, width: 200, height: 100 }, viewport, size);
    expect(projected).toEqual({ x: 300, y: 400, width: 200, height: 100 });

    const zoomed = projectRect({ x: -100, y: 100, width: 200, height: 100 }, { zoom: 2, panX: 0, panY: 0 }, size);
    expect(zoomed).toEqual({ x: 200, y: 500, width: 400, height: 200 });
  });
});

describe('hitTest', () => {
  // Both cards cover the viewport centre (world 0,0).
  const cards = [card('a', -50, -25), card('b', -50, -25)];

  it('returns the topmost card under a point', () => {
    // Both cards cover the centre; the later one is painted on top.
    expect(hitTest(cards, { x: 400, y: 300 }, viewport, size)?.uid).toBe('b');
  });

  it('returns null outside every card', () => {
    expect(hitTest(cards, { x: 10, y: 10 }, viewport, size)).toBeNull();
  });

  it('accounts for zoom when converting the pointer', () => {
    const single = [card('a', 0, 0, 100, 100)];
    // At zoom 2 the centre maps to world (0, 0) — the card's top-left corner.
    const atTwo = hitTest(single, { x: 400, y: 300 }, { zoom: 2, panX: 0, panY: 0 }, size);
    expect(atTwo?.uid).toBe('a');
    // At zoom 0.5 the centre maps to world (0, 0) as well; the card still hits.
    expect(hitTest(single, { x: 400, y: 300 }, { zoom: 0.5, panX: 0, panY: 0 }, size)?.uid).toBe('a');
    // One pixel outside the card at zoom 2 (world x = 0.5 > 0 but the card spans 100).
    expect(hitTest(single, { x: 610, y: 300 }, { zoom: 2, panX: 0, panY: 0 }, size)).toBeNull();
  });
});

describe('marqueeSelection', () => {
  const cards = [card('a', -110, -60), card('b', 10, -60), card('c', 130, -60)];

  it('selects every card the marquee touches, in any drag direction', () => {
    // A marquee over world x -30..-5 / y -60..40 touches only the first card.
    const selected = marqueeSelection(
      cards,
      { x: 370, y: 240 },
      { x: 395, y: 340 },
      viewport,
      size,
    );
    expect(selected).toEqual(['a']);
    // Same area, dragged the other way, gives the same answer.
    expect(
      marqueeSelection(cards, { x: 395, y: 340 }, { x: 370, y: 240 }, viewport, size),
    ).toEqual(['a']);
  });

  it('selects nothing for a zero-area marquee', () => {
    expect(marqueeSelection(cards, { x: 400, y: 300 }, { x: 400, y: 300 }, viewport, size)).toEqual([]);
  });

  it('selects every card when the marquee covers them all', () => {
    const selected = marqueeSelection(cards, { x: 100, y: 100 }, { x: 700, y: 500 }, viewport, size);
    expect(selected).toEqual(['a', 'b', 'c']);
  });
});

describe('visibleCards', () => {
  it('culls cards outside the viewport', () => {
    const cards = [card('near', 0, 0), card('far', 10_000, 10_000)];
    expect(visibleCards(cards, viewport, size).map((c) => c.uid)).toEqual(['near']);
  });

  it('keeps a card just outside the edge because of the margin', () => {
    const cards = [card('edge', 420, 0)];
    expect(visibleCards(cards, viewport, size, 64).map((c) => c.uid)).toEqual(['edge']);
    expect(visibleCards(cards, viewport, size, 0).map((c) => c.uid)).toEqual([]);
  });
});

describe('edgeGeometry', () => {
  it('clips the line to both card borders', () => {
    const geometry = edgeGeometry(
      { x: 0, y: 0, width: 100, height: 100 },
      { x: 300, y: 0, width: 100, height: 100 },
    );
    expect(geometry).not.toBeNull();
    expect(geometry!.from.x).toBeCloseTo(100, 5);
    expect(geometry!.from.y).toBeCloseTo(50, 5);
    expect(geometry!.to.x).toBeCloseTo(300, 5);
    expect(geometry!.to.y).toBeCloseTo(50, 5);
    expect(geometry!.d.startsWith('M ')).toBe(true);
  });

  it('draws upward and downward edges symmetrically', () => {
    const down = edgeGeometry(
      { x: 0, y: 0, width: 100, height: 100 },
      { x: 0, y: 300, width: 100, height: 100 },
    )!;
    expect(down.from.y).toBeCloseTo(100, 5);
    expect(down.to.y).toBeCloseTo(300, 5);
  });

  it('returns null when the two cards overlap exactly', () => {
    const same = { x: 0, y: 0, width: 100, height: 100 };
    expect(edgeGeometry(same, same)).toBeNull();
  });
});

describe('cardsBounds / worldTransform', () => {
  it('spans every card', () => {
    expect(cardsBounds([card('a', -10, -20), card('b', 90, 40)])).toEqual({
      x: -10,
      y: -20,
      width: 200,
      height: 110,
    });
    expect(cardsBounds([])).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });

  it('produces the CSS transform that maps world onto screen', () => {
    expect(worldTransform({ zoom: 1, panX: 0, panY: 0 }, size)).toBe('translate(400px, 300px) scale(1)');
    expect(worldTransform({ zoom: 2, panX: 100, panY: 50 }, size)).toBe(
      'translate(200px, 200px) scale(2)',
    );
  });
});
