/**
 * Pure presentation and decision logic for whole-vault synchronisation.
 *
 * Shared by the desktop and browser builds (no Tauri or DOM imports), so the
 * first-login flow, the merge dialog and the settings entry share one set of
 * rules and can be unit-tested without a WebView.
 */

import type {
  VaultCountsDto,
  VaultLiveStatusDto,
  VaultMergePreviewDto,
  VaultSnapshotDto,
  VaultSyncChangeDto,
  VaultSyncResultDto,
  VaultSyncStateDto,
  VaultTreeDto,
  VaultTreeItemDto,
} from '../../ipc/bindings';

/* -------------------------------------------------------------------------- */
/* Decision                                                                    */
/* -------------------------------------------------------------------------- */

/** What a signed-in account should do when it first reaches the server. */
export type VaultSyncDecision = 'upload_local' | 'pull_cloud' | 'choose';

/** Recommendation for a status snapshot, falling back to `choose` when unclear. */
export function vaultSyncDecision(
  status: Pick<VaultSyncStateDto, 'recommendation' | 'local_is_pristine' | 'cloud_exists'>,
): VaultSyncDecision {
  // Server has no vault for this account: overwrite it with the local vault.
  if (!status.cloud_exists) return 'upload_local';
  // This machine only holds the two untouched seeded notes: the cloud wins.
  if (status.local_is_pristine) return 'pull_cloud';
  // Both sides hold real data: the user chooses.
  return 'choose';
}

/**
 * Whether the first-login flow has to run for this status. Only an account
 * that never completed a first sync on this machine (or a manually reopened
 * "同步设置…" dialog) asks; a returning account converges over the live channel.
 */
export function vaultNeedsFirstSync(
  status: Pick<VaultSyncStateDto, 'initialized'>,
): boolean {
  return !status.initialized;
}

/* -------------------------------------------------------------------------- */
/* Counts / time formatting                                                    */
/* -------------------------------------------------------------------------- */

/** `N 篇笔记、M 个文件夹`, one compact line. */
export function formatVaultCounts(counts: VaultCountsDto | null | undefined): string {
  const notes = Math.max(0, counts?.notes ?? 0);
  const folders = Math.max(0, counts?.folders ?? 0);
  return `${notes} 篇笔记、${folders} 个文件夹`;
}

/** Format an ISO timestamp as local `YYYY-MM-DD HH:mm`; `null` when unknown. */
export function formatVaultTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** Format Unix seconds (or a millisecond value already scaled) for settings. */
export function formatSyncedAt(unixSeconds: number | null | undefined): string | null {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds) || unixSeconds <= 0) return null;
  return formatVaultTime(new Date(unixSeconds * 1000).toISOString());
}

/* -------------------------------------------------------------------------- */
/* Live channel labels                                                         */
/* -------------------------------------------------------------------------- */

/** Chinese one-line label and tone for the live channel phase. */
export function liveSyncStatusLabel(
  status: Pick<VaultLiveStatusDto, 'phase' | 'connected'> | null | undefined,
): { label: string; tone: 'ok' | 'busy' | 'offline' | 'danger' } {
  const phase = status?.phase ?? 'offline';
  switch (phase) {
    case 'connected':
      return { label: '实时同步：已连接', tone: 'ok' };
    case 'syncing':
      return { label: '实时同步：正在保存', tone: 'busy' };
    case 'connecting':
      return { label: '实时同步：正在连接…', tone: 'busy' };
    case 'error':
      return { label: '实时同步：连接出错', tone: 'danger' };
    default:
      return { label: '实时同步：未连接', tone: 'offline' };
  }
}

/* -------------------------------------------------------------------------- */
/* Merge preview decoration                                                    */
/* -------------------------------------------------------------------------- */

/** Visual family of a change badge. */
export type VaultChangeTone = 'added' | 'updated' | 'remote' | 'unchanged';

export interface VaultChangeBadge {
  kind: VaultSyncChangeDto['kind'];
  /** Short badge text, e.g. `仅客户端`. */
  label: string;
  tone: VaultChangeTone;
}

/** Which side's exclusive items survive the merge preview. */
export type VaultMergeStrategy = 'all' | 'server' | 'client';

