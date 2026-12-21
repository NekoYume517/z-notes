import { describe, expect, it } from 'vitest';
import {
  DEFAULT_UPDATE_INTERVAL_HOURS,
  DISMISSED_VERSION_KEY,
  LAST_CHECKED_KEY,
  UPDATE_INTERVAL_OPTIONS,
  assetKindLabel,
  compareVersions,
  describeUpdateError,
  displayVersion,
  formatBytes,
  formatCheckedAt,
  formatReleaseDate,
  isNewerVersion,
  isUpdateCheckDue,
  normalizeUpdateIntervalHours,
  normalizeVersion,
  progressPercent,
  readDismissedVersion,
  readLastCheckedAt,
  shouldAutoPrompt,
  summarizeReleaseNotes,
  updateIntervalLabel,
  updateStatusText,
  writeDismissedVersion,
  writeLastCheckedAt,
  type UpdateStorage,
} from './updateModel';

function memoryStorage(): UpdateStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

const HOUR = 60 * 60 * 1000;

describe('update cadence', () => {
  it('defaults to every 12 hours and only accepts the offered intervals', () => {
    expect(DEFAULT_UPDATE_INTERVAL_HOURS).toBe(12);
    expect(UPDATE_INTERVAL_OPTIONS).toEqual([1, 6, 12, 24]);
    expect(normalizeUpdateIntervalHours(1)).toBe(1);
    expect(normalizeUpdateIntervalHours(6)).toBe(6);
    expect(normalizeUpdateIntervalHours(12)).toBe(12);
    expect(normalizeUpdateIntervalHours(24)).toBe(24);
    expect(normalizeUpdateIntervalHours(2)).toBe(12);
    expect(normalizeUpdateIntervalHours('12')).toBe(12);
    expect(normalizeUpdateIntervalHours(undefined)).toBe(12);
  });

  it('treats a missing or future timestamp as due and waits the full interval otherwise', () => {
    const now = 1_800_000_000_000;
    expect(isUpdateCheckDue(null, 12, now)).toBe(true);
    expect(isUpdateCheckDue(undefined, 12, now)).toBe(true);
    expect(isUpdateCheckDue(0, 12, now)).toBe(true);
    expect(isUpdateCheckDue(now + 5_000, 12, now)).toBe(true);
    expect(isUpdateCheckDue(now - 12 * HOUR + 1, 12, now)).toBe(false);
    expect(isUpdateCheckDue(now - 12 * HOUR, 12, now)).toBe(true);
    expect(isUpdateCheckDue(now - 11 * HOUR, 12, now)).toBe(false);
    expect(isUpdateCheckDue(now - 6 * HOUR, 6, now)).toBe(true);
    expect(isUpdateCheckDue(now - 23 * HOUR, 24, now)).toBe(false);
    expect(isUpdateCheckDue(now - 24 * HOUR, 24, now)).toBe(true);
  });

  it('labels intervals for the settings page', () => {
    expect(updateIntervalLabel(1)).toBe('每小时');
    expect(updateIntervalLabel(6)).toBe('每 6 小时');
    expect(updateIntervalLabel(12)).toBe('每 12 小时');
    expect(updateIntervalLabel(99)).toBe('每 12 小时');
  });
});

describe('versions', () => {
  it('normalizes and displays versions with a v prefix', () => {
    expect(normalizeVersion(' v0.2.0 ')).toBe('0.2.0');
    expect(displayVersion('0.2.0')).toBe('v0.2.0');
    expect(displayVersion('v0.2.0')).toBe('v0.2.0');
    expect(displayVersion('')).toBe('');
  });

  it('compares semantic versions numerically', () => {
    expect(compareVersions('0.2.0', '0.1.0')).toBeGreaterThan(0);
    expect(compareVersions('0.1.0', '0.1.0')).toBe(0);
    expect(compareVersions('0.1.9', '0.1.10')).toBeLessThan(0);
    expect(isNewerVersion('v0.2.0', '0.1.0')).toBe(true);
    expect(isNewerVersion('v0.1.0', '0.1.0')).toBe(false);
    expect(isNewerVersion('0.2.0-beta.1', '0.2.0')).toBe(false);
    expect(isNewerVersion('0.2.0', '0.2.0-rc.1')).toBe(true);
    expect(isNewerVersion('not-a-version', '0.1.0')).toBe(false);
  });
});

