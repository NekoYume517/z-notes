/**
 * Pure presentation logic for the settings "存储" page.
 *
 * The backend returns nullable floats (`number | null` in the generated
 * bindings because specta maps `f64` to a nullable number); this module
 * sanitizes them into plain non-negative numbers, fills the fixed four type
 * buckets (`text` / `image` / `video` / `file`), collapses root folders to the
 * top rows plus an `其他` remainder, and computes donut segments / percentages.
 */
import type {
  AttachmentUsageDto,
  StorageFolderUsageDto,
  StorageTypeUsageDto,
  StorageUsageDto,
} from '../../ipc/bindings';

export const STORAGE_TYPE_ORDER = ['text', 'image', 'video', 'file'] as const;
export type StorageTypeKind = (typeof STORAGE_TYPE_ORDER)[number];

export const STORAGE_TYPE_LABELS: Record<StorageTypeKind, string> = {
  text: '文本',
  image: '图片',
  video: '视频',
  file: '文件',
};

export const STORAGE_TYPE_UNITS: Record<StorageTypeKind, string> = {
  text: '篇笔记',
  image: '个附件',
  video: '个附件',
  file: '个附件',
};

export const STORAGE_ATTACHMENT_KIND_LABELS: Record<string, string> = {
  image: '图片',
  pdf: 'PDF',
  audio: '音频',
  video: '视频',
  file: '文件',
};

/** Maximum root-folder rows shown before the rest collapse into `其他`. */
export const STORAGE_TOP_FOLDERS = 8;

export interface StorageTypeRow {
  kind: StorageTypeKind;
  label: string;
  bytes: number;
  count: number;
  percent: number;
}

export interface StorageFolderTypeSlice {
  kind: StorageTypeKind;
  bytes: number;
  fraction: number;
}

export interface StorageFolderRow {
  title: string;
  bytes: number;
  noteCount: number;
  attachmentCount: number;
  percent: number;
  /** Bar length relative to the largest displayed row (0–100). */
  barWidth: number;
  byType: StorageFolderTypeSlice[];
}

export interface StorageKindRow {
  kind: string;
  label: string;
  bytes: number;
  count: number;
  percent: number;
}

export interface StorageModel {
  vaultPath: string;
  totalBytes: number;
  noteBytes: number;
  attachmentBytes: number;
  dbBytes: number;
  noteCount: number;
  attachmentCount: number;
  attachmentFileCount: number;
  types: StorageTypeRow[];
  folders: StorageFolderRow[];
  kinds: StorageKindRow[];
  isEmpty: boolean;
  maxFolderBytes: number;
}

export interface StorageDonutSegment {
  kind: StorageTypeKind;
  label: string;
  bytes: number;
  fraction: number;
  offset: number;
}

