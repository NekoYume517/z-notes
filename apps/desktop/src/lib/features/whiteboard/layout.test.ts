// Unit tests for the layout projection (N35): block -> card, auto placement,
// explicit placements, and the card text split.

import { describe, expect, it } from 'vitest';
import {
  GRID_COLUMNS,
  GRID_GAP_X,
  GRID_GAP_Y,
  autoPlace,
  bottomOf,
  buildCards,
  canConnect,
  cardText,
  hasEdge,
  hasReverseEdge,
  isHeading,
  moveCard,
  moveCards,
} from './layout';
import { DEFAULT_CARD_HEIGHT, DEFAULT_CARD_WIDTH, type WhiteboardBlock } from './types';

function block(overrides: Partial<WhiteboardBlock> & { uid: string }): WhiteboardBlock {
  return {
    id: overrides.id ?? Number(overrides.uid.replace(/\D/g, '') || 1),
    uid: overrides.uid,
    block_type: overrides.block_type ?? 'paragraph',
    content: overrides.content ?? '',
    props: overrides.props ?? '{}',
    parent_block_id: overrides.parent_block_id ?? null,
    sort: overrides.sort ?? 0,
  };
}

describe('cardText', () => {
  it('splits the first non-empty line into the title', () => {
    expect(cardText(block({ uid: 'a', content: '\n\n第一行\n第二行\n第三行' }))).toEqual({
      title: '第一行',
      body: '第二行\n第三行',
    });
  });

  it('keeps an empty paragraph labelled', () => {
    expect(cardText(block({ uid: 'a', content: '   ' }))).toEqual({
      title: '空段落',
      body: '',
    });
  });

  it('labels a non-paragraph block without content by its kind', () => {
    expect(cardText(block({ uid: 'a', block_type: 'code', content: '' })).title).toBe('code');
  });

  it('normalises CRLF so card text matches the editor', () => {
    expect(cardText(block({ uid: 'a', content: '# 标题\r\n正文' }))).toEqual({
      title: '# 标题',
      body: '正文',
    });
  });
});

describe('isHeading', () => {
  it('recognises the heading kind', () => {
    expect(isHeading(block({ uid: 'a', block_type: 'heading' }))).toBe(true);
    expect(isHeading(block({ uid: 'a', props: '{"level":2}' }))).toBe(true);
    expect(isHeading(block({ uid: 'a', block_type: 'paragraph' }))).toBe(false);
    expect(isHeading(block({ uid: 'a', props: 'not json' }))).toBe(false);
  });
});

describe('autoPlace', () => {
  it('lays blocks out in a deterministic grid', () => {
    const blocks = Array.from({ length: 6 }, (_, index) => block({ uid: `b${index}` }));
    const placed = autoPlace(blocks);
    expect(placed).toHaveLength(6);
    expect(placed[0]).toMatchObject({ x: 0, y: 0, width: DEFAULT_CARD_WIDTH });
    expect(placed[1]).toMatchObject({ x: DEFAULT_CARD_WIDTH + GRID_GAP_X, y: 0 });
    expect(placed[GRID_COLUMNS]).toMatchObject({
      x: 0,
      y: DEFAULT_CARD_HEIGHT + GRID_GAP_Y,
    });
    // Deterministic: the same input yields the same output.
    expect(autoPlace(blocks)).toEqual(placed);
  });
});

describe('buildCards', () => {
  const blocks = [
    block({ uid: 'a', id: 1, content: '# 一' }),
    block({ uid: 'b', id: 2, content: '二' }),
    block({ uid: 'c', id: 3, content: '三' }),
  ];

  it('uses a stored placement verbatim', () => {
    const cards = buildCards(blocks, [
      { uid: 'a', x: -10, y: 20, width: 400, height: 200 },
    ]);
    const a = cards.find((card) => card.uid === 'a')!;
    expect(a).toMatchObject({ x: -10, y: 20, width: 400, height: 200, placed: true });
    expect(a.title).toBe('# 一');
    expect(a.blockId).toBe(1);
  });

  it('auto-places blocks without a stored placement below the placed ones', () => {
    const cards = buildCards(blocks, [
      { uid: 'a', x: 0, y: 0, width: 260, height: 120 },
    ]);
    const placedCards = cards.filter((card) => card.placed);
    const unplaced = cards.filter((card) => !card.placed);
    expect(placedCards).toHaveLength(1);
    expect(unplaced).toHaveLength(2);
    // Auto cards start below the lowest placed card.
    for (const card of unplaced) {
      expect(card.y).toBeGreaterThan(bottomOf(placedCards));
    }
  });

  it('omits unplaced blocks when auto placement is off', () => {
    const cards = buildCards(blocks, [{ uid: 'b', x: 0, y: 0, width: 10, height: 10 }], {
      autoPlaceMissing: false,
    });
    expect(cards.map((card) => card.uid)).toEqual(['b']);
  });

  it('never renders a placement whose block is gone', () => {
    const cards = buildCards(blocks, [
      { uid: 'ghost', x: 0, y: 0, width: 10, height: 10 },
    ]);
    expect(cards.map((card) => card.uid)).toEqual(['a', 'b', 'c']);
  });
});

describe('edge legality', () => {
  it('never allows a card to link to itself', () => {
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
  function cardOf(uid: string, x: number, y: number) {
    return {
      uid,
      blockId: 1,
      type: 'paragraph',
      title: uid,
      body: '',
      heading: false,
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
    expect(moved[1]).toBe(cards[1]); // untouched, same reference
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
