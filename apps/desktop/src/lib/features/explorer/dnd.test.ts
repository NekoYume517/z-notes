import { describe, expect, it } from 'vitest';

import type { TreeEntryDto } from '../../ipc/bindings';
import {
  canReorderNotes,
  computeDropTarget,
  planDrop,
  planReorder,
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
  entry(1, null, 0, 'folder', 'A'),
  entry(2, 1, 0, 'folder', 'B'),
  entry(4, 2, 0, 'note', 'D'),
  entry(3, 1, 1, 'note', 'C'),
  entry(5, 1, 2, 'folder', 'E'),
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
