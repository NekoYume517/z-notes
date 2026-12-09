// Pure view logic: filtering, sorting, grouping and column mapping.
//
// Everything here is a plain function over plain data, so it can be unit-tested
// in Node without a DOM or a Tauri WebView. `viewState.svelte.ts` layers
// reactive state on top; the Svelte components call into these helpers directly.

import type {
  AttributeDef,
  ColumnDef,
  FilterCondition,
  FilterGroup,
  FilterNode,
  RowGroup,
  SortSpec,
  ViewRow,
} from './types';

/** Node fields usable directly as a filter/sort/group field. */
const BUILTIN_FIELDS = new Set([
  'id',
  'uid',
  'type',
  'node_type',
  'title',
  'icon',
  'sort',
  'created_at',
  'updated_at',
  'parent_id',
  'deleted',
]);

/**
 * Resolve a field to its textual value for a row.
 *
 * Built-in node fields resolve directly; any other name is matched against the
 * attribute column names, then the matching value is read from the row.
 */
export function fieldValue(
  row: ViewRow,
  field: string,
  columns: AttributeDef[],
): string | null {
  if (BUILTIN_FIELDS.has(field)) {
    switch (field) {
      case 'id':
        return String(row.node.id);
      case 'uid':
        return row.node.uid;
      case 'type':
      case 'node_type':
        return row.node.node_type;
      case 'title':
        return row.node.title;
      case 'icon':
        return row.node.icon ?? null;
      case 'sort':
        return String(row.node.sort);
      case 'created_at':
        return row.node.created_at;
      case 'updated_at':
        return row.node.updated_at;
      case 'parent_id':
        return row.node.parent_id == null ? null : String(row.node.parent_id);
      case 'deleted':
        return row.node.deleted ? '1' : '0';
    }
  }

  const attribute = columns.find((column) => column.name === field);
  if (!attribute) {
    return null;
  }
  const match = row.values.find((value) => value.attribute_id === attribute.id);
  return match?.value ?? null;
}

/** Read the cell value for an attribute id from a row (empty string if absent). */
export function cellValue(row: ViewRow, attributeId: number): string {
  const match = row.values.find((value) => value.attribute_id === attributeId);
  return match?.value ?? '';
}

function isFilterGroup(node: FilterNode): node is FilterGroup {
  return (
    typeof node === 'object' &&
    node !== null &&
    ('all' in node || 'any' in node) &&
    !('field' in node)
  );
}

function valueEquals(left: string | null, right: unknown): boolean {
  if (right === null || right === undefined) {
    return left === null;
  }
  if (typeof right === 'number') {
    return left !== null && (Number(left) === right || left === String(right));
  }
  if (typeof right === 'boolean') {
    return left === String(right);
  }
  return left === String(right);
}

function isBlank(value: string | null): boolean {
  if (value === null) {
    return true;
  }
  const trimmed = value.trim();
  return trimmed === '' || trimmed === '[]' || trimmed === 'null';
}

/** Order two option strings numerically when both parse, else lexically. */
function compareValues(left: string | null, right: string | null): number {
  if (left === right) {
    return 0;
  }
  if (left === null) {
    return -1;
  }
  if (right === null) {
    return 1;
  }
  const leftNumber = Number(left);
  const rightNumber = Number(right);
  if (
    left.trim() !== '' &&
    right.trim() !== '' &&
    !Number.isNaN(leftNumber) &&
    !Number.isNaN(rightNumber)
  ) {
    return leftNumber - rightNumber;
  }
  return left.localeCompare(right);
}

