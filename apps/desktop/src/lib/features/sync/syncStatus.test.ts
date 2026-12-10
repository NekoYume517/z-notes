import { describe, expect, it } from 'vitest';

import type { SyncStatusDto } from '../../ipc/bindings';
import {
  describeSync,
  formatDate,
  formatPending,
  formatRelativeTime,
  formatSyncTooltip,
  initialSyncStatus,
  isSpinning,
  shouldRetry,
} from './syncStatus';

function status(overrides: Partial<SyncStatusDto> = {}): SyncStatusDto {
  return { ...initialSyncStatus(), ...overrides };
}

const NOW = Date.UTC(2026, 0, 10, 12, 0, 0);
const NOW_SECONDS = Math.floor(NOW / 1000);

describe('phase presentation', () => {
  it('gives every phase a distinct label, tone and icon', () => {
    const phases = ['idle', 'connecting', 'syncing', 'offline', 'error'] as const;
    const presentations = phases.map((phase) => describeSync(status({ phase })));

    expect(new Set(presentations.map((p) => p.label)).size).toBe(5);
    expect(new Set(presentations.map((p) => p.icon)).size).toBe(5);
    expect(new Set(presentations.map((p) => p.tone)).size).toBe(4);

    expect(presentations.map((p) => p.icon)).toEqual([
      'check',
      'spinner',
      'arrows',
      'cloud-off',
      'alert',
    ]);
    expect(presentations.map((p) => p.label)).toEqual([
      '已同步',
      '连接中',
      '同步中',
      '离线',
      '同步出错',
    ]);
  });

  it('only offers a retry from offline and error', () => {
    expect(shouldRetry(status({ phase: 'idle' }))).toBe(false);
    expect(shouldRetry(status({ phase: 'connecting' }))).toBe(false);
    expect(shouldRetry(status({ phase: 'syncing' }))).toBe(false);
    expect(shouldRetry(status({ phase: 'offline' }))).toBe(true);
    expect(shouldRetry(status({ phase: 'error' }))).toBe(true);
  });

  it('spins only while connecting', () => {
    expect(isSpinning(status({ phase: 'connecting' }))).toBe(true);
    for (const phase of ['idle', 'syncing', 'offline', 'error'] as const) {
      expect(isSpinning(status({ phase }))).toBe(false);
    }
  });

  it('shows actionable guidance exactly for offline and error', () => {
    expect(describeSync(status({ phase: 'idle' })).hint).toBeNull();
    expect(describeSync(status({ phase: 'connecting' })).hint).toBeNull();
    expect(describeSync(status({ phase: 'syncing' })).hint).toBeNull();
    expect(describeSync(status({ phase: 'offline' })).hint).toMatch(/本地/);
    expect(describeSync(status({ phase: 'error' })).hint).toMatch(/重试/);
  });

  it('falls back to offline for an unknown phase', () => {
    const presentation = describeSync({ phase: 'bogus' as SyncStatusDto['phase'] });
    expect(presentation.phase).toBe('offline');
  });
});

describe('relative time formatting', () => {
  it('reports a missing timestamp as never synced', () => {
    expect(formatRelativeTime(null, NOW)).toBe('尚未同步');
    expect(formatRelativeTime(undefined, NOW)).toBe('尚未同步');
  });

  it('clamps the last minute and future clock skew to 刚刚', () => {
    expect(formatRelativeTime(NOW_SECONDS, NOW)).toBe('刚刚');
    expect(formatRelativeTime(NOW_SECONDS - 59, NOW)).toBe('刚刚');
    expect(formatRelativeTime(NOW_SECONDS + 3600, NOW)).toBe('刚刚');
  });

  it('formats minutes, hours and yesterday', () => {
    expect(formatRelativeTime(NOW_SECONDS - 60, NOW)).toBe('1 分钟前');
    expect(formatRelativeTime(NOW_SECONDS - 60 * 59, NOW)).toBe('59 分钟前');
    expect(formatRelativeTime(NOW_SECONDS - 60 * 60, NOW)).toBe('1 小时前');
    expect(formatRelativeTime(NOW_SECONDS - 60 * 60 * 23, NOW)).toBe('23 小时前');
    expect(formatRelativeTime(NOW_SECONDS - 60 * 60 * 24, NOW)).toBe('昨天');
  });

  it('falls back to a local calendar date after two days', () => {
    const old = NOW_SECONDS - 60 * 60 * 72;
    const expected = formatDate(new Date(old * 1000));
    expect(formatRelativeTime(old, NOW)).toBe(expected);
    expect(formatRelativeTime(old, NOW)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('tooltip', () => {
  it('combines the pending count with the last successful sync', () => {
    const tooltip = formatSyncTooltip(
      { pending_ops: 3, last_synced_at: NOW_SECONDS - 120 },
      NOW,
    );
    expect(tooltip).toBe('待传 3 条 · 上次同步：2 分钟前');
  });

  it('says so when nothing was ever synced', () => {
    const tooltip = formatSyncTooltip({ pending_ops: 0, last_synced_at: null }, NOW);
    expect(tooltip).toBe('无待传改动 · 尚未完成同步');
  });

  it('pluralises nothing oddly for a single pending op', () => {
    expect(formatPending({ pending_ops: 1 })).toBe('待传 1 条');
  });
});
