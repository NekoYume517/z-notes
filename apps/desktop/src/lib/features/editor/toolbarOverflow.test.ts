import { describe, expect, it } from 'vitest';
import {
  TOOLBAR_H_SEPARATOR,
  TOOLBAR_TOOL_SIZE,
  TOOLBAR_V_SEPARATOR,
  planToolbarOverflow,
} from './toolbarOverflow';
import {
  TOOLBAR_ORIENTATION_STORAGE_KEY,
  parseToolbarOrientation,
  readToolbarOrientation,
  writeToolbarOrientation,
} from './toolbarPosition';

type Item = { key: string };
type Group = { label: string; items: Item[] };

function groups(): Group[] {
  return [
    { label: '文本样式', items: Array.from({ length: 11 }, (_, i) => ({ key: `t${i}` })) },
    { label: '列表', items: Array.from({ length: 3 }, (_, i) => ({ key: `l${i}` })) },
    { label: '插入', items: Array.from({ length: 4 }, (_, i) => ({ key: `i${i}` })) },
  ];
}

const FULL_WIDTH = 18 * TOOLBAR_TOOL_SIZE + 2 * TOOLBAR_H_SEPARATOR; // 522

describe('planToolbarOverflow', () => {
  it('keeps every tool visible when they all fit or the width is unmeasured', () => {
    for (const available of [0, -1, FULL_WIDTH, FULL_WIDTH + 40]) {
      const plan = planToolbarOverflow(groups(), 'horizontal', available);
      expect(plan.hiddenCount).toBe(0);
      expect(plan.hiddenGroups).toEqual([]);
      expect(plan.visibleGroups.flatMap((g) => g.items)).toHaveLength(18);
    }
  });

  it('hides the trailing tools when the bar is one pixel too narrow and reserves the More trigger', () => {
    const plan = planToolbarOverflow(groups(), 'horizontal', FULL_WIDTH - 1);
    expect(plan.hiddenCount).toBeGreaterThan(0);
    const visible = plan.visibleGroups.flatMap((g) => g.items);
    const hidden = plan.hiddenGroups.flatMap((g) => g.items);
    expect(visible.length + hidden.length).toBe(18);
    // Leading tools stay visible, trailing tools are hidden.
    expect(visible[0].key).toBe('t0');
    expect(hidden[hidden.length - 1].key).toBe('i3');
    // Visible prefix + separators + More (28 + separator) fits the budget.
    const visibleGroups = plan.visibleGroups.length;
    const needed = visible.length * TOOLBAR_TOOL_SIZE + Math.max(0, visibleGroups) * TOOLBAR_H_SEPARATOR + TOOLBAR_TOOL_SIZE;
    expect(needed).toBeLessThanOrEqual(FULL_WIDTH - 1);
  });

  it('collapses to only the More trigger when there is no room for any tool', () => {
    const plan = planToolbarOverflow(groups(), 'horizontal', 20);
    expect(plan.visibleGroups).toEqual([]);
    expect(plan.hiddenCount).toBe(18);
    expect(plan.hiddenGroups.flatMap((g) => g.items)).toHaveLength(18);
  });

  it('uses vertical sizes and separators for the vertical icon bar', () => {
    const fullVertical = 18 * TOOLBAR_TOOL_SIZE + 2 * TOOLBAR_V_SEPARATOR;
    expect(planToolbarOverflow(groups(), 'vertical', fullVertical).hiddenCount).toBe(0);
    const plan = planToolbarOverflow(groups(), 'vertical', 200);
    expect(plan.hiddenCount).toBeGreaterThan(0);
    expect(plan.visibleGroups[0].items[0].key).toBe('t0');
  });

  it('omits empty groups without breaking the order', () => {
    const plan = planToolbarOverflow(
      [{ label: '空', items: [] }, { label: '一', items: [{ key: 'a' }, { key: 'b' }] }],
      'horizontal',
      0,
    );
    expect(plan.visibleGroups).toEqual([{ label: '一', items: [{ key: 'a' }, { key: 'b' }] }]);
    expect(plan.hiddenCount).toBe(0);
  });
});

describe('toolbar orientation persistence', () => {
  it('defaults to horizontal and accepts vertical', () => {
    expect(parseToolbarOrientation(null)).toBe('horizontal');
    expect(parseToolbarOrientation('horizontal')).toBe('horizontal');
    expect(parseToolbarOrientation('vertical')).toBe('vertical');
    expect(parseToolbarOrientation('diagonal')).toBe('horizontal');
  });

  it('reads/writes orientation and degrades safely on storage errors', () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
      removeItem: (key: string) => {
        data.delete(key);
      },
    };
    expect(readToolbarOrientation(storage)).toBe('horizontal');
    writeToolbarOrientation(storage, 'vertical');
    expect(data.get(TOOLBAR_ORIENTATION_STORAGE_KEY)).toBe('vertical');
    expect(readToolbarOrientation(storage)).toBe('vertical');

    const throwing = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readToolbarOrientation(throwing)).toBe('horizontal');
    expect(() => writeToolbarOrientation(throwing, 'vertical')).not.toThrow();
    expect(readToolbarOrientation(null)).toBe('horizontal');
  });
});


describe('weighted overflow selection', () => {
  const weighted = [
    {
      label: 'A',
      items: [
        { key: 'high', weight: 100 },
        { key: 'low', weight: 10 },
        { key: 'mid', weight: 50 },
      ],
    },
    {
      label: 'B',
      items: [
        { key: 'lowest', weight: 1 },
        { key: 'high2', weight: 90 },
      ],
    },
  ];

  it('hides the lowest-weight tools first while keeping the original order of the rest', () => {
    const plan = planToolbarOverflow(weighted, 'horizontal', 114, (item: { weight: number }) => item.weight);
    const visibleKeys = plan.visibleGroups.flatMap((group) =>
      group.items.map((item) => item.key),
    );
    const hiddenKeys = plan.hiddenGroups.flatMap((group) => group.items.map((item) => item.key));
    expect(visibleKeys).toEqual(['high', 'high2']);
    expect(hiddenKeys).toEqual(['low', 'mid', 'lowest']);
  });

  it('stops hiding as soon as the remaining set plus More fits', () => {
    const plan = planToolbarOverflow(weighted, 'horizontal', 146, (item: { weight: number }) => item.weight);
    const visibleKeys = plan.visibleGroups.flatMap((group) =>
      group.items.map((item) => item.key),
    );
    expect(visibleKeys).toEqual(['high', 'mid', 'high2']);
    expect(plan.hiddenCount).toBe(2);
  });

  it('removes whole-group separators smoothly when a group becomes empty', () => {
    const groups = [
      { label: 'A', items: [{ key: 'a', weight: 90 }] },
      { label: 'B', items: [{ key: 'b', weight: 1 }, { key: 'c', weight: 2 }] },
    ];
    const plan = planToolbarOverflow(groups, 'horizontal', 100, (item: { weight: number }) => item.weight);
    expect(plan.visibleGroups.map((group) => group.label)).toEqual(['A']);
    expect(plan.visibleGroups[0].items.map((item) => item.key)).toEqual(['a']);
    expect(plan.hiddenGroups.map((group) => group.label)).toEqual(['B']);
  });
});
