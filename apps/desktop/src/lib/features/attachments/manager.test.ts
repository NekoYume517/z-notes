// Unit tests for the attachment manager's pure logic (N19): filtering by
// note/kind/size, content-hash grouping and size formatting.

import { describe, expect, it, vi } from 'vitest';
import {
  createAttachmentManagerApi,
  duplicateRowCount,
  filterAttachments,
  formatSize,
  groupByHash,
  kindForMime,
  matchesFilter,
  toWireFilter,
  usageShare,
  type AttachmentFilter,
} from './manager';
import type { AttachmentEntryDto } from '../../ipc/bindings';

const { cleanupOrphans } = vi.hoisted(() => ({ cleanupOrphans: vi.fn() }));
vi.mock('../../ipc/bindings', () => ({ commands: { cleanupOrphans } }));

let nextId = 1;

function entry(overrides: Partial<AttachmentEntryDto> = {}): AttachmentEntryDto {
  const id = overrides.id ?? nextId++;
  const path = overrides.path ?? `notes/assets/file-${id}.png`;
  return {
    id,
    uid: `uid-${id}`,
    node_id: 1,
    hash: `hash-${id}`,
    mime: 'image/png',
    size: 100,
    path,
    filename: path.split('/').pop() ?? path,
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('formatSize', () => {
  it('formats bytes, kilobytes and megabytes', () => {
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize(820)).toBe('820 B');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(2 * 1024 * 1024)).toBe('2.0 MB');
    expect(formatSize(3.5 * 1024 * 1024 * 1024)).toBe('3.5 GB');
  });

  it('degrades invalid input to zero', () => {
    expect(formatSize(null)).toBe('0 B');
    expect(formatSize(undefined)).toBe('0 B');
    expect(formatSize(Number.NaN)).toBe('0 B');
    expect(formatSize(-10)).toBe('0 B');
  });
});

describe('kindForMime', () => {
  it('classifies by MIME prefix and PDF special case', () => {
    expect(kindForMime('image/png')).toBe('image');
    expect(kindForMime('application/pdf')).toBe('pdf');
    expect(kindForMime('audio/mpeg')).toBe('audio');
    expect(kindForMime('video/mp4')).toBe('video');
    expect(kindForMime('application/zip')).toBe('file');
    expect(kindForMime(null)).toBe('file');
    expect(kindForMime('  IMAGE/WEBP ')).toBe('image');
  });
});

describe('matchesFilter', () => {
  const image = entry({ node_id: 7, size: 500, mime: 'image/png' });
  const pdf = entry({ node_id: 8, size: 5_000, mime: 'application/pdf' });

  it('matches everything when the filter is empty', () => {
    expect(matchesFilter(image)).toBe(true);
    expect(matchesFilter(image, {})).toBe(true);
  });

  it('filters by note, kind and inclusive size bounds', () => {
    expect(matchesFilter(image, { nodeId: 7 })).toBe(true);
    expect(matchesFilter(image, { nodeId: 8 })).toBe(false);
    expect(matchesFilter(image, { kind: 'image' })).toBe(true);
    expect(matchesFilter(image, { kind: 'pdf' })).toBe(false);
    expect(matchesFilter(pdf, { kind: 'pdf' })).toBe(true);
    expect(matchesFilter(image, { minSize: 500 })).toBe(true);
    expect(matchesFilter(image, { minSize: 501 })).toBe(false);
    expect(matchesFilter(image, { maxSize: 500 })).toBe(true);
    expect(matchesFilter(image, { maxSize: 499 })).toBe(false);
    expect(matchesFilter(pdf, { minSize: 1_000, maxSize: 10_000 })).toBe(true);
  });

  it('filters a list preserving order', () => {
    const entries = [image, pdf, entry({ mime: null })];
    expect(filterAttachments(entries, { kind: 'image' })).toEqual([image]);
    expect(filterAttachments(entries, { kind: 'file' })).toEqual([entries[2]]);
    expect(filterAttachments(entries)).toEqual(entries);
  });
});

