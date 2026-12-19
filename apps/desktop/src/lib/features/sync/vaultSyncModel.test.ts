import { describe, expect, it } from 'vitest';
import type {
  VaultMergePreviewDto,
  VaultSyncChangeDto,
  VaultSyncStateDto,
  VaultTreeDto,
  VaultTreeItemDto,
} from '../../ipc/bindings';
import {
  buildMergePreviewRows,
  changedItemTitles,
  defaultCollapsedFolders,
  filterChangesByRemoved,
  filterSnapshotByRemoved,
  filterTreeByRemoved,
  formatSyncedAt,
  formatVaultCounts,
  formatVaultTime,
  liveSyncStatusLabel,
  removedUidsForStrategy,
  vaultChangeBadge,
  vaultChangeSummary,
  vaultNeedsFirstSync,
  vaultSyncDecision,
  vaultSyncResultToast,
  visibleTreeRows,
} from './vaultSyncModel';

function state(partial: Partial<VaultSyncStateDto>): VaultSyncStateDto {
  return {
    local_is_pristine: false,
    local_counts: { folders: 1, notes: 2 },
    cloud_exists: false,
    cloud_version: null,
    cloud_counts: { folders: 0, notes: 0 },
    recommendation: 'choose',
    already_synced: false,
    initialized: false,
    email: null,
    last_synced_at: null,
    server_url: 'ws://127.0.0.1:8787',
    live_phase: 'offline',
    live_connected: false,
    local_tree: { items: [], counts: { folders: 1, notes: 2 }, latest_updated_at: null },
    cloud_tree: { items: [], counts: { folders: 0, notes: 0 }, latest_updated_at: null },
    ...partial,
  };
}

describe('vaultSyncDecision', () => {
  it('uploads when the server has no vault for this account', () => {
    expect(vaultSyncDecision({ recommendation: 'upload_local', local_is_pristine: false, cloud_exists: false }))
      .toBe('upload_local');
    expect(vaultSyncDecision({ recommendation: 'choose', local_is_pristine: true, cloud_exists: false }))
      .toBe('upload_local');
  });

  it('pulls when the local vault only holds the seeded notes', () => {
    expect(vaultSyncDecision({ recommendation: 'pull_cloud', local_is_pristine: true, cloud_exists: true }))
      .toBe('pull_cloud');
    // Even if a buggy backend recommends choose, pristine + cloud exists pulls.
    expect(vaultSyncDecision({ recommendation: 'choose', local_is_pristine: true, cloud_exists: true }))
      .toBe('pull_cloud');
  });

  it('asks the user when both sides hold real data', () => {
    expect(vaultSyncDecision({ recommendation: 'choose', local_is_pristine: false, cloud_exists: true }))
      .toBe('choose');
    expect(vaultSyncDecision({ recommendation: 'upload_local', local_is_pristine: false, cloud_exists: true }))
      .toBe('choose');
  });

  it('needs a first sync only before the account was initialised here', () => {
    expect(vaultNeedsFirstSync({ initialized: false })).toBe(true);
    expect(vaultNeedsFirstSync({ initialized: true })).toBe(false);
  });
});

