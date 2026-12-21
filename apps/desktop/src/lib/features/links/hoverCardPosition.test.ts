import { describe, expect, it } from 'vitest';
import {
  clampHoverCardPosition,
  HOVER_CARD_GAP,
  HOVER_CARD_MARGIN,
  HOVER_CARD_MAX_HEIGHT,
  HOVER_CARD_MAX_WIDTH,
} from './hoverCardPosition';

const viewport = { width: 1200, height: 800 };

describe('clampHoverCardPosition', () => {
  it('keeps a card that already fits below the link untouched', () => {
    const placed = clampHoverCardPosition(
      { left: 200, top: 300, anchorTop: 280 },
      { width: 340, height: 150 },
      viewport,
    );
    expect(placed).toEqual({
      left: 200,
      top: 300,
      placement: 'below',
      maxWidth: HOVER_CARD_MAX_WIDTH,
      maxHeight: HOVER_CARD_MAX_HEIGHT,
    });
  });

  it('clamps the left edge when the card would run past the right edge', () => {
    const placed = clampHoverCardPosition(
      { left: 1100, top: 100, anchorTop: 80 },
      { width: 340, height: 120 },
      viewport,
    );
    expect(placed.left).toBe(1200 - 340 - HOVER_CARD_MARGIN);
    expect(placed.left + 340).toBeLessThanOrEqual(1200 - HOVER_CARD_MARGIN);
    expect(placed.placement).toBe('below');
  });

  it('clamps the left edge to the margin when the anchor is negative', () => {
    const placed = clampHoverCardPosition(
      { left: -40, top: 20, anchorTop: 0 },
      { width: 300, height: 100 },
      viewport,
    );
    expect(placed.left).toBe(HOVER_CARD_MARGIN);
  });

  it('flips above the link when there is not enough room below', () => {
    const placed = clampHoverCardPosition(
      { left: 100, top: 700, anchorTop: 680 },
      { width: 340, height: 200 },
      viewport,
    );
    expect(placed.placement).toBe('above');
    expect(placed.top).toBe(680 - HOVER_CARD_GAP - 200);
    expect(placed.top + 200).toBeLessThanOrEqual(800 - HOVER_CARD_MARGIN);
  });

  it('slides up inside the viewport when neither below nor above fits', () => {
    const placed = clampHoverCardPosition(
      { left: 100, top: 700, anchorTop: 120 },
      { width: 340, height: 300 },
      viewport,
    );
    expect(placed.placement).toBe('below');
    expect(placed.top).toBe(800 - HOVER_CARD_MARGIN - 300);
    expect(placed.top).toBeGreaterThanOrEqual(HOVER_CARD_MARGIN);
  });

  it('slides up when the anchor top is unknown', () => {
    const placed = clampHoverCardPosition(
      { left: 100, top: 780 },
      { width: 340, height: 200 },
      viewport,
    );
    expect(placed.placement).toBe('below');
    expect(placed.top).toBe(800 - HOVER_CARD_MARGIN - 200);
  });

  it('clamps a top edge above the viewport to the margin', () => {
    const placed = clampHoverCardPosition(
      { left: 100, top: -50, anchorTop: -60 },
      { width: 340, height: 120 },
      viewport,
    );
    expect(placed.top).toBe(HOVER_CARD_MARGIN);
  });

  it('caps width and height to the viewport minus margins on small windows', () => {
    const placed = clampHoverCardPosition(
      { left: 40, top: 40, anchorTop: 20 },
      { width: 340, height: 360 },
      { width: 300, height: 280 },
    );
    expect(placed.maxWidth).toBe(300 - HOVER_CARD_MARGIN * 2);
    expect(placed.maxHeight).toBe(280 - HOVER_CARD_MARGIN * 2);
    expect(placed.left).toBe(HOVER_CARD_MARGIN);
    expect(placed.top).toBe(HOVER_CARD_MARGIN);
    expect(placed.left + placed.maxWidth).toBeLessThanOrEqual(300 - HOVER_CARD_MARGIN);
    expect(placed.top + placed.maxHeight).toBeLessThanOrEqual(280 - HOVER_CARD_MARGIN);
  });

  it('never lets a huge card exceed the viewport height or width', () => {
    const placed = clampHoverCardPosition(
      { left: 500, top: 400, anchorTop: 380 },
      { width: 900, height: 900 },
      viewport,
    );
    expect(placed.maxWidth).toBe(HOVER_CARD_MAX_WIDTH);
    expect(placed.maxHeight).toBe(HOVER_CARD_MAX_HEIGHT);
    expect(placed.left + placed.maxWidth).toBeLessThanOrEqual(1200 - HOVER_CARD_MARGIN);
    expect(placed.top + placed.maxHeight).toBeLessThanOrEqual(800 - HOVER_CARD_MARGIN);
  });
});
