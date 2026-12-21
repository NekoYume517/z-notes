import { describe, expect, it } from 'vitest';
import type { StorageUsageDto } from '../../ipc/bindings';
import {
  attachmentKindLabel,
  buildStorageModel,
  bytesOf,
  donutSegments,
  formatPercent,
  normalizeVaultPath,
  percentValue,
  usageFromAttachmentUsage,
} from './storageModel';

function sample(overrides: Partial<StorageUsageDto> = {}): StorageUsageDto {
  return {
    vault_path: '\\\\?\\C:\\Users\\alice\\AppData\\Roaming\\com.znotes.desktop\\vault',
    total_bytes: 1000,
    note_bytes: 200,
    attachment_bytes: 800,
    db_bytes: 4096,
    note_count: 3,
    attachment_count: 4,
    attachment_file_count: 3,
    by_type: [
      { kind: 'text', bytes: 200, count: 3 },
      { kind: 'image', bytes: 500, count: 1 },
      { kind: 'video', bytes: 100, count: 1 },
      { kind: 'file', bytes: 200, count: 2 },
    ],
    by_folder: [
      { title: '工作', bytes: 600, note_count: 2, attachment_count: 3, bytes_by_type: [
        { kind: 'text', bytes: 100, count: 2 },
        { kind: 'image', bytes: 400, count: 1 },
        { kind: 'video', bytes: 100, count: 1 },
        { kind: 'file', bytes: 0, count: 0 },
      ] },
      { title: '默认', bytes: 400, note_count: 1, attachment_count: 1, bytes_by_type: [
        { kind: 'text', bytes: 100, count: 1 },
        { kind: 'image', bytes: 100, count: 0 },
        { kind: 'video', bytes: 0, count: 0 },
        { kind: 'file', bytes: 200, count: 1 },
      ] },
    ],
    attachment_kinds: [
      { kind: 'image', bytes: 500, count: 1 },
      { kind: 'pdf', bytes: 100, count: 1 },
      { kind: 'audio', bytes: 100, count: 1 },
    ],
    ...overrides,
  };
}

