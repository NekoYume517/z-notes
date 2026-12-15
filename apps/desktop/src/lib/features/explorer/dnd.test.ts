import { describe, expect, it } from 'vitest';

import type { TreeEntryDto } from '../../ipc/bindings';
import {
  canReorderNotes,
  computeDropTarget,
  planBatchDrop,
  planDrop,
  planPreviewShifts,
  planReorder,
  planRootDrop,
  renumber,
} from './dnd';

function entry(
  id: number,
  parentId: number | null,
  sort: number,
  nodeType = 'folder',
  title = `n${id}`,
): TreeEntryDto {
  return {
    depth: 0,
    node: {
      id,
      uid: `uid-${id}`,
      parent_id: parentId,
      node_type: nodeType,
      title,
      icon: null,
      sort,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
      deleted: false,
    },
  };
}

// A
// ├── B (folder)
// │   └── D
// ├── C (note)
// └── E (folder)
const entries: TreeEntryDto[] = [
  { ...entry(1, null, 0, 'folder', 'A'), depth: 0 },
  { ...entry(2, 1, 0, 'folder', 'B'), depth: 1 },
  { ...entry(4, 2, 0, 'note', 'D'), depth: 2 },
  { ...entry(3, 1, 1, 'note', 'C'), depth: 1 },
  { ...entry(5, 1, 2, 'folder', 'E'), depth: 1 },
];

describe('computeDropTarget', () => {
  it('carries the row id and zone', () => {
    expect(computeDropTarget(7, 'into')).toEqual({ targetId: 7, zone: 'into' });
  });
});

describe('renumber', () => {
  it('returns only the sorts that change', () => {
    const current = new Map([
      [1, 0],
      [2, 1],
      [3, 1],
    ]);
    expect(renumber([1, 2, 3], (id) => current.get(id))).toEqual([{ id: 3, sort: 2 }]);
  });
});

describe('planDrop — into a folder', () => {
  it('appends the node as the last child', () => {
    const plan = planDrop(entries, 3, { targetId: 2, zone: 'into' });
    expect(plan).toMatchObject({ ok: true, parentId: 2, movesParent: true });
    if (plan.ok) {
      expect(plan.order).toEqual([4, 3]);
      // The dragged note moves under B after D.
      expect(plan.sorts).toContainEqual({ id: 3, sort: 1 });
    }
  });

  it('refuses to drop into a note', () => {
    expect(planDrop(entries, 1, { targetId: 3, zone: 'into' })).toEqual({
      ok: false,
      reason: 'not-folder',
    });
  });

  it('rejects dropping a node into itself', () => {
    expect(planDrop(entries, 2, { targetId: 2, zone: 'into' })).toEqual({
      ok: false,
      reason: 'self',
    });
  });

  it('rejects dropping a node into its own descendant', () => {
    expect(planDrop(entries, 1, { targetId: 2, zone: 'into' })).toEqual({
      ok: false,
      reason: 'descendant',
    });
  });
});

describe('planDrop — sibling gaps', () => {
  it('reorders before a sibling in the same parent', () => {
    // Move E (sort 2) before B (sort 0) among A's children [B, C, E].
    const plan = planDrop(entries, 5, { targetId: 2, zone: 'before' });
    expect(plan).toMatchObject({ ok: true, parentId: 1, movesParent: false });
    if (plan.ok) {
      expect(plan.order).toEqual([5, 2, 3]);
      expect(plan.sorts).toEqual([
        { id: 5, sort: 0 },
        { id: 2, sort: 1 },
        { id: 3, sort: 2 },
      ]);
    }
  });

  it('reorders after a sibling across parents moves first', () => {
    // Move D (under B) after C (under A): parent becomes A.
    const plan = planDrop(entries, 4, { targetId: 3, zone: 'after' });
    expect(plan).toMatchObject({ ok: true, parentId: 1, movesParent: true });
    if (plan.ok) {
      expect(plan.order).toEqual([2, 3, 4, 5]);
    }
  });

  it('rejects a drop into a descendant parent', () => {
    // Moving A next to D would reparent A under D's parent B — a descendant.
    expect(planDrop(entries, 1, { targetId: 4, zone: 'after' })).toEqual({
      ok: false,
      reason: 'descendant',
    });
  });
});

describe('planBatchDrop', () => {
  it('keeps a multi-row block together at the gap', () => {
    const plan = planBatchDrop(entries, [5, 3], { targetId: 2, zone: 'before' });
    expect(plan).toMatchObject({ ok: true, parentId: 1, movesParent: false });
    if (plan.ok) {
      expect(plan.order).toEqual([5, 3, 2]);
    }
  });

  it('forces a sort write for a row that changed parent', () => {
    // D already has sort 0, the same slot it lands in under A; without the
    // forced update it would stay appended at the end after move_node.
    const plan = planBatchDrop(entries, [4], { targetId: 2, zone: 'before' });
    expect(plan.ok && plan.movesParent).toBe(true);
    if (plan.ok) {
      expect(plan.order).toEqual([4, 2, 3, 5]);
      expect(plan.sorts).toContainEqual({ id: 4, sort: 0 });
    }
  });

  it('forces a sort write when moving into a folder', () => {
    const plan = planBatchDrop(entries, [3], { targetId: 2, zone: 'into' });
    expect(plan.ok && plan.movesParent).toBe(true);
    if (plan.ok) {
      expect(plan.order).toEqual([4, 3]);
      expect(plan.sorts).toContainEqual({ id: 3, sort: 1 });
    }
  });

  it('rejects a block that contains the target', () => {
    expect(planBatchDrop(entries, [5, 3], { targetId: 3, zone: 'after' })).toEqual({
      ok: false,
      reason: 'self',
    });
  });
});

