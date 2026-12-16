import { describe, expect, it } from 'vitest';

import type { TreeEntryDto } from '../../ipc/bindings';
import {
  buildBatchMoveOptions,
  dropNestedIds,
  noteIdsFrom,
  selectedEntries,
} from './batch';

function entry(
  id: number,
  parentId: number | null,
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
      sort: 0,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
      deleted: false,
    },
  };
}

// A (folder)
// ├── B (folder)
// │   └── D (note)
// └── C (note)
// E (folder, root)
const entries: TreeEntryDto[] = [
  entry(1, null, 'folder', 'A'),
  entry(2, 1, 'folder', 'B'),
  entry(4, 2, 'note', 'D'),
  entry(3, 1, 'note', 'C'),
  entry(5, null, 'folder', 'E'),
];

describe('selectedEntries / noteIdsFrom', () => {
  it('keeps selected rows in tree order', () => {
    const rows = selectedEntries(entries, new Set([4, 1]));
    expect(rows.map((r) => r.node.id)).toEqual([1, 4]);
  });

  it('returns only note ids', () => {
    expect(noteIdsFrom(entries)).toEqual([4, 3]);
  });
});

describe('dropNestedIds', () => {
  it('drops children whose ancestor is also selected', () => {
    expect(dropNestedIds(entries, [1, 2, 4])).toEqual([1]);
  });

  it('keeps unrelated rows', () => {
    expect(dropNestedIds(entries, [3, 5])).toEqual([3, 5]);
  });
});

describe('buildBatchMoveOptions', () => {
  it('includes the root and excludes the moving subtree', () => {
    const options = buildBatchMoveOptions(entries, [1]);
    // Root plus E; A and its child B are excluded.
    expect(options.map((o) => o.value)).toEqual(['', '5']);
  });

  it('labels folders with their path', () => {
    const options = buildBatchMoveOptions(entries, [4]);
    const b = options.find((o) => o.value === '2');
    expect(b?.label).toBe('A / B');
  });

  it('omits the root option when moving a note', () => {
    const options = buildBatchMoveOptions(entries, [4]);
    expect(options.some((o) => o.value === '')).toBe(false);
    expect(options.map((o) => o.value)).toEqual(['1', '2', '5']);
  });
});