/** Labels for the three merge-strategy segments. */
export const VAULT_MERGE_STRATEGY_LABELS: Record<VaultMergeStrategy, string> = {
  all: '合并两边',
  server: '只保留服务器',
  client: '只保留客户端',
};

/** Map a change row to its badge text and colour family. */
export function vaultChangeBadge(change: Pick<VaultSyncChangeDto, 'kind' | 'source'>): VaultChangeBadge {
  switch (change.kind) {
    case 'local-only':
      return {
        kind: change.kind,
        label: change.source === 'local' ? '仅客户端' : '仅服务器',
        tone: 'added',
      };
    case 'remote-only':
      return {
        kind: change.kind,
        label: change.source === 'local' ? '仅客户端' : '仅服务器',
        tone: 'remote',
      };
    case 'updated':
      return {
        kind: change.kind,
        label: change.source === 'local' ? '更新 · 取客户端版' : '更新 · 取服务器版',
        tone: 'updated',
      };
    case 'added':
      return { kind: change.kind, label: '新增', tone: 'added' };
    default:
      return { kind: 'unchanged', label: '未变', tone: 'unchanged' };
  }
}

/**
 * Uids removed from the merged result under a strategy. `server` drops items
 * that only exist on the client (local-only); `client` drops items that only
 * exist on the server (remote-only). Descendants of a removed folder go too.
 */
export function removedUidsForStrategy(
  merged: Pick<VaultTreeDto, 'items'> | null | undefined,
  changes: readonly VaultSyncChangeDto[],
  strategy: VaultMergeStrategy,
): Set<string> {
  const removed = new Set<string>();
  if (strategy === 'all') return removed;
  for (const change of changes) {
    if (strategy === 'server' && change.kind === 'local-only') removed.add(change.uid);
    else if (strategy === 'client' && change.kind === 'remote-only') removed.add(change.uid);
  }
  for (const item of merged?.items ?? []) {
    if (item.parent_uid && removed.has(item.parent_uid)) removed.add(item.uid);
  }
  return removed;
}

/** The merged tree without `removed` uids; counts follow the surviving rows. */
export function filterTreeByRemoved(
  tree: VaultTreeDto | null | undefined,
  removed: ReadonlySet<string>,
): VaultTreeDto {
  const source = tree ?? { items: [], counts: { folders: 0, notes: 0 }, latest_updated_at: null };
  if (removed.size === 0) return source;
  const items = source.items.filter((item) => !removed.has(item.uid));
  let folders = 0;
  let notes = 0;
  let latest: string | null = null;
  for (const item of items) {
    if (item.kind === 'folder') folders += 1;
    else {
      notes += 1;
      if (item.updated_at && (!latest || item.updated_at > latest)) latest = item.updated_at;
    }
  }
  return { items, counts: { folders, notes }, latest_updated_at: latest };
}

/**
 * The merged snapshot without `removed` items (for the narrowed
 * `applySnapshot` + `upload` step after `mergeApply`).
 */
export function filterSnapshotByRemoved(
  snapshot: VaultSnapshotDto | null | undefined,
  removed: ReadonlySet<string>,
): {
  version: number;
  folders: NonNullable<VaultSnapshotDto['folders']>;
  notes: NonNullable<VaultSnapshotDto['notes']>;
} {
  const source = snapshot ?? { version: 0, folders: [], notes: [] };
  const folders = (source.folders ?? []).filter((folder) => !removed.has(folder.uid));
  const notes = (source.notes ?? []).filter(
    (note) => !removed.has(note.uid) && !(note.parent_uid && removed.has(note.parent_uid)),
  );
  return { version: source.version ?? 0, folders, notes };
}

/** Changes that survive the strategy filter (for the summary line). */
export function filterChangesByRemoved(
  changes: readonly VaultSyncChangeDto[],
  removed: ReadonlySet<string>,
): VaultSyncChangeDto[] {
  if (removed.size === 0) return [...changes];
  return changes.filter((change) => !removed.has(change.uid));
}

/**
 * Tally the preview's changes for the summary line:
 * added = local-only + remote-only + added; updated; unchanged.
 */