describe('toWireFilter', () => {
  it('omits unset fields and maps camelCase to snake_case', () => {
    expect(toWireFilter()).toEqual({});
    expect(
      toWireFilter({
        nodeId: 3,
        kind: 'image',
        minSize: 10,
        maxSize: 20,
        offset: 40,
        limit: 20,
      }),
    ).toEqual({
      node_id: 3,
      kind: 'image',
      min_size: 10,
      max_size: 20,
      offset: 40,
      limit: 20,
    });
  });

  it('keeps explicit zero offsets and limits', () => {
    const wire = toWireFilter({ offset: 0, limit: 0 });
    expect(wire.offset).toBe(0);
    expect(wire.limit).toBe(0);
  });

  it('accepts a filter as declared by the UI', () => {
    const filter: AttachmentFilter = { kind: 'pdf', maxSize: 1024 };
    expect(toWireFilter(filter)).toEqual({ kind: 'pdf', max_size: 1024 });
  });
});

describe('groupByHash', () => {
  it('returns only groups with more than one row', () => {
    const sharedA = entry({ hash: 'abc', size: 42, path: 'notes/assets/a.png' });
    const sharedB = entry({
      hash: 'abc',
      size: 42,
      path: 'notes/assets/a.png',
      node_id: 2,
    });
    const unique = entry({ hash: 'def' });

    const groups = groupByHash([sharedA, unique, sharedB]);
    expect(groups).toHaveLength(1);
    expect(groups[0].hash).toBe('abc');
    expect(groups[0].size).toBe(42);
    expect(groups[0].attachments).toEqual([sharedA, sharedB]);
    expect(groups[0].paths).toEqual(['notes/assets/a.png']);
  });

  it('collects distinct paths and sorts groups by hash', () => {
    const rows = [
      entry({ id: 10, hash: 'zzz', path: 'notes/assets/one.png' }),
      entry({ id: 11, hash: 'aaa', path: 'notes/assets/x.png' }),
      entry({ id: 12, hash: 'zzz', path: 'notes/assets/two.png' }),
      entry({ id: 13, hash: 'aaa', path: 'notes/assets/x.png' }),
      entry({ id: 14, hash: 'aaa', path: 'notes/assets/y.png' }),
    ];
    const groups = groupByHash(rows);
    expect(groups.map((group) => group.hash)).toEqual(['aaa', 'zzz']);
    expect(groups[0].paths).toEqual(['notes/assets/x.png', 'notes/assets/y.png']);
    expect(groups[1].paths).toEqual(['notes/assets/one.png', 'notes/assets/two.png']);
    expect(duplicateRowCount(groups)).toBe(5);
  });

  it('returns nothing when every hash is unique', () => {
    expect(groupByHash([entry({ hash: 'a' }), entry({ hash: 'b' })])).toEqual([]);
    expect(groupByHash([])).toEqual([]);
    expect(duplicateRowCount([])).toBe(0);
  });
});

describe('usageShare', () => {
  it('computes the fraction of total bytes', () => {
    expect(usageShare(25, 100)).toBe(0.25);
    expect(usageShare(100, 100)).toBe(1);
  });

  it('degrades empty and invalid buckets to zero', () => {
    expect(usageShare(0, 100)).toBe(0);
    expect(usageShare(10, 0)).toBe(0);
    expect(usageShare(10, -5)).toBe(0);
    expect(usageShare(Number.NaN, 100)).toBe(0);
    expect(usageShare(10, Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('clamps a bucket larger than the total', () => {
    expect(usageShare(150, 100)).toBe(1);
  });
});

describe('cleanupOrphans', () => {
  const emptyReport = {
    dry_run: true,
    untracked: [],
    missing: [],
    removed: [],
    failed: [],
  };

  it('defaults to a dry run with no force', async () => {
    cleanupOrphans.mockResolvedValue({ status: 'ok', data: emptyReport });
    const api = createAttachmentManagerApi();

    await api.cleanupOrphans('db');
    expect(cleanupOrphans).toHaveBeenLastCalledWith('db', true, false);

    await api.cleanupOrphans('db', {});
    expect(cleanupOrphans).toHaveBeenLastCalledWith('db', true, false);
  });

  it('never forces a deletion unless the caller opts in twice', async () => {
    cleanupOrphans.mockResolvedValue({ status: 'ok', data: emptyReport });
    const api = createAttachmentManagerApi();

    // dryRun=false alone is not consent to delete.
    await api.cleanupOrphans('db', { dryRun: false });
    expect(cleanupOrphans).toHaveBeenLastCalledWith('db', false, false);

    // force alone still rehearses; the user must also leave dry run.
    await api.cleanupOrphans('db', { force: true });
    expect(cleanupOrphans).toHaveBeenLastCalledWith('db', true, false);

    await api.cleanupOrphans('db', { dryRun: false, force: true });
    expect(cleanupOrphans).toHaveBeenLastCalledWith('db', false, true);
  });
});
