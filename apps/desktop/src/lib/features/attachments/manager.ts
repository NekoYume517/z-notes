// Attachment manager frontend API (N19).
//
// This is the minimal typed layer behind the attachment manager UI — not the UI
// itself. It exposes:
//
// * the IPC calls (`listAttachments` / `findOrphans` / `cleanupOrphans` /
//   `listDuplicateGroups` / `attachmentUsage`) wrapped in a typed
//   `AttachmentManagerApi`;
// * pure helpers for the view: filtering by note/kind/size, grouping rows by
//   content hash, and formatting byte sizes.
//
// The helpers never touch Tauri, so every branch is unit-tested directly. The
// wire DTOs come from the generated bindings, keeping the backend contract
// single-sourced.

import { commands } from '../../ipc/bindings';
import type {
  AppError,
  AttachmentEntryDto,
  AttachmentFilterDto_Deserialize,
  AttachmentListDto,
  AttachmentUsageDto,
  CleanupResultDto,
  DuplicateGroupDto,
  OrphanReportDto,
} from '../../ipc/bindings';

/** How an attachment is rendered, mirroring the backend `AttachmentKind`. */
export type AttachmentKind = 'image' | 'pdf' | 'audio' | 'video' | 'file';

/** Page size used by the backend when `limit` is omitted or `0`. */
export const DEFAULT_ATTACHMENT_PAGE_SIZE = 100;

/** Filter accepted by {@link AttachmentManagerApi.listAttachments}. */
export interface AttachmentFilter {
  /** Only attachments referenced by this note. */
  nodeId?: number | null;
  /** Only attachments of this kind (derived from the MIME type). */
  kind?: AttachmentKind | null;
  /** Minimum size in bytes (inclusive). */
  minSize?: number | null;
  /** Maximum size in bytes (inclusive). */
  maxSize?: number | null;
  /** Rows to skip from the start of the filtered result. */
  offset?: number;
  /** Maximum rows in the page (`0` uses the backend default). */
  limit?: number;
}

/* -------------------------------------------------------------------------- */
/* Pure view logic                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Classify an entry by its MIME type.
 *
 * Mirrors the backend's `AttachmentKind::from_mime`; entries without a MIME
 * type degrade to `file`.
 */
export function kindForMime(mime: string | null | undefined): AttachmentKind {
  const type = (mime ?? '').trim().toLowerCase();
  if (type === 'application/pdf') return 'pdf';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('video/')) return 'video';
  return 'file';
}

/**
 * Whether one entry passes the filter.
 *
 * All bounds are inclusive. This is the front-end half of the backend filter:
 * it lets the manager re-filter a loaded page (e.g. while the user edits a
 * query) without a round-trip, using exactly the same rules.
 */
export function matchesFilter(
  entry: AttachmentEntryDto,
  filter: AttachmentFilter = {},
): boolean {
  if (filter.nodeId != null && entry.node_id !== filter.nodeId) return false;
  if (filter.kind != null && kindForMime(entry.mime) !== filter.kind) return false;
  if (filter.minSize != null && entry.size < filter.minSize) return false;
  if (filter.maxSize != null && entry.size > filter.maxSize) return false;
  return true;
}

/** Every entry that passes the filter, preserving input order. */
export function filterAttachments(
  entries: readonly AttachmentEntryDto[],
  filter: AttachmentFilter = {},
): AttachmentEntryDto[] {
  return entries.filter((entry) => matchesFilter(entry, filter));
}