describe('planRootDrop — trailing root zone', () => {
  const roots: TreeEntryDto[] = [
    entry(1, null, 0, 'folder', 'A'),
    entry(2, null, 1, 'folder', 'B'),
    entry(3, null, 2, 'note', 'C'),
    entry(4, 2, 0, 'note', 'D'),
  ];

  it('sorts a root-level item to the end of the root siblings', () => {
    const plan = planRootDrop(roots, [1]);
    expect(plan).toMatchObject({ ok: true, parentId: null, movesParent: false });
    if (plan.ok) {
      expect(plan.order).toEqual([2, 3, 1]);
      expect(plan.sorts).toEqual([
        { id: 2, sort: 0 },
        { id: 3, sort: 1 },
        { id: 1, sort: 2 },
      ]);
    }
  });

  it('moves a nested item to the top level at the very end', () => {
    const plan = planRootDrop(roots, [4]);
    expect(plan).toMatchObject({ ok: true, parentId: null, movesParent: true });
    if (plan.ok) {
      expect(plan.order).toEqual([1, 2, 3, 4]);
      expect(plan.sorts).toContainEqual({ id: 4, sort: 3 });
    }
  });

  it('keeps the relative order of a multi-row block and rejects unknown ids', () => {
    const plan = planRootDrop(roots, [2, 1]);
    expect(plan).toMatchObject({ ok: true });
    if (plan.ok) expect(plan.order).toEqual([3, 2, 1]);
    expect(planRootDrop(roots, [999])).toEqual({ ok: false, reason: 'invalid' });
    expect(planRootDrop(roots, [])).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('planPreviewShifts', () => {
  const geometry = new Map([
    [1, { top: 0, height: 36 }],
    [2, { top: 36, height: 36 }],
    [4, { top: 72, height: 36 }],
    [3, { top: 108, height: 36 }],
    [5, { top: 144, height: 36 }],
  ]);

  it('translates the moved subtree and following rows without reordering the DOM', () => {
    const shifts = planPreviewShifts(entries, [2], { targetId: 3, zone: 'after' }, geometry);
    expect(shifts.get(1)).toBe(0);
    expect(shifts.get(2)).toBe(36);
    expect(shifts.get(4)).toBe(36);
    expect(shifts.get(5)).toBe(0);
    expect(shifts.get(3)).toBe(-72);
  });

  it('moves a whole subtree as one block', () => {
    const shifts = planPreviewShifts(entries, [5], { targetId: 3, zone: 'before' }, geometry);
    expect(shifts.get(1)).toBe(0);
    expect(shifts.get(2)).toBe(0);
    expect(shifts.get(4)).toBe(0);
    expect(shifts.get(5)).toBe(-36);
    expect(shifts.get(3)).toBe(36);
  });

  it('merges non-contiguous selections into one live placeholder', () => {
    const shifts = planPreviewShifts(entries, [2, 5], { targetId: 3, zone: 'after' }, geometry);
    expect(shifts.get(2)).toBe(36);
    expect(shifts.get(4)).toBe(36);
    expect(shifts.get(5)).toBe(0);
    expect(shifts.get(3)).toBe(-72);
  });

  it('keeps the preview still when dropping into a collapsed folder', () => {
    const shifts = planPreviewShifts(
      entries,
      [1],
      { targetId: 2, zone: 'into' },
      geometry,
      { expanded: (id) => id !== 2 },
    );
    expect(shifts.size).toBe(0);
  });
});

describe('planReorder', () => {
  const siblings = [
    { id: 1, sort: 0 },
    { id: 2, sort: 1 },
    { id: 3, sort: 2 },
    { id: 4, sort: 3 },
  ];

  it('inserts before the target', () => {
    const plan = planReorder(siblings, 4, 2, 'before');
    expect(plan.ok && plan.order).toEqual([1, 4, 2, 3]);
    expect(plan.ok && plan.sorts).toEqual([
      { id: 4, sort: 1 },
      { id: 2, sort: 2 },
      { id: 3, sort: 3 },
    ]);
  });

  it('inserts after the target', () => {
    const plan = planReorder(siblings, 1, 3, 'after');
    expect(plan.ok && plan.order).toEqual([2, 3, 1, 4]);
  });

  it('rejects targeting itself or an unknown row', () => {
    expect(planReorder(siblings, 2, 2, 'before')).toEqual({ ok: false, reason: 'invalid' });
    expect(planReorder(siblings, 2, 99, 'before')).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('canReorderNotes', () => {
  const notes = [
    { id: 1, parent_id: null },
    { id: 2, parent_id: null },
    { id: 3, parent_id: 5 },
  ];

  it('accepts same-parent distinct notes', () => {
    expect(canReorderNotes(notes, 1, 2)).toBe(true);
  });

  it('rejects cross-parent, self and unknown notes', () => {
    expect(canReorderNotes(notes, 1, 3)).toBe(false);
    expect(canReorderNotes(notes, 1, 1)).toBe(false);
    expect(canReorderNotes(notes, 1, 99)).toBe(false);
  });
});
