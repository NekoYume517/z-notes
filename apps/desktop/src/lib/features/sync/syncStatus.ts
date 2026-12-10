/**
 * Presentation rules for the sync status widget (N30).
 *
 * Kept free of Svelte and Tauri so the five phases, their labels/tones and the
 * tooltip wording are unit-tested without a WebView. `SyncStatus.svelte` is a
 * thin binding over this module.
 *
 * The five phases must stay visibly distinct even for a colour-blind user:
 * each one gets a unique label, a unique icon shape *and* its own tone, never
 * only a colour change.
 */

import type { SyncPhaseDto, SyncStatusDto } from '../../ipc/bindings';

/** Visual family of a phase; drives the widget's colour accents. */
export type SyncTone = 'ok' | 'busy' | 'offline' | 'danger';

/** Icon shape drawn next to the label. */
export type SyncIcon = 'check' | 'spinner' | 'arrows' | 'cloud-off' | 'alert';

/** Everything the widget needs to render one phase. */
export interface SyncPresentation {
  phase: SyncPhaseDto;
  /** Short Chinese label shown in the status bar. */
  label: string;
  tone: SyncTone;
  icon: SyncIcon;
  /** Whether clicking the widget / the retry button should ask for a retry. */
  retryable: boolean;
  /** One-line actionable guidance, shown for offline/error. */
  hint: string | null;
}

const PRESENTATIONS: Record<SyncPhaseDto, SyncPresentation> = {
  idle: {
    phase: 'idle',
    label: '已同步',
    tone: 'ok',
    icon: 'check',
    retryable: false,
    hint: null,
  },
  connecting: {
    phase: 'connecting',
    label: '连接中',
    tone: 'busy',
    icon: 'spinner',
    retryable: false,
    hint: null,
  },
  syncing: {
    phase: 'syncing',
    label: '同步中',
    tone: 'busy',
    icon: 'arrows',
    retryable: false,
    hint: null,
  },
  offline: {
    phase: 'offline',
    label: '离线',
    tone: 'offline',
    icon: 'cloud-off',
    retryable: true,
    hint: '无法连接服务器；改动会保存在本地，连接恢复后按顺序补传。',
  },
  error: {
    phase: 'error',
    label: '同步出错',
    tone: 'danger',
    icon: 'alert',
    retryable: true,
    hint: '点击重试；若持续失败，请检查服务器地址与访问令牌。',
  },
};

/** Presentation for `status`, falling back to `offline` for an unknown phase. */
export function describeSync(status: Pick<SyncStatusDto, 'phase'>): SyncPresentation {
  return PRESENTATIONS[status.phase] ?? PRESENTATIONS.offline;
}

/** The widget's state before the first `sync_status` call returns. */
export function initialSyncStatus(): SyncStatusDto {
  return {
    phase: 'offline',
    pending_ops: 0,
    pending_segments: 0,
    last_synced_at: null,
    last_error: null,
    server_url: null,
    consecutive_failures: 0,
    retry_at: null,
  };
}

/**
 * Human relative time for a Unix-seconds timestamp.
 *
 * Boundaries: < 1 minute → 刚刚, < 1 hour → N 分钟前, < 24 h → N 小时前,
 * < 48 h → 昨天, otherwise a local `YYYY-MM-DD`. A missing timestamp means the
 * client has never completed a sync. Future timestamps (clock skew) clamp to
 * 刚刚 rather than showing a negative interval.
 */
export function formatRelativeTime(
  epochSeconds: number | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (epochSeconds === null || epochSeconds === undefined) {
    return '尚未同步';
  }
  const deltaMs = nowMs - epochSeconds * 1000;
  if (!Number.isFinite(deltaMs) || deltaMs < 60_000) {
    return '刚刚';
  }
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 60) {
    return `${minutes} 分钟前`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours} 小时前`;
  }
  if (hours < 48) {
    return '昨天';
  }
  return formatDate(new Date(epochSeconds * 1000));
}

/** Local calendar date, zero-padded (`YYYY-MM-DD`). */
export function formatDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** "待传 3 条" / "无待传改动". */
export function formatPending(status: Pick<SyncStatusDto, 'pending_ops'>): string {
  const count = status.pending_ops;
  return count > 0 ? `待传 ${count} 条` : '无待传改动';
}

/**
 * Hover/focus tooltip: pending work plus when the last successful sync was.
 *
 * Example: `待传 2 条 · 上次同步：3 分钟前`.
 */
export function formatSyncTooltip(
  status: Pick<SyncStatusDto, 'pending_ops' | 'last_synced_at'>,
  nowMs: number = Date.now(),
): string {
  const last =
    status.last_synced_at === null
      ? '尚未完成同步'
      : `上次同步：${formatRelativeTime(status.last_synced_at, nowMs)}`;
  return `${formatPending(status)} · ${last}`;
}

/** Whether the widget should offer a manual retry right now. */
export function shouldRetry(status: Pick<SyncStatusDto, 'phase'>): boolean {
  return describeSync(status).retryable;
}

/** Whether the icon should animate (handshake in flight). */
export function isSpinning(status: Pick<SyncStatusDto, 'phase'>): boolean {
  return status.phase === 'connecting';
}
