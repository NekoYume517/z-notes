// Unit tests for the layout projection (N35 rework): section -> card, auto
// placement, stored placements, and one-complete-placement seeding.

import { describe, expect, it } from 'vitest';
import {
  GRID_COLUMNS,
  GRID_GAP_X,
  GRID_GAP_Y,
  autoPlace,
  bottomOf,
  buildCards,
  canConnect,
  hasEdge,
  hasReverseEdge,
  moveCard,
  moveCards,
  seedPlacements,
} from './layout';
import { DEFAULT_CARD_HEIGHT, DEFAULT_CARD_WIDTH, type Section } from './types';

function section(anchor: string, overrides: Partial<Section> = {}): Section {
  return {
    anchor,
    level: overrides.level ?? 1,
    title: overrides.title ?? anchor,
    text: overrides.text ?? '',
  };
}

describe('autoPlace', () => {
  it('lays sections out in a deterministic grid', () => {
    const sections = Array.from({ length: 6 }, (_, index) => section(`s${index}`));
    const placed = autoPlace(sections);
    expect(placed).toHaveLength(6);
    expect(placed[0]).toMatchObject({ x: 0, y: 0, width: DEFAULT_CARD_WIDTH });
    expect(placed[1]).toMatchObject({ x: DEFAULT_CARD_WIDTH + GRID_GAP_X, y: 0 });
    expect(placed[GRID_COLUMNS]).toMatchObject({
      x: 0,
      y: DEFAULT_CARD_HEIGHT + GRID_GAP_Y,
    });
    expect(autoPlace(sections)).toEqual(placed);
  });
});

describe('buildCards', () => {
  const sections = [
    section('section:1:一#0', { title: '一' }),
    section('section:1:二#0', { title: '二' }),
    section('section:1:三#0', { title: '三' }),
  ];

  it('uses a stored placement verbatim', () => {
    const cards = buildCards(sections, [
      { anchor: 'section:1:一#0', x: -10, y: 20, width: 400, height: 200 },
    ]);
    const first = cards.find((card) => card.anchor === 'section:1:一#0')!;
    expect(first).toMatchObject({ x: -10, y: 20, width: 400, height: 200, placed: true });
    expect(first.title).toBe('一');
  });

  it('auto-places sections without a stored placement below the placed ones', () => {
    const cards = buildCards(sections, [
      { anchor: 'section:1:一#0', x: 0, y: 0, width: 260, height: 120 },
    ]);
    const placedCards = cards.filter((card) => card.placed);
    const unplaced = cards.filter((card) => !card.placed);
    expect(placedCards).toHaveLength(1);
    expect(unplaced).toHaveLength(2);
    for (const card of unplaced) {
      expect(card.y).toBeGreaterThan(bottomOf(placedCards));
    }
  });

  it('omits unplaced sections when auto placement is off', () => {
    const cards = buildCards(
      sections,
      [{ anchor: 'section:1:二#0', x: 0, y: 0, width: 10, height: 10 }],
      { autoPlaceMissing: false },
    );
    expect(cards.map((card) => card.anchor)).toEqual(['section:1:二#0']);
  });

  it('derives `placed` from the persisted set when supplied', () => {
    const placements = autoPlace(sections);
    const cards = buildCards(sections, placements, {
      persisted: new Set(['section:1:二#0']),
    });
    expect(cards.map((card) => [card.anchor, card.placed])).toEqual([
      ['section:1:一#0', false],
      ['section:1:二#0', true],
      ['section:1:三#0', false],
    ]);
  });

  it('never renders a placement whose section is gone', () => {
    const cards = buildCards(sections, [
      { anchor: 'ghost', x: 0, y: 0, width: 10, height: 10 },
    ]);
    expect(cards.map((card) => card.anchor)).toEqual([
      'section:1:一#0',
      'section:1:二#0',
      'section:1:三#0',
    ]);
  });
});

describe('seedPlacements', () => {
  it('covers every section, keeping stored coordinates', () => {
    const sections = [
      section('a'),
      section('b'),
      section('c'),
    ];
    const seeded = seedPlacements(sections, [{ anchor: 'b', x: 500, y: 40, width: 260, height: 120 }]);
    expect(seeded.map((placement) => placement.anchor)).toEqual(['a', 'b', 'c']);
    expect(seeded.find((placement) => placement.anchor === 'b')).toMatchObject({ x: 500, y: 40 });
    // Auto ones are present with a real box, so a later drag has a row to move.
    for (const placement of seeded) {
      expect(placement.width).toBeGreaterThan(0);
      expect(placement.height).toBeGreaterThan(0);
    }
  });
});

describe('edge legality', () => {
  it('never allows a section to link to itself', () => {
    expect(canConnect('a', 'b')).toBe(true);
    expect(canConnect('a', 'a')).toBe(false);
    expect(canConnect('', 'b')).toBe(false);
    expect(canConnect('a', '  ')).toBe(false);
  });

  it('detects an existing edge in either direction', () => {
    const edges = [{ from: 'a', to: 'b', label: null }];
    expect(hasEdge(edges, 'a', 'b')).toBe(true);
    expect(hasEdge(edges, 'b', 'a')).toBe(false);
    expect(hasReverseEdge(edges, 'b', 'a')).toBe(true);
    expect(hasReverseEdge(edges, 'a', 'b')).toBe(false);
  });
});

describe('moveCards', () => {
  function cardOf(anchor: string, x: number, y: number) {
    return {
      anchor,
      title: anchor,
      text: '',
      level: 1,
      heading: true,
      x,
      y,
      width: 100,
      height: 50,
      placed: true,
    };
  }

  it('moves only the selected cards and preserves the others', () => {
    const cards = [cardOf('a', 0, 0), cardOf('b', 100, 0), cardOf('c', 200, 0)];
    const moved = moveCards(cards, new Set(['a', 'c']), 10, 20);
    expect(moved[0]).toMatchObject({ x: 10, y: 20 });
    expect(moved[1]).toBe(cards[1]);
    expect(moved[2]).toMatchObject({ x: 210, y: 20 });
  });

  it('moves every card when the selection is empty', () => {
    const cards = [cardOf('a', 0, 0), cardOf('b', 100, 0)];
    const moved = moveCards(cards, new Set(), 5, 5);
    expect(moved.map((card) => [card.x, card.y])).toEqual([
      [5, 5],
      [105, 5],
    ]);
  });

  it('moveCard returns a new object without mutating the input', () => {
    const card = cardOf('a', 1, 2);
    const moved = moveCard(card, 3, 4);
    expect(moved).toMatchObject({ x: 4, y: 6 });
    expect(card).toMatchObject({ x: 1, y: 2 });
  });
});