/** Whether a single row satisfies the filter document. */
export function matchesFilter(
  row: ViewRow,
  filter: FilterNode | null,
  columns: AttributeDef[],
): boolean {
  if (!filter) {
    return true;
  }
  if (isFilterGroup(filter)) {
    if (Array.isArray(filter.all)) {
      return filter.all.every((condition) => matchesFilter(row, condition, columns));
    }
    if (Array.isArray(filter.any)) {
      return filter.any.length === 0
        ? true
        : filter.any.some((condition) => matchesFilter(row, condition, columns));
    }
    return true;
  }

  const condition: FilterCondition = filter;
  if (!condition.field) {
    return true;
  }
  const left = fieldValue(row, condition.field, columns);

  if ('eq' in condition) {
    return valueEquals(left, condition.eq);
  }
  if ('ne' in condition) {
    return !valueEquals(left, condition.ne);
  }
  if ('contains' in condition) {
    return left !== null && left.includes(String(condition.contains));
  }
  if ('starts_with' in condition) {
    return left !== null && left.startsWith(String(condition.starts_with));
  }
  if ('in' in condition && Array.isArray(condition.in)) {
    return left !== null && condition.in.map((value) => String(value)).includes(left);
  }
  if ('gt' in condition) {
    return left !== null && compareValues(left, String(condition.gt)) > 0;
  }
  if ('gte' in condition) {
    return left !== null && compareValues(left, String(condition.gte)) >= 0;
  }
  if ('lt' in condition) {
    return left !== null && compareValues(left, String(condition.lt)) < 0;
  }
  if ('lte' in condition) {
    return left !== null && compareValues(left, String(condition.lte)) <= 0;
  }
  if ('is_empty' in condition) {
    return isBlank(left);
  }
  if ('not_empty' in condition) {
    return !isBlank(left);
  }
  return true;
}

/** Filter rows by a filter document (returns a new array). */
export function applyFilter(
  rows: ViewRow[],
  filter: FilterNode | null,
  columns: AttributeDef[],
): ViewRow[] {
  return rows.filter((row) => matchesFilter(row, filter, columns));
}

/** Stable multi-key sort (returns a new array). */
export function applySort(
  rows: ViewRow[],
  sort: SortSpec[],
  columns: AttributeDef[],
): ViewRow[] {
  if (!sort || sort.length === 0) {
    return rows.slice();
  }
  const result = rows.slice();
  result.sort((a, b) => {
    for (const spec of sort) {
      const comparison = compareValues(
        fieldValue(a, spec.field, columns),
        fieldValue(b, spec.field, columns),
      );
      if (comparison !== 0) {
        return spec.dir === 'desc' ? -comparison : comparison;
      }
    }
    return 0;
  });
  return result;
}

/**
 * Group rows by a field. Groups are ordered lexically by key; rows inside a
 * group keep their incoming order. A missing field yields one unnamed group.
 */
export function groupRows(
  rows: ViewRow[],
  field: string | null,
  columns: AttributeDef[],
): RowGroup[] {
  if (!field) {
    return [{ key: '', rows: rows.slice() }];
  }
  const buckets = new Map<string, ViewRow[]>();
  for (const row of rows) {
    const key = fieldValue(row, field, columns) ?? '';
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(row);
    } else {
      buckets.set(key, [row]);
    }
  }
  return Array.from(buckets.keys())
    .sort((a, b) => a.localeCompare(b))
    .map((key) => ({ key, rows: buckets.get(key) ?? [] }));
}

/** Map attribute definitions to table columns, preserving order. */
export function columnsFromAttributes(attributes: AttributeDef[]): ColumnDef[] {
  return attributes.map((attribute) => ({
    key: String(attribute.id),
    attributeId: attribute.id,
    label: attribute.name,
    type: attribute.attr_type,
  }));
}

/** Parse a stored filter document; `{}` / blank / malformed yields `null`. */
export function parseFilter(json: string | null | undefined): FilterNode | null {
  if (!json) {
    return null;
  }
  const trimmed = json.trim();
  if (trimmed === '' || trimmed === '{}') {
    return null;
  }
  try {
    const value: unknown = JSON.parse(trimmed);
    if (value && typeof value === 'object' && Object.keys(value as object).length === 0) {
      return null;
    }
    return value as FilterNode;
  } catch {
    return null;
  }
}

/** Parse a stored sort document; blank / malformed yields `[]`. */
export function parseSort(json: string | null | undefined): SortSpec[] {
  if (!json) {
    return [];
  }
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) {
      return [];
    }
    return value
      .filter(
        (entry): entry is { field: string; dir?: string } =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof (entry as { field?: unknown }).field === 'string',
      )
      .map((entry) => ({ field: entry.field, dir: entry.dir === 'desc' ? 'desc' : 'asc' }));
  } catch {
    return [];
  }
}

/** Parse a stored `group_by` document into its field name (or `null`). */
export function parseGroupBy(json: string | null | undefined): string | null {
  if (!json) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(json);
    if (
      value &&
      typeof value === 'object' &&
      typeof (value as { field?: unknown }).field === 'string'
    ) {
      return (value as { field: string }).field;
    }
  } catch {
    return null;
  }
  return null;
}