describe('storageModel paths and formatting', () => {
  it('strips the Windows verbatim prefix for display', () => {
    expect(normalizeVaultPath('\\\\?\\C:\\Users\\alice\\vault')).toBe('C:\\Users\\alice\\vault');
    expect(normalizeVaultPath('\\\\?\\UNC\\server\\share\\notes')).toBe('\\\\server\\share\\notes');
    expect(normalizeVaultPath('D:/Notes')).toBe('D:/Notes');
    expect(normalizeVaultPath('  ')).toBe('');
    expect(normalizeVaultPath(null)).toBe('');
  });

  it('coerces nullable or invalid byte values to non-negative numbers', () => {
    expect(bytesOf(12)).toBe(12);
    expect(bytesOf(null)).toBe(0);
    expect(bytesOf(undefined)).toBe(0);
    expect(bytesOf(-5)).toBe(0);
    expect(bytesOf(Number.NaN)).toBe(0);
    expect(bytesOf(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('formats percentages with sensible rounding and tiny-value threshold', () => {
    expect(percentValue(50, 200)).toBe(25);
    expect(percentValue(0, 200)).toBe(0);
    expect(percentValue(50, 0)).toBe(0);
    expect(formatPercent(0, 0)).toBe('0%');
    expect(formatPercent(50, 200)).toBe('25%');
    expect(formatPercent(100, 100)).toBe('100%');
    expect(formatPercent(1, 2000)).toBe('<0.1%');
    expect(formatPercent(1, 1000)).toBe('0.1%');
    expect(formatPercent(1, 20)).toBe('5.0%');
    expect(formatPercent(1, 3)).toBe('33%');
  });

  it('labels attachment kinds in Chinese', () => {
    expect(attachmentKindLabel('image')).toBe('图片');
    expect(attachmentKindLabel('pdf')).toBe('PDF');
    expect(attachmentKindLabel('audio')).toBe('音频');
    expect(attachmentKindLabel('video')).toBe('视频');
    expect(attachmentKindLabel('file')).toBe('文件');
    expect(attachmentKindLabel('custom')).toBe('custom');
  });
});

describe('buildStorageModel', () => {
  it('fills the four fixed type buckets, normalizes the path and computes percents', () => {
    const model = buildStorageModel(sample());
    expect(model.vaultPath).toBe('C:\\Users\\alice\\AppData\\Roaming\\com.znotes.desktop\\vault');
    expect(model.totalBytes).toBe(1000);
    expect(model.dbBytes).toBe(4096);
    expect(model.noteCount).toBe(3);
    expect(model.attachmentCount).toBe(4);
    expect(model.attachmentFileCount).toBe(3);
    expect(model.isEmpty).toBe(false);
    expect(model.types.map((row) => [row.kind, row.label, row.bytes, row.count, row.percent])).toEqual([
      ['text', '文本', 200, 3, 20],
      ['image', '图片', 500, 1, 50],
      ['video', '视频', 100, 1, 10],
      ['file', '文件', 200, 2, 20],
    ]);
  });

  it('sorts folders by bytes and computes bar width and segmented slices', () => {
    const model = buildStorageModel(sample());
    expect(model.folders.map((row) => row.title)).toEqual(['工作', '默认']);
    expect(model.folders[0].percent).toBe(60);
    expect(model.folders[0].barWidth).toBe(100);
    expect(model.folders[1].barWidth).toBeCloseTo((400 / 600) * 100, 5);
    const workSlices = model.folders[0].byType;
    expect(workSlices.map((slice) => [slice.kind, slice.bytes])).toEqual([
      ['text', 100],
      ['image', 400],
      ['video', 100],
      ['file', 0],
    ]);
    expect(workSlices.reduce((sum, slice) => sum + slice.fraction, 0)).toBeCloseTo(1, 5);
    expect(model.kinds.map((row) => [row.label, row.bytes, row.count])).toEqual([
      ['图片', 500, 1],
      ['PDF', 100, 1],
      ['音频', 100, 1],
    ]);
  });

  it('collapses root folders beyond the top 8 into an aggregated 其他 row', () => {
    const folders = Array.from({ length: 10 }, (_, index) => ({
      title: `文件夹 ${index + 1}`,
      bytes: 1000 - index * 100,
      note_count: 1,
      attachment_count: 0,
      bytes_by_type: [
        { kind: 'text', bytes: 1000 - index * 100, count: 1 },
        { kind: 'image', bytes: 0, count: 0 },
        { kind: 'video', bytes: 0, count: 0 },
        { kind: 'file', bytes: 0, count: 0 },
      ],
    }));
    const total = folders.reduce((sum, folder) => sum + folder.bytes, 0);
    const model = buildStorageModel(sample({ total_bytes: total, by_folder: folders }));
    expect(model.folders).toHaveLength(9);
    expect(model.folders.slice(0, 8).map((row) => row.title)).toEqual(
      folders.slice(0, 8).map((folder) => folder.title),
    );
    const others = model.folders[8];
    expect(others.title).toBe('其他');
    expect(others.bytes).toBe(200 + 100);
    expect(others.noteCount).toBe(2);
    expect(others.byType[0].bytes).toBe(300);
  });

  it('handles an empty vault with fixed zero buckets and an empty flag', () => {
    const model = buildStorageModel(sample({
      vault_path: '',
      total_bytes: 0,
      note_bytes: 0,
      attachment_bytes: 0,
      note_count: 0,
      attachment_count: 0,
      attachment_file_count: 0,
      by_type: [],
      by_folder: [],
      attachment_kinds: [],
    }), '\\\\?\\D:\\Empty');
    expect(model.isEmpty).toBe(true);
    expect(model.totalBytes).toBe(0);
    expect(model.types.map((row) => row.kind)).toEqual(['text', 'image', 'video', 'file']);
    expect(model.types.every((row) => row.bytes === 0 && row.percent === 0)).toBe(true);
    expect(model.folders).toEqual([]);
    expect(model.kinds).toEqual([]);
    expect(model.vaultPath).toBe('D:\\Empty');
  });

  it('tolerates null wire numbers and skips empty folders', () => {
    const model = buildStorageModel({
      ...sample(),
      total_bytes: null,
      note_bytes: 300,
      attachment_bytes: 700,
      by_type: [{ kind: 'text', bytes: null, count: 1 }],
      by_folder: [
        { title: '空', bytes: 0, note_count: 0, attachment_count: 0, bytes_by_type: [] },
        { title: '   ', bytes: 100, note_count: 0, attachment_count: 1, bytes_by_type: null as unknown as [] },
      ],
    });
    expect(model.totalBytes).toBe(1000);
    expect(model.types[0].bytes).toBe(0);
    expect(model.folders).toHaveLength(1);
    expect(model.folders[0].title).toBe('未命名');
  });
});

describe('donutSegments', () => {
  it('skips zero slices and accumulates offsets that cover the ring', () => {
    const model = buildStorageModel(sample());
    const segments = donutSegments(model);
    expect(segments.map((segment) => segment.kind)).toEqual(['text', 'image', 'video', 'file']);
    const offsets = segments.map((segment) => segment.offset);
    expect(offsets).toHaveLength(4);
    [0, 0.2, 0.7, 0.8].forEach((expected, index) => expect(offsets[index]).toBeCloseTo(expected, 6));
    expect(segments.reduce((sum, segment) => sum + segment.fraction, 0)).toBeCloseTo(1, 6);
  });

  it('returns no segments when everything is zero', () => {
    const model = buildStorageModel(sample({ total_bytes: 0, by_type: [] }));
    expect(donutSegments(model)).toEqual([]);
  });
});

describe('usageFromAttachmentUsage', () => {
  it('maps the legacy attachment-only payload onto the four type buckets', () => {
    const dto = usageFromAttachmentUsage({
      total_bytes: 300,
      total_count: 3,
      kinds: [
        { kind: 'image', bytes: 100, count: 1 },
        { kind: 'pdf', bytes: 50, count: 1 },
        { kind: 'video', bytes: 150, count: 1 },
      ],
      top_notes: [],
    }, '\\\\?\\D:\\Notes');
    expect(dto.vault_path).toBe('\\\\?\\D:\\Notes');
    expect(dto.total_bytes).toBe(300);
    expect(dto.attachment_bytes).toBe(300);
    expect(dto.attachment_count).toBe(3);
    expect(dto.by_type).toEqual([
      { kind: 'text', bytes: 0, count: 0 },
      { kind: 'image', bytes: 100, count: 1 },
      { kind: 'video', bytes: 150, count: 1 },
      { kind: 'file', bytes: 50, count: 1 },
    ]);
    expect(dto.by_folder).toEqual([]);
    expect(dto.attachment_kinds).toHaveLength(3);
    const model = buildStorageModel(dto);
    expect(model.vaultPath).toBe('D:\\Notes');
    expect(model.totalBytes).toBe(300);
  });
});