/** Human-readable byte size (e.g. `820 B`, `1.5 KB`, `2.0 MB`). */
export function formatSize(bytes: number | null | undefined): string {
  const value =
    typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(1)} ${units[unit]}`;
}

/**
 * Group entries that share one content hash.
 *
 * Only groups with more than one row are returned, because a single row needs
 * no merge action. Rows keep their input order; `paths` is the sorted set of
 * distinct stored paths (one path means every row points at the same bytes;
 * several paths mean the payload was stored more than once). Groups are sorted
 * by hash so the view is deterministic.
 */
export function groupByHash(entries: readonly AttachmentEntryDto[]): DuplicateGroupDto[] {
  const buckets = new Map<string, AttachmentEntryDto[]>();
  for (const entry of entries) {
    const bucket = buckets.get(entry.hash);
    if (bucket) {
      bucket.push(entry);
    } else {
      buckets.set(entry.hash, [entry]);
    }
  }

  const groups: DuplicateGroupDto[] = [];
  for (const [hash, rows] of buckets) {
    if (rows.length < 2) continue;
    groups.push({
      hash,
      size: rows[0].size,
      paths: [...new Set(rows.map((row) => row.path))].sort(),
      attachments: rows,
    });
  }
  groups.sort((a, b) => a.hash.localeCompare(b.hash));
  return groups;
}

/** Total number of rows across all duplicate groups. */
export function duplicateRowCount(groups: readonly DuplicateGroupDto[]): number {
  return groups.reduce((total, group) => total + group.attachments.length, 0);
}

/**
 * Fraction (0–1) of the total bytes held by one usage bucket.
 *
 * Guards division by an empty vault and clamps a bucket larger than the total
 * (which cannot happen from the backend, but keeps a progress bar safe).
 */
export function usageShare(
  bytes: number | null | undefined,
  totalBytes: number | null | undefined,
): number {
  if (typeof bytes !== 'number' || typeof totalBytes !== 'number') return 0;
  if (!Number.isFinite(bytes) || !Number.isFinite(totalBytes)) return 0;
  if (bytes <= 0 || totalBytes <= 0) return 0;
  return Math.min(1, bytes / totalBytes);
}

/** Convert the camelCase UI filter to the wire filter (snake_case, optional). */
export function toWireFilter(
  filter: AttachmentFilter = {},
): AttachmentFilterDto_Deserialize {
  const wire: AttachmentFilterDto_Deserialize = {};
  if (filter.nodeId != null) wire.node_id = filter.nodeId;
  if (filter.kind != null) wire.kind = filter.kind;
  if (filter.minSize != null) wire.min_size = filter.minSize;
  if (filter.maxSize != null) wire.max_size = filter.maxSize;
  if (filter.offset != null) wire.offset = filter.offset;
  if (filter.limit != null) wire.limit = filter.limit;
  return wire;
}

/* -------------------------------------------------------------------------- */
/* IPC                                                                         */
/* -------------------------------------------------------------------------- */

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

/** Options for {@link AttachmentManagerApi.cleanupOrphans}. */
export interface CleanupOrphansOptions {
  /**
   * Report only (keep this `true` unless the user has confirmed a deletion).
   * Defaults to `true`.
   */
  dryRun?: boolean;
  /**
   * Explicit consent to delete. Defaults to `false`, and is only honoured when
   * `dryRun` is `false` too: cleanup is destructive, so removal takes two
   * deliberate signals.
   */
  force?: boolean;
}

/** Every attachment-manager backend call, fully typed. */
export interface AttachmentManagerApi {
  /** One page of attachments plus the total match count. */
  listAttachments(dbPath: string, filter?: AttachmentFilter): Promise<AttachmentListDto>;
  /** Both orphan directions: rows without files, files without rows. */
  findOrphans(dbPath: string): Promise<OrphanReportDto>;
  /**
   * Suggest orphan cleanup; deletes nothing by default.
   *
   * Call with no arguments (or `{ dryRun: true }`) to get the suggestion list,
   * then repeat with `{ dryRun: false, force: true }` after the user confirms.
   */
  cleanupOrphans(dbPath: string, options?: CleanupOrphansOptions): Promise<CleanupResultDto>;
  /** Content-duplicate groups (rows sharing one hash). */
  listDuplicateGroups(dbPath: string): Promise<DuplicateGroupDto[]>;
  /** Aggregate bytes/counts overall, by kind, and by top notes. */
  attachmentUsage(dbPath: string): Promise<AttachmentUsageDto>;
}

/** Build an `AttachmentManagerApi` over the generated Tauri commands. */
export function createAttachmentManagerApi(): AttachmentManagerApi {
  return {
    async listAttachments(dbPath, filter) {
      const wire = filter === undefined ? null : toWireFilter(filter);
      return unwrap(await commands.listAttachments(dbPath, wire));
    },
    async findOrphans(dbPath) {
      return unwrap(await commands.findOrphanAttachments(dbPath));
    },
    async cleanupOrphans(dbPath, options = {}) {
      const dryRun = options.dryRun ?? true;
      // A deletion needs both signals; never send `force` with a dry run.
      const force = dryRun ? false : options.force ?? false;
      return unwrap(await commands.cleanupOrphans(dbPath, dryRun, force));
    },
    async listDuplicateGroups(dbPath) {
      return unwrap(await commands.listDuplicateAttachments(dbPath));
    },
    async attachmentUsage(dbPath) {
      return unwrap(await commands.attachmentUsage(dbPath));
    },
  };
}

/** Default API wired to the real Tauri commands. */
export const attachmentManagerApi: AttachmentManagerApi = createAttachmentManagerApi();