describe('dismissed version + last check persistence', () => {
  it('stores the dismissed version and only suppresses auto prompts for that version', () => {
    const storage = memoryStorage();
    expect(readDismissedVersion(storage)).toBe('');
    writeDismissedVersion('v0.2.0', storage);
    expect(storage.data.get(DISMISSED_VERSION_KEY)).toBe('0.2.0');
    expect(readDismissedVersion(storage)).toBe('0.2.0');

    const info = { has_update: true, latest_version: '0.2.0' };
    expect(shouldAutoPrompt(info, '0.2.0')).toBe(false);
    expect(shouldAutoPrompt(info, '0.1.0')).toBe(true);
    expect(shouldAutoPrompt({ has_update: true, latest_version: '0.3.0' }, '0.2.0')).toBe(true);
    expect(shouldAutoPrompt({ has_update: false, latest_version: '0.2.0' }, '')).toBe(false);
    expect(shouldAutoPrompt(null, '')).toBe(false);

    writeDismissedVersion('', storage);
    expect(storage.data.has(DISMISSED_VERSION_KEY)).toBe(false);
  });

  it('persists and reads the last check timestamp', () => {
    const storage = memoryStorage();
    expect(readLastCheckedAt(storage)).toBeNull();
    writeLastCheckedAt(1_700_000_000_000, storage);
    expect(storage.data.get(LAST_CHECKED_KEY)).toBe('1700000000000');
    expect(readLastCheckedAt(storage)).toBe(1_700_000_000_000);
    writeLastCheckedAt(Number.NaN, storage);
    expect(readLastCheckedAt(storage)).toBeNull();
    storage.setItem(LAST_CHECKED_KEY, 'garbage');
    expect(readLastCheckedAt(storage)).toBeNull();
  });
});

describe('formatting + status copy', () => {
  it('formats bytes and download percentages', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1024 * 1024 * 1.5)).toBe('1.5 MB');
    expect(formatBytes(null)).toBe('未知大小');
    expect(progressPercent(50, 200)).toBe(25);
    expect(progressPercent(500, 200)).toBe(100);
    expect(progressPercent(50, null)).toBeNull();
    expect(progressPercent(50, 0)).toBeNull();
  });

  it('formats check times and release dates', () => {
    const now = new Date('2026-12-21T12:00:00Z').getTime();
    expect(formatCheckedAt(null, now)).toBe('尚未检查');
    expect(formatCheckedAt(now - 30_000, now)).toBe('刚刚');
    expect(formatCheckedAt(now - 5 * 60_000, now)).toBe('5 分钟前');
    expect(formatCheckedAt(now - 3 * HOUR, now)).toBe('3 小时前');
    expect(formatCheckedAt(now - 3 * 24 * HOUR, now)).toMatch(/^2026-12-18$/);
    expect(formatReleaseDate('2026-12-20T10:00:00Z')).toBe('2026-12-20');
    expect(formatReleaseDate(null)).toBe('');
  });

  it('builds status text for each check phase', () => {
    const latest = { current_version: '0.1.0', latest_version: '0.1.0', has_update: false };
    const available = { current_version: '0.1.0', latest_version: '0.2.0', has_update: true };
    expect(updateStatusText('checking', null, '')).toBe('正在检查更新…');
    expect(updateStatusText('latest', latest, '')).toBe('已是最新版本 v0.1.0');
    expect(updateStatusText('available', available, '')).toBe('发现新版本 v0.2.0');
    expect(updateStatusText('error', null, '检查更新失败：超时')).toBe('检查更新失败：超时');
    expect(updateStatusText('idle', null, '')).toBe('');
    expect(assetKindLabel('installer')).toBe('安装包');
    expect(assetKindLabel('portable')).toBe('便携版');
    expect(assetKindLabel('other')).toBe('更新文件');
  });

  it('summarizes release notes and describes errors', () => {
    const summary = summarizeReleaseNotes(
      '## 更新内容\n\n- **新增** [自动更新](https://example.com)\n\n```js\nconst x = 1\n```\n',
      40,
    );
    expect(summary).not.toContain('#');
    expect(summary).not.toContain('```');
    expect(summary).toContain('新增');
    expect(summary).toContain('自动更新');
    expect(summary.length).toBeLessThanOrEqual(40);
    expect(describeUpdateError(new Error('boom'))).toBe('boom');
    expect(describeUpdateError('text')).toBe('text');
  });
});