/** Strip the Windows verbatim namespace prefix for display. */
export function normalizeVaultPath(raw: string | null | undefined): string {
  const value = (raw ?? '').trim();
  if (!value) return '';
  if (/^\\\\\?\\UNC\\/i.test(value)) return '\\\\' + value.slice(8);
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

/** Coerce a nullable / malformed wire number into a non-negative finite number. */
export function bytesOf(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function countOf(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

export function typeLabel(kind: string): string {
  return STORAGE_TYPE_LABELS[kind as StorageTypeKind] ?? kind;
}

export function attachmentKindLabel(kind: string): string {
  return STORAGE_ATTACHMENT_KIND_LABELS[kind] ?? kind;
}

/** Share of `total` in percent (0–100, clamped). */
export function percentValue(bytes: number, total: number): number {
  if (!(bytes > 0) || !(total > 0)) return 0;
  return Math.max(0, Math.min(100, (bytes / total) * 100));
}

/** Human-readable percentage for legends and labels. */
export function formatPercent(bytes: number, total: number): string {
  if (!(bytes > 0) || !(total > 0)) return '0%';
  const percent = (bytes / total) * 100;
  if (percent >= 99.95) return '100%';
  if (percent < 0.1) return '<0.1%';
  if (percent >= 10) return `${Math.round(percent)}%`;
  return `${percent.toFixed(1)}%`;
}

function sanitizeTypeEntries(
  entries: readonly StorageTypeUsageDto[] | null | undefined,
): Map<string, { bytes: number; count: number }> {
  const map = new Map<string, { bytes: number; count: number }>();
  for (const entry of entries ?? []) {
    if (!entry || typeof entry.kind !== 'string') continue;
    const previous = map.get(entry.kind);
    const bytes = bytesOf(entry.bytes);
    const count = countOf(entry.count);
    map.set(entry.kind, {
      bytes: (previous?.bytes ?? 0) + bytes,
      count: (previous?.count ?? 0) + count,
    });
  }
  return map;
}

function folderRow(
  title: string,
  bytes: number,
  noteCount: number,
  attachmentCount: number,
  typeMap: Map<string, number>,
): Omit<StorageFolderRow, 'percent' | 'barWidth'> {
  const totalBytes = Math.max(0, bytes);
  return {
    title: title.trim() || '未命名',
    bytes: totalBytes,
    noteCount,
    attachmentCount,
    byType: STORAGE_TYPE_ORDER.map((kind) => {
      const value = typeMap.get(kind) ?? 0;
      return {
        kind,
        bytes: value,
        fraction: totalBytes > 0 ? Math.max(0, Math.min(1, value / totalBytes)) : 0,
      };
    }),
  };
}

function sanitizeFolder(
  folder: StorageFolderUsageDto,
): Omit<StorageFolderRow, 'percent' | 'barWidth'> {
  const typeEntries = sanitizeTypeEntries(folder.bytes_by_type);
  const typeMap = new Map<string, number>();
  for (const [kind, entry] of typeEntries) typeMap.set(kind, entry.bytes);
  return folderRow(
    typeof folder.title === 'string' ? folder.title : '',
    bytesOf(folder.bytes),
    countOf(folder.note_count),
    countOf(folder.attachment_count),
    typeMap,
  );
}

/** Build the normalized presentation model from the backend DTO. */
export function buildStorageModel(
  raw: StorageUsageDto | null | undefined,
  fallbackVaultPath?: string,
): StorageModel {
  const noteBytes = bytesOf(raw?.note_bytes);
  const attachmentBytes = bytesOf(raw?.attachment_bytes);
  const totalBytes = bytesOf(raw?.total_bytes) || noteBytes + attachmentBytes;
  const noteCount = countOf(raw?.note_count);
  const attachmentCount = countOf(raw?.attachment_count);
  const attachmentFileCount = countOf(raw?.attachment_file_count);

  const typeEntries = sanitizeTypeEntries(raw?.by_type);
  const types: StorageTypeRow[] = STORAGE_TYPE_ORDER.map((kind) => {
    const entry = typeEntries.get(kind);
    const bytes = entry?.bytes ?? 0;
    return {
      kind,
      label: STORAGE_TYPE_LABELS[kind],
      bytes,
      count: entry?.count ?? 0,
      percent: percentValue(bytes, totalBytes),
    };
  });

  const foldersRaw = (raw?.by_folder ?? [])
    .map(sanitizeFolder)
    .filter((folder) => folder.bytes > 0 || folder.noteCount > 0 || folder.attachmentCount > 0)
    .sort((a, b) =>
      b.bytes - a.bytes ||
      b.noteCount - a.noteCount ||
      b.attachmentCount - a.attachmentCount ||
      a.title.localeCompare(b.title),
    );
  const visible = foldersRaw.slice(0, STORAGE_TOP_FOLDERS);
  const rest = foldersRaw.slice(STORAGE_TOP_FOLDERS);
  if (rest.length > 0) {
    const restTypes = new Map<string, number>();
    for (const folder of rest) {
      for (const slice of folder.byType) {
        restTypes.set(slice.kind, (restTypes.get(slice.kind) ?? 0) + slice.bytes);
      }
    }
    visible.push(
      folderRow(
        '其他',
        rest.reduce((sum, folder) => sum + folder.bytes, 0),
        rest.reduce((sum, folder) => sum + folder.noteCount, 0),
        rest.reduce((sum, folder) => sum + folder.attachmentCount, 0),
        restTypes,
      ),
    );
  }
  const maxFolderBytes = visible.reduce((max, folder) => Math.max(max, folder.bytes), 0);
  const folders: StorageFolderRow[] = visible.map((folder) => ({
    ...folder,
    percent: percentValue(folder.bytes, totalBytes),
    barWidth:
      maxFolderBytes > 0 && folder.bytes > 0
        ? Math.max(2, Math.min(100, (folder.bytes / maxFolderBytes) * 100))
        : 0,
  }));

  const kinds: StorageKindRow[] = (raw?.attachment_kinds ?? [])
    .filter((entry) => entry && typeof entry.kind === 'string')
    .map((entry) => {
      const bytes = bytesOf(entry.bytes);
      return {
        kind: entry.kind,
        label: attachmentKindLabel(entry.kind),
        bytes,
        count: countOf(entry.count),
        percent: percentValue(bytes, totalBytes),
      };
    })
    .filter((row) => row.bytes > 0 || row.count > 0);

  return {
    vaultPath: normalizeVaultPath(raw?.vault_path) || normalizeVaultPath(fallbackVaultPath),
    totalBytes,
    noteBytes,
    attachmentBytes,
    dbBytes: bytesOf(raw?.db_bytes),
    noteCount,
    attachmentCount,
    attachmentFileCount,
    types,
    folders,
    kinds,
    isEmpty: totalBytes <= 0 && noteCount === 0 && attachmentCount === 0,
    maxFolderBytes,
  };
}

/** Non-empty donut slices in fixed type order with cumulative offsets. */
export function donutSegments(model: Pick<StorageModel, 'types'>): StorageDonutSegment[] {
  const total = model.types.reduce((sum, row) => sum + row.bytes, 0);
  if (total <= 0) return [];
  let offset = 0;
  const segments: StorageDonutSegment[] = [];
  for (const row of model.types) {
    if (row.bytes <= 0) continue;
    const fraction = row.bytes / total;
    segments.push({
      kind: row.kind,
      label: row.label,
      bytes: row.bytes,
      fraction,
      offset,
    });
    offset += fraction;
  }
  return segments;
}

/** Build a storage DTO from the legacy attachment-only usage payload. */
export function usageFromAttachmentUsage(
  legacy: AttachmentUsageDto,
  vaultPath?: string,
): StorageUsageDto {
  const typeTotals = new Map<StorageTypeKind, { bytes: number; count: number }>();
  for (const kind of STORAGE_TYPE_ORDER) typeTotals.set(kind, { bytes: 0, count: 0 });
  for (const entry of legacy.kinds ?? []) {
    const mapped: StorageTypeKind =
      entry.kind === 'image' ? 'image' : entry.kind === 'video' ? 'video' : 'file';
    const bucket = typeTotals.get(mapped)!;
    bucket.bytes += bytesOf(entry.bytes);
    bucket.count += countOf(entry.count);
  }
  const by_type: StorageTypeUsageDto[] = STORAGE_TYPE_ORDER.map((kind) => ({
    kind,
    bytes: typeTotals.get(kind)!.bytes,
    count: typeTotals.get(kind)!.count,
  }));
  const attachmentBytes = bytesOf(legacy.total_bytes);
  const attachmentCount = countOf(legacy.total_count);
  return {
    vault_path: vaultPath ?? '',
    total_bytes: attachmentBytes,
    note_bytes: 0,
    attachment_bytes: attachmentBytes,
    db_bytes: 0,
    note_count: 0,
    attachment_count: attachmentCount,
    attachment_file_count: attachmentCount,
    by_type,
    by_folder: [],
    attachment_kinds: (legacy.kinds ?? []).map((entry) => ({
      kind: entry.kind,
      bytes: bytesOf(entry.bytes),
      count: countOf(entry.count),
    })),
  };
}
