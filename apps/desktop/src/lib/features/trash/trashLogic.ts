// Pure helpers for the trash panel (N21).
//
// The backend already sorts entries newest-first and owns the retention
// sweep; this module only formats the age/retention window, filters the list
// locally and summarises what is recoverable. Pure functions keep the Svelte
// component and its tests independent of the IPC layer.

/** Matches `znotes_core::trash::RETENTION_DAYS`. */
export const RETENTION_DAYS = 30;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The subset of a trash entry these helpers need. */
export interface TrashEntryLike {
  uid: string;
  title: string;
  node_type: string;
  original_path: string;
  deleted_at: string;
  node_count: number;
  block_count: number;
}

function elapsedMs(iso: string, now: number): number | null {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return Math.max(0, now - parsed);
}

/** Human age of a deletion (`刚刚`, `N 分钟前`, `N 小时前`, `N 天前`). */
export function describeAge(iso: string, now = Date.now()): string {
  const elapsed = elapsedMs(iso, now);
  if (elapsed === null || elapsed < MINUTE_MS) {
    return '刚刚';
  }
  const minutes = Math.floor(elapsed / MINUTE_MS);
  if (minutes < 60) {
    return `${minutes} 分钟前`;
  }
  const hours = Math.floor(elapsed / HOUR_MS);
  if (hours < 24) {
    return `${hours} 小时前`;
  }
  return `${Math.floor(hours / 24)} 天前`;
}

/**
 * Whole days left before the startup sweep removes the entry. Clamped at 0;
 * an unreadable timestamp is treated as brand new (the full window remains).
 */
export function daysLeft(iso: string, now = Date.now(), retentionDays = RETENTION_DAYS): number {
  const elapsed = elapsedMs(iso, now);
  if (elapsed === null) {
    return retentionDays;
  }
  return Math.max(0, retentionDays - Math.floor(elapsed / DAY_MS));
}

/**
 * Parent location shown under a trashed entry.
 *
 * `original_path` is the full breadcrumb including the entry's own title
 * (`父目录 / 标题`); the row already shows the title, so stripping the trailing
 * segment leaves a readable location such as `inbox` or `根目录`.
 */
export function parentPath(entry: Pick<TrashEntryLike, 'title' | 'original_path'>): string {
  const path = entry.original_path.trim();
  const title = entry.title.trim();
  if (!path) {
    return '根目录';
  }
  if (title && path === title) {
    return '根目录';
  }
  const suffix = title ? ` / ${title}` : '';
  if (suffix && path.endsWith(suffix)) {
    return path.slice(0, -suffix.length).trim() || '根目录';
  }
  return path;
}

/** Case-insensitive filter over title, original path and node type. */
export function filterEntries<T extends TrashEntryLike>(entries: T[], query: string): T[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === '') {
    return entries;
  }
  return entries.filter((entry) =>
    [entry.title, entry.original_path, entry.node_type].some((value) =>
      value.toLocaleLowerCase().includes(needle),
    ),
  );
}

/** Counts shown in the panel header. */
export interface TrashSummary {
  count: number;
  nodes: number;
  blocks: number;
}

export function trashSummary(entries: TrashEntryLike[]): TrashSummary {
  return entries.reduce<TrashSummary>(
    (summary, entry) => ({
      count: summary.count + 1,
      nodes: summary.nodes + entry.node_count,
      blocks: summary.blocks + entry.block_count,
    }),
    { count: 0, nodes: 0, blocks: 0 },
  );
}
