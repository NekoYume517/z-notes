/**
 * Pure logic for the GitHub release updater: version comparison, check
 * cadence, dismissed-version bookkeeping, progress formatting and status
 * copy. No Tauri or DOM APIs here so it can be unit-tested directly.
 */
import {
  DEFAULT_UPDATE_INTERVAL_HOURS,
  UPDATE_INTERVAL_OPTIONS,
  normalizeUpdateIntervalHours,
} from '../../stores/settings';
import type { UpdateInfoDto_Serialize } from '../../ipc/bindings';

export { DEFAULT_UPDATE_INTERVAL_HOURS, UPDATE_INTERVAL_OPTIONS, normalizeUpdateIntervalHours };

/** Public releases page opened from the settings page / prompt. */
export const UPDATE_RELEASES_URL = 'https://github.com/NekoYume517/z-notes/releases';
/** localStorage key remembering the version the user chose to skip. */
export const DISMISSED_VERSION_KEY = 'znotes.update.dismissedVersion';
/** localStorage key remembering when the last check ran (epoch ms). */
export const LAST_CHECKED_KEY = 'znotes.update.lastCheckedAt';
/** How often the scheduler re-evaluates whether a check is due. */
export const UPDATE_TICK_MS = 60_000;

export type UpdateCheckPhase = 'idle' | 'checking' | 'latest' | 'available' | 'error';
export type UpdateInstallPhase = 'idle' | 'downloading' | 'downloaded' | 'installing' | 'started' | 'error';

export interface UpdateProgress {
  downloaded: number;
  total: number | null;
  percent: number | null;
}

export interface UpdateStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** True inside the Tauri desktop shell (browser builds have no updater). */
export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== undefined
  );
}

/* -------------------------------------------------------------------------- */
/* Versions                                                                    */
/* -------------------------------------------------------------------------- */

/** Strip a leading `v`/`V` and surrounding whitespace. */
export function normalizeVersion(version: string): string {
  const trimmed = String(version ?? '').trim();
  return /^[vV]/.test(trimmed) ? trimmed.slice(1) : trimmed;
}

/** Display form of a version: always prefixed with `v`. */
export function displayVersion(version: string | null | undefined): string {
  const normalized = normalizeVersion(version ?? '');
  return normalized ? `v${normalized}` : '';
}

/** Parse `x.y.z` (also `x.y`, `x`, `v` prefix, `-pre` suffix) into numbers. */
export function parseVersionParts(version: string): number[] | null {
  const normalized = normalizeVersion(version);
  if (!normalized) return null;
  const core = normalized.split('+')[0].split('-')[0];
  if (!core) return null;
  const parts = core.split('.');
  if (parts.length > 4) return null;
  const numbers = [0, 0, 0];
  for (let index = 0; index < Math.min(parts.length, 3); index += 1) {
    if (!/^\d+$/.test(parts[index])) return null;
    numbers[index] = Number(parts[index]);
  }
  return numbers;
}

function prereleaseOf(version: string): string | null {
  const normalized = normalizeVersion(version).split('+')[0];
  const dash = normalized.indexOf('-');
  if (dash < 0) return null;
  const pre = normalized.slice(dash + 1).trim();
  return pre ? pre : null;
}

/** Compare two versions: >0 when a is newer, <0 when older, 0 when equal. */
export function compareVersions(a: string, b: string): number {
  const left = parseVersionParts(a);
  const right = parseVersionParts(b);
  if (!left || !right) {
    return normalizeVersion(a).localeCompare(normalizeVersion(b));
  }
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  }
  const leftPre = prereleaseOf(a);
  const rightPre = prereleaseOf(b);
  if (leftPre === rightPre) return 0;
  if (leftPre === null) return 1;
  if (rightPre === null) return -1;
  return leftPre.localeCompare(rightPre);
}

/** Whether `latest` is strictly newer than `current`. */
export function isNewerVersion(latest: string, current: string): boolean {
  if (!parseVersionParts(latest)) return false;
  return compareVersions(latest, current) > 0;
}

/* -------------------------------------------------------------------------- */
/* Check cadence + persistence                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Whether an automatic check is due. A missing/invalid timestamp is always
 * due; a timestamp in the future (clock moved back) is also due once so the
 * schedule re-anchors instead of stalling.
 */
export function isUpdateCheckDue(
  lastCheckedAt: number | null | undefined,
  intervalHours: number,
  now: number,
): boolean {
  if (typeof lastCheckedAt !== 'number' || !Number.isFinite(lastCheckedAt) || lastCheckedAt <= 0) {
    return true;
  }
  if (lastCheckedAt > now) return true;
  const hours = normalizeUpdateIntervalHours(intervalHours);
  return now - lastCheckedAt >= hours * 60 * 60 * 1000;
}