describe('counts and time formatting', () => {
  it('formats counts in plain Chinese', () => {
    expect(formatVaultCounts({ folders: 3, notes: 12 })).toBe('12 篇笔记、3 个文件夹');
    expect(formatVaultCounts(null)).toBe('0 篇笔记、0 个文件夹');
  });

  it('formats ISO and unix timestamps and tolerates junk', () => {
    const iso = '2026-01-02T03:04:05.000Z';
    const expected = formatVaultTime(iso);
    expect(expected).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(formatVaultTime('not a date')).toBeNull();
    expect(formatVaultTime(null)).toBeNull();
    expect(formatSyncedAt(1_700_000_000)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(formatSyncedAt(0)).toBeNull();
    expect(formatSyncedAt(null)).toBeNull();
  });
});

describe('liveSyncStatusLabel', () => {
  it('maps every phase to a label and tone', () => {
    expect(liveSyncStatusLabel({ phase: 'connected', connected: true })).toEqual({ label: '实时同步：已连接', tone: 'ok' });
    expect(liveSyncStatusLabel({ phase: 'syncing', connected: true }).tone).toBe('busy');
    expect(liveSyncStatusLabel({ phase: 'connecting', connected: false }).tone).toBe('busy');
    expect(liveSyncStatusLabel({ phase: 'error', connected: false }).tone).toBe('danger');
    expect(liveSyncStatusLabel({ phase: 'offline', connected: false }).label).toBe('实时同步：未连接');
    expect(liveSyncStatusLabel(null).label).toBe('实时同步：未连接');
  });
});

describe('merge preview badges and summaries', () => {
  const changes: VaultSyncChangeDto[] = [
    { kind: 'unchanged', item_kind: 'folder', uid: 'f1', title: '默认', source: 'both', updated_at: null },
    { kind: 'local-only', item_kind: 'note', uid: 'n1', title: '本机独有', source: 'local', updated_at: '2026-01-01T00:00:00.000Z' },
    { kind: 'remote-only', item_kind: 'note', uid: 'n2', title: '服务器独有', source: 'cloud', updated_at: '2026-01-02T00:00:00.000Z' },
    { kind: 'updated', item_kind: 'note', uid: 'n3', title: '取本机', source: 'local', updated_at: '2026-01-03T00:00:00.000Z' },
    { kind: 'updated', item_kind: 'note', uid: 'n4', title: '取服务器', source: 'cloud', updated_at: '2026-01-04T00:00:00.000Z' },
    { kind: 'added', item_kind: 'note', uid: 'n5', title: '新增', source: 'both', updated_at: '2026-01-05T00:00:00.000Z' },
  ];

  it('gives each change a plain-language badge and tone', () => {
    expect(vaultChangeBadge({ kind: 'local-only', source: 'local' })).toMatchObject({ label: '仅客户端', tone: 'added' });
    expect(vaultChangeBadge({ kind: 'remote-only', source: 'cloud' })).toMatchObject({ label: '仅服务器', tone: 'remote' });
    expect(vaultChangeBadge({ kind: 'updated', source: 'local' })).toMatchObject({ label: '更新 · 取客户端版', tone: 'updated' });
    expect(vaultChangeBadge({ kind: 'updated', source: 'cloud' })).toMatchObject({ label: '更新 · 取服务器版', tone: 'updated' });
    expect(vaultChangeBadge({ kind: 'added', source: 'both' })).toMatchObject({ label: '新增', tone: 'added' });
    expect(vaultChangeBadge({ kind: 'unchanged', source: 'both' })).toMatchObject({ label: '未变', tone: 'unchanged' });
  });

  it('summarises added / updated / unchanged counts', () => {
    expect(vaultChangeSummary(changes)).toEqual({ added: 3, updated: 2, unchanged: 1 });
    expect(changedItemTitles(changes)).toEqual(['本机独有', '服务器独有', '取本机', '取服务器', '新增']);
  });

  it('decorates the merged tree rows with their badges', () => {
    const merged: VaultTreeDto = {
      counts: { folders: 1, notes: 3 },
      items: [
        { uid: 'f1', parent_uid: null, title: '默认', kind: 'folder', depth: 0, updated_at: null, tags: [] },
        { uid: 'n1', parent_uid: 'f1', title: '本机独有', kind: 'note', depth: 1, updated_at: null, tags: [] },
        { uid: 'n2', parent_uid: 'f1', title: '服务器独有', kind: 'note', depth: 1, updated_at: null, tags: [] },
        { uid: 'n9', parent_uid: 'f1', title: '未在变更列表', kind: 'note', depth: 1, updated_at: null, tags: [] },
      ],
    };
    const preview = { merged, changes } as Pick<VaultMergePreviewDto, 'merged' | 'changes'>;
    const rows = buildMergePreviewRows(preview);
    expect(rows.map((row) => row.badge.label)).toEqual(['未变', '仅客户端', '仅服务器', '未变']);
    expect(rows[2].badge.tone).toBe('remote');
  });

  it('filters rows and changes by merge strategy (keep server / keep client)', () => {
    const merged: VaultTreeDto = {
      counts: { folders: 2, notes: 4 },
      items: [
        { uid: 'f1', parent_uid: null, title: '默认', kind: 'folder', depth: 0, updated_at: null, tags: [] },
        { uid: 'c-only-folder', parent_uid: 'f1', title: '客户端文件夹', kind: 'folder', depth: 1, updated_at: null, tags: [] },
        { uid: 'c-only-child', parent_uid: 'c-only-folder', title: '客户端子笔记', kind: 'note', depth: 2, updated_at: null, tags: [] },
        { uid: 'n1', parent_uid: 'f1', title: '客户端独有', kind: 'note', depth: 1, updated_at: null, tags: [] },
        { uid: 'n2', parent_uid: 'f1', title: '服务器独有', kind: 'note', depth: 1, updated_at: null, tags: [] },
        { uid: 'n3', parent_uid: 'f1', title: '两边更新', kind: 'note', depth: 1, updated_at: null, tags: [] },
      ],
    };
    const strategyChanges: VaultSyncChangeDto[] = [
      { kind: 'unchanged', item_kind: 'folder', uid: 'f1', title: '默认', source: 'both', updated_at: null },
      { kind: 'local-only', item_kind: 'folder', uid: 'c-only-folder', title: '客户端文件夹', source: 'local', updated_at: null },
      { kind: 'local-only', item_kind: 'note', uid: 'c-only-child', title: '客户端子笔记', source: 'local', updated_at: null },
      { kind: 'local-only', item_kind: 'note', uid: 'n1', title: '客户端独有', source: 'local', updated_at: null },
      { kind: 'remote-only', item_kind: 'note', uid: 'n2', title: '服务器独有', source: 'cloud', updated_at: null },
      { kind: 'updated', item_kind: 'note', uid: 'n3', title: '两边更新', source: 'cloud', updated_at: null },
    ];
    const preview = { merged, changes: strategyChanges } as Pick<VaultMergePreviewDto, 'merged' | 'changes'>;
    // Default keeps everything.
    expect(buildMergePreviewRows(preview, 'all').map((r) => r.item.uid))
      .toEqual(['f1', 'c-only-folder', 'c-only-child', 'n1', 'n2', 'n3']);
    // Keep server: drop client-only items (and descendants of a dropped folder).
    const keepServer = removedUidsForStrategy(merged, strategyChanges, 'server');
    expect([...keepServer].sort()).toEqual(['c-only-child', 'c-only-folder', 'n1']);
    expect(buildMergePreviewRows(preview, 'server').map((r) => r.item.uid)).toEqual(['f1', 'n2', 'n3']);
    const serverTree = filterTreeByRemoved(merged, keepServer);
    expect(serverTree.items.map((i) => i.uid)).toEqual(['f1', 'n2', 'n3']);
    expect(serverTree.counts).toEqual({ folders: 1, notes: 2 });
    expect(filterChangesByRemoved(strategyChanges, keepServer).map((c) => c.uid)).toEqual(['f1', 'n2', 'n3']);
    expect(vaultChangeSummary(filterChangesByRemoved(strategyChanges, keepServer))).toEqual({ added: 1, updated: 1, unchanged: 1 });

    // Keep client: drop server-only items; the client's own items and the
    // newer-version-wins row stay.
    const keepClient = removedUidsForStrategy(merged, strategyChanges, 'client');
    expect([...keepClient]).toEqual(['n2']);
    expect(buildMergePreviewRows(preview, 'client').map((r) => r.item.uid))
      .toEqual(['f1', 'c-only-folder', 'c-only-child', 'n1', 'n3']);
    const clientTree = filterTreeByRemoved(merged, keepClient);
    expect(clientTree.counts).toEqual({ folders: 2, notes: 3 });

    // Snapshot filter removes the same items (notes under a dropped folder too).
    const snapshot = {
      version: 7,
      folders: [
        { uid: 'f1', parent_uid: null, title: '默认', sort: 0, created_at: 't' },
        { uid: 'c-only-folder', parent_uid: 'f1', title: '客户端文件夹', sort: 1, created_at: 't' },
      ],
      notes: [
        { uid: 'n1', parent_uid: 'f1', title: 'a', note_type: 'text', icon: null, sort: 0, created_at: 't', updated_at: 't', markdown: '', tags: [], attributes: {} },
        { uid: 'n2', parent_uid: 'f1', title: 'b', note_type: 'text', icon: null, sort: 1, created_at: 't', updated_at: 't', markdown: '', tags: [], attributes: {} },
        { uid: 'n3', parent_uid: 'f1', title: 'c', note_type: 'text', icon: null, sort: 2, created_at: 't', updated_at: 't', markdown: '', tags: [], attributes: {} },
        { uid: 'c-only-child', parent_uid: 'c-only-folder', title: 'd', note_type: 'text', icon: null, sort: 0, created_at: 't', updated_at: 't', markdown: '', tags: [], attributes: {} },
      ],
    };
    const serverSnap = filterSnapshotByRemoved(snapshot, keepServer);
    expect(serverSnap.version).toBe(7);
    expect(serverSnap.folders.map((f) => f.uid)).toEqual(['f1']);
    expect(serverSnap.notes.map((n) => n.uid)).toEqual(['n2', 'n3']);
    const clientSnap = filterSnapshotByRemoved(snapshot, keepClient);
    expect(clientSnap.folders.map((f) => f.uid)).toEqual(['f1', 'c-only-folder']);
    expect(clientSnap.notes.map((n) => n.uid)).toEqual(['n1', 'n3', 'c-only-child']);
  });
});

describe('collapsible trees', () => {
  const item = (uid: string, parent: string | null, kind: string, depth: number): VaultTreeItemDto => ({
    uid, parent_uid: parent, title: uid, kind, depth, updated_at: null, tags: [],
  });
  const tree: VaultTreeDto = {
    counts: { folders: 3, notes: 2 },
    items: [
      item('root', null, 'folder', 0),
      item('a', 'root', 'folder', 1),
      item('n1', 'a', 'note', 2),
      item('b', 'root', 'folder', 1),
      item('b1', 'b', 'folder', 2),
      item('n2', 'b1', 'note', 3),
    ],
  };

  it('starts collapsed below the second level by default', () => {
    const collapsed = defaultCollapsedFolders(tree, 2);
    expect([...collapsed]).toEqual(['b1']);
    expect(defaultCollapsedFolders(tree, 3).size).toBe(0);
  });

  it('hides descendants of collapsed folders', () => {
    const rows = visibleTreeRows(tree, new Set(['b1']));
    expect(rows.map((row) => row.item.uid)).toEqual(['root', 'a', 'n1', 'b', 'b1']);
    expect(rows.find((row) => row.item.uid === 'b1')?.hasChildren).toBe(true);
    expect(rows.find((row) => row.item.uid === 'b1')?.expanded).toBe(false);
    expect(rows.find((row) => row.item.uid === 'b')?.hasChildren).toBe(true);
    expect(rows.find((row) => row.item.uid === 'b')?.expanded).toBe(true);
  });

  it('hides a whole subtree when an ancestor collapses', () => {
    const rows = visibleTreeRows(tree, new Set(['a', 'root']));
    expect(rows.map((row) => row.item.uid)).toEqual(['root']);
    expect(rows[0].expanded).toBe(false);
  });

  it('returns rows for an empty tree', () => {
    expect(visibleTreeRows(null, new Set())).toEqual([]);
  });
});

describe('result toast', () => {
  const base = { counts: { folders: 2, notes: 5 }, applied: { nodes: 7, folders: 2, notes: 5 } };
  it('names each sync action in plain Chinese', () => {
    expect(vaultSyncResultToast({ ...base, action: 'upload' })).toBe('已把客户端笔记同步到服务器（5 篇笔记、2 个文件夹）');
    expect(vaultSyncResultToast({ ...base, action: 'pull' })).toBe('已用服务器上的笔记更新客户端（5 篇笔记、2 个文件夹）');
    expect(vaultSyncResultToast({ ...base, action: 'merge' })).toBe('已合并两边并同步完成（5 篇笔记、2 个文件夹）');
    expect(vaultSyncResultToast({ ...base, action: 'merge' }, 'server')).toBe('已合并两边并只保留服务器的内容（5 篇笔记、2 个文件夹）');
    expect(vaultSyncResultToast({ ...base, action: 'merge' }, 'client')).toBe('已合并两边并只保留客户端的内容（5 篇笔记、2 个文件夹）');
    expect(vaultSyncResultToast({ ...base, action: 'other' })).toBe('同步完成（5 篇笔记、2 个文件夹）');
  });
});

// keep the helper referenced so the fixture stays in sync with the DTO shape
void state;
