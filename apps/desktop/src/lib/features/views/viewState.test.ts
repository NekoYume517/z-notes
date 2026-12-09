import { describe, expect, it } from 'vitest';

import type { AttributeDef, ViewRow } from './types';
import {
  applyFilter,
  applySort,
  cellValue,
  columnsFromAttributes,
  fieldValue,
  groupRows,
  matchesFilter,
  parseFilter,
  parseGroupBy,
  parseSort,
} from './viewLogic';

const priority: AttributeDef = {
  id: 1,
  uid: 'a-priority',
  name: 'priority',
  attr_type: 'number',
  options: '[]',
  created_at: '2024-01-01T00:00:00.000Z',
};
const status: AttributeDef = {
  id: 2,
  uid: 'a-status',
  name: 'status',
  attr_type: 'select',
  options: '["todo","done"]',
  created_at: '2024-01-01T00:00:00.000Z',
};

const columns: AttributeDef[] = [priority, status];

function makeRow(
  id: number,
  title: string,
  opts: { type?: string; priority?: string; status?: string; sort?: number } = {},
): ViewRow {
  const values = [];
  if (opts.priority !== undefined) {
    values.push({ attribute_id: priority.id, value: opts.priority });
  }
  if (opts.status !== undefined) {
    values.push({ attribute_id: status.id, value: opts.status });
  }
  return {
    node: {
      id,
      uid: `node-${id}`,
      parent_id: null,
      node_type: opts.type ?? 'task',
      title,
      icon: null,
      sort: opts.sort ?? id,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-02T00:00:00.000Z',
      deleted: false,
    },
    values,
    group: null,
  };
}

describe('columnsFromAttributes (table column mapping)', () => {
  it('maps each attribute to a stable column, preserving order', () => {
    expect(columnsFromAttributes(columns)).toEqual([
      { key: '1', attributeId: 1, label: 'priority', type: 'number' },
      { key: '2', attributeId: 2, label: 'status', type: 'select' },
    ]);
  });

  it('returns an empty list for no attributes', () => {
    expect(columnsFromAttributes([])).toEqual([]);
  });
});

describe('fieldValue / cellValue', () => {
  const row = makeRow(7, 'Alpha', { priority: '3', status: 'todo' });

  it('reads built-in node fields', () => {
    expect(fieldValue(row, 'id', columns)).toBe('7');
    expect(fieldValue(row, 'title', columns)).toBe('Alpha');
    expect(fieldValue(row, 'type', columns)).toBe('task');
    expect(fieldValue(row, 'deleted', columns)).toBe('0');
    expect(fieldValue(row, 'parent_id', columns)).toBeNull();
  });

  it('reads attribute values by name', () => {
    expect(fieldValue(row, 'priority', columns)).toBe('3');
    expect(fieldValue(row, 'status', columns)).toBe('todo');
    expect(fieldValue(row, 'missing', columns)).toBeNull();
  });

  it('reads a cell by attribute id', () => {
    expect(cellValue(row, priority.id)).toBe('3');
    expect(cellValue(row, 999)).toBe('');
  });
});

describe('applyFilter', () => {
  const rows = [
    makeRow(1, 'A', { priority: '1', status: 'todo' }),
    makeRow(2, 'B', { priority: '5', status: 'done' }),
    makeRow(3, 'C', { priority: '3', status: 'todo' }),
  ];

  it('returns all rows for a null filter', () => {
    expect(applyFilter(rows, null, columns)).toHaveLength(3);
  });

  it('matches eq on an attribute', () => {
    const filter = parseFilter('{"all":[{"field":"status","eq":"todo"}]}');
    const titles = applyFilter(rows, filter, columns).map((row) => row.node.title);
    expect(titles).toEqual(['A', 'C']);
  });

  it('combines predicates with all / any', () => {
    const all = parseFilter(
      '{"all":[{"field":"status","eq":"todo"},{"field":"priority","gte":"3"}]}',
    );
    expect(applyFilter(rows, all, columns).map((row) => row.node.title)).toEqual(['C']);

    const any = parseFilter(
      '{"any":[{"field":"status","eq":"done"},{"field":"priority","eq":"1"}]}',
    );
    expect(applyFilter(rows, any, columns).map((row) => row.node.title)).toEqual(['A', 'B']);
  });

  it('supports contains on text fields', () => {
    const filter = parseFilter('{"all":[{"field":"title","contains":"B"}]}');
    expect(applyFilter(rows, filter, columns).map((row) => row.node.title)).toEqual(['B']);
  });

  it('treats a null filter as match-all and unknown conditions generously', () => {
    expect(matchesFilter(rows[0], null, columns)).toBe(true);
  });
});

describe('applySort', () => {
  const rows = [
    makeRow(1, 'A', { priority: '10' }),
    makeRow(2, 'B', { priority: '2' }),
    makeRow(3, 'C', { priority: '9' }),
  ];

  it('sorts numerically ascending', () => {
    const sorted = applySort(rows, [{ field: 'priority', dir: 'asc' }], columns);
    expect(sorted.map((row) => row.node.title)).toEqual(['B', 'C', 'A']);
  });

  it('sorts numerically descending', () => {
    const sorted = applySort(rows, [{ field: 'priority', dir: 'desc' }], columns);
    expect(sorted.map((row) => row.node.title)).toEqual(['A', 'C', 'B']);
  });

  it('does not mutate the input and keeps order with no sort keys', () => {
    const copy = applySort(rows, [], columns);
    expect(copy.map((row) => row.node.title)).toEqual(['A', 'B', 'C']);
    expect(copy).not.toBe(rows);
  });
});

describe('groupRows', () => {
  const rows = [
    makeRow(1, 'A', { status: 'todo' }),
    makeRow(2, 'B', { status: 'done' }),
    makeRow(3, 'C', { status: 'todo' }),
  ];

  it('buckets by an attribute field and orders groups lexically', () => {
    const groups = groupRows(rows, 'status', columns);
    expect(groups.map((group) => group.key)).toEqual(['done', 'todo']);
    expect(groups[1].rows.map((row) => row.node.title)).toEqual(['A', 'C']);
  });

  it('returns a single unnamed group without a field', () => {
    const groups = groupRows(rows, null, columns);
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe('');
    expect(groups[0].rows).toHaveLength(3);
  });
});

describe('document parsing', () => {
  it('parses filters and treats empty documents as null', () => {
    expect(parseFilter('{}')).toBeNull();
    expect(parseFilter('')).toBeNull();
    expect(parseFilter('   ')).toBeNull();
    expect(parseFilter('not json')).toBeNull();
    expect(parseFilter('{"all":[{"field":"status","eq":"todo"}]}')).toEqual({
      all: [{ field: 'status', eq: 'todo' }],
    });
  });

  it('parses sorts, defaulting direction to asc and skipping junk', () => {
    expect(parseSort('[]')).toEqual([]);
    expect(parseSort('[{"field":"priority","dir":"desc"},{"nope":1}]')).toEqual([
      { field: 'priority', dir: 'desc' },
    ]);
    expect(parseSort('[{"field":"title"}]')).toEqual([{ field: 'title', dir: 'asc' }]);
    expect(parseSort('bad')).toEqual([]);
  });

  it('extracts a group_by field', () => {
    expect(parseGroupBy('{"field":"status"}')).toBe('status');
    expect(parseGroupBy('{}')).toBeNull();
    expect(parseGroupBy('bad')).toBeNull();
  });
});