function safeStorage(storage?: UpdateStorage | null): UpdateStorage | null {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readDismissedVersion(storage?: UpdateStorage | null): string {
  const store = safeStorage(storage);
  if (!store) return '';
  try {
    return normalizeVersion(store.getItem(DISMISSED_VERSION_KEY) ?? '');
  } catch {
    return '';
  }
}

export function writeDismissedVersion(version: string, storage?: UpdateStorage | null): void {
  const store = safeStorage(storage);
  if (!store) return;
  try {
    const normalized = normalizeVersion(version);
    if (normalized) store.setItem(DISMISSED_VERSION_KEY, normalized);
    else store.removeItem?.(DISMISSED_VERSION_KEY);
  } catch {
    // Storage unavailable; the in-memory state still applies for this session.
  }
}

export function readLastCheckedAt(storage?: UpdateStorage | null): number | null {
  const store = safeStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(LAST_CHECKED_KEY);
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export function writeLastCheckedAt(timestampMs: number, storage?: UpdateStorage | null): void {
  const store = safeStorage(storage);
  if (!store) return;
  try {
    if (Number.isFinite(timestampMs) && timestampMs > 0) {
      store.setItem(LAST_CHECKED_KEY, String(Math.round(timestampMs)));
    } else {
      store.removeItem?.(LAST_CHECKED_KEY);
    }
  } catch {
    // Ignore storage failures.
  }
}

/** Whether a background check should show the update prompt automatically. */
export function shouldAutoPrompt(
  info: Pick<UpdateInfoDto_Serialize, 'has_update' | 'latest_version'> | null | undefined,
  dismissedVersion: string,
): boolean {
  if (!info?.has_update) return false;
  return normalizeVersion(info.latest_version) !== normalizeVersion(dismissedVersion);
}

/* -------------------------------------------------------------------------- */
/* Formatting + copy                                                           */
/* -------------------------------------------------------------------------- */

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/** Download percentage (0–100, integer) or null when the total is unknown. */
export function progressPercent(downloaded: number, total: number | null | undefined): number | null {
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return null;
  const value = Math.max(0, Math.min(100, (downloaded / total) * 100));
  return Math.round(value);
}

export function updateIntervalLabel(hours: number): string {
  const normalized = normalizeUpdateIntervalHours(hours);
  return normalized === 1 ? '每小时' : `每 ${normalized} 小时`;
}

/** Short human description of a check timestamp (epoch ms). */
export function formatCheckedAt(timestampMs: number | null | undefined, now = Date.now()): string {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return '尚未检查';
  }
  const diff = Math.max(0, now - timestampMs);
  const minute = 60_000;
  const hour = 60 * minute;
  if (diff < minute) return '刚刚';
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < 24 * hour) return `${Math.floor(diff / hour)} 小时前`;
  const date = new Date(timestampMs);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** Format the release publish date (`2026-12-20T10:00:00Z` → `2026-12-20`). */
export function formatReleaseDate(publishedAt: string | null | undefined): string {
  if (!publishedAt) return '';
  const trimmed = publishedAt.trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (match) return match[1];
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function assetKindLabel(kind: string | null | undefined): string {
  if (kind === 'installer') return '安装包';
  if (kind === 'portable') return '便携版';
  return '更新文件';
}

/** One-line summary of a check result for the settings page footer. */
export function updateStatusText(
  phase: UpdateCheckPhase,
  info: Pick<UpdateInfoDto_Serialize, 'current_version' | 'latest_version' | 'has_update'> | null,
  error: string,
): string {
  if (phase === 'checking') return '正在检查更新…';
  if (phase === 'error') return error || '检查更新失败';
  if (phase === 'available' && info?.has_update) return `发现新版本 ${displayVersion(info.latest_version)}`;
  if (phase === 'latest') return `已是最新版本 ${displayVersion(info?.current_version ?? '')}`;
  if (info) {
    return info.has_update
      ? `发现新版本 ${displayVersion(info.latest_version)}`
      : `已是最新版本 ${displayVersion(info.current_version)}`;
  }
  return '';
}

/** Plain-text excerpt of Markdown release notes for compact previews. */
export function summarizeReleaseNotes(notes: string | null | undefined, maxLength = 160): string {
  const text = String(notes ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

export function describeUpdateError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error ?? '未知错误');
}