export function vaultChangeSummary(changes: VaultSyncChangeDto[]): {
  added: number;
  updated: number;
  unchanged: number;
} {
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  for (const change of changes) {
    if (change.kind === 'unchanged') unchanged += 1;
    else if (change.kind === 'updated') updated += 1;
    else added += 1;
  }
  return { added, updated, unchanged };
}

/**
 * Build the preview's rendered tree: the merged tree with each row decorated
 * by its change badge (folders/notes keyed by uid; items absent from the
 * change list are `unchanged`).
 */
export interface VaultPreviewRow {
  item: VaultTreeItemDto;
  badge: VaultChangeBadge;
}

export function buildMergePreviewRows(
  preview: Pick<VaultMergePreviewDto, 'merged' | 'changes'>,
  strategy: VaultMergeStrategy = 'all',
): VaultPreviewRow[] {
  const removed = removedUidsForStrategy(preview.merged, preview.changes, strategy);
  const byUid = new Map<string, VaultSyncChangeDto>();
  for (const change of preview.changes) byUid.set(change.uid, change);
  const rows: VaultPreviewRow[] = [];
  for (const item of preview.merged?.items ?? []) {
    if (removed.has(item.uid)) continue;
    const change = byUid.get(item.uid);
    rows.push({
      item,
      badge: vaultChangeBadge(change ?? { kind: 'unchanged', source: 'both' }),
    });
  }
  return rows;
}

/* -------------------------------------------------------------------------- */
/* Tree visibility helpers                                                     */
/* -------------------------------------------------------------------------- */

/** One rendered row of a collapsible directory tree. */
export interface VisibleTreeRow {
  item: VaultTreeItemDto;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

/**
 * Flatten a snapshot tree to the rows currently visible, given the set of
 * collapsed folders. Nodes whose parent is hidden by a collapsed ancestor are
 * skipped; `hasChildren` lets the row draw its expander.
 */
export function visibleTreeRows(
  tree: VaultTreeDto | null | undefined,
  collapsed: ReadonlySet<string>,
): VisibleTreeRow[] {
  const items = tree?.items ?? [];
  const hasChild = new Set<string>();
  for (const item of items) {
    if (item.parent_uid) hasChild.add(item.parent_uid);
  }
  const rows: VisibleTreeRow[] = [];
  let hiddenDepth: number | null = null;
  for (const item of items) {
    if (hiddenDepth !== null) {
      if (item.depth > hiddenDepth) continue;
      hiddenDepth = null;
    }
    const expanded = !collapsed.has(item.uid);
    rows.push({
      item,
      depth: item.depth,
      hasChildren: hasChild.has(item.uid),
      expanded,
    });
    if (!expanded && hasChild.has(item.uid)) hiddenDepth = item.depth;
  }
  return rows;
}

/** uids of folders at depth >= `maxDepth` that should start collapsed. */
export function defaultCollapsedFolders(
  tree: VaultTreeDto | null | undefined,
  maxDepth = 2,
): Set<string> {
  const collapsed = new Set<string>();
  for (const item of tree?.items ?? []) {
    if (item.kind === 'folder' && item.depth >= maxDepth) {
      // Folders at `maxDepth` start collapsed so only the first levels show.
      collapsed.add(item.uid);
    }
  }
  return collapsed;
}

/** Combined list of uids whose content changed in a merge preview (for summaries). */
export function changedItemTitles(changes: VaultSyncChangeDto[]): string[] {
  return changes
    .filter((change) => change.kind !== 'unchanged')
    .map((change) => change.title || '未命名');
}

/** Toast text for a finished sync action. */
export function vaultSyncResultToast(
  result: Pick<VaultSyncResultDto, 'action' | 'counts' | 'applied'>,
  strategy: VaultMergeStrategy = 'all',
): string {
  const counts = formatVaultCounts(result.counts);
  switch (result.action) {
    case 'upload':
      return `已把客户端笔记同步到服务器（${counts}）`;
    case 'pull':
      return `已用服务器上的笔记更新客户端（${counts}）`;
    case 'merge':
      if (strategy === 'server') return `已合并两边并只保留服务器的内容（${counts}）`;
      if (strategy === 'client') return `已合并两边并只保留客户端的内容（${counts}）`;
      return `已合并两边并同步完成（${counts}）`;
    default:
      return `同步完成（${counts}）`;
  }
}
