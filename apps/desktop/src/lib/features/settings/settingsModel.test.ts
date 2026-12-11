import { describe, expect, it } from 'vitest';

import type { DeviceDto_Serialize } from '../../ipc/bindings';
import {
  REVOKE_ALL_PROMPT,
  deviceListState,
  deviceSubtitle,
  formatBuildTime,
  formatDurationMs,
  formatRelativeTime,
  platformLabel,
  revokeConfirmPrompt,
} from './settingsModel';

function device(partial: Partial<DeviceDto_Serialize> = {}): DeviceDto_Serialize {
  return {
    device_id: 'device-a',
    name: '台式机',
    platform: 'windows',
    ip_digest: null,
    created_at: 1_700_000_000,
    last_active_at: 1_700_000_000,
    current: false,
    ...partial,
  };
}

describe('platformLabel', () => {
  it('maps known platforms and keeps unknown labels', () => {
    expect(platformLabel('windows')).toBe('Windows');
    expect(platformLabel('macos')).toBe('macOS');
    expect(platformLabel('linux')).toBe('Linux');
    expect(platformLabel('plan9')).toBe('plan9');
    expect(platformLabel(null)).toBe('未知平台');
  });
});

describe('formatRelativeTime', () => {
  const now = 1_700_000_000;
  it('renders just-now, minutes, hours and days', () => {
    expect(formatRelativeTime(now - 10, now)).toBe('刚刚');
    expect(formatRelativeTime(now - 120, now)).toBe('2 分钟前');
    expect(formatRelativeTime(now - 7200, now)).toBe('2 小时前');
    expect(formatRelativeTime(now - 3 * 86400, now)).toBe('3 天前');
  });

  it('returns null for an unknown timestamp', () => {
    expect(formatRelativeTime(null, now)).toBeNull();
    expect(formatRelativeTime(Number.NaN, now)).toBeNull();
  });
});

describe('formatDurationMs', () => {
  it('shows milliseconds below a second and seconds above', () => {
    expect(formatDurationMs(500)).toBe('500 毫秒');
    expect(formatDurationMs(5000)).toBe('5 秒');
    expect(formatDurationMs(1500)).toBe('1.5 秒');
  });
});

describe('deviceListState', () => {
  const signedIn = { signed_in: true, server_url: 'ws://127.0.0.1:8787' };

  it('distinguishes loading, signed out, no server and network error', () => {
    expect(
      deviceListState({ loading: true, account: signedIn, error: null, devices: null }).kind,
    ).toBe('loading');
    expect(
      deviceListState({ loading: false, account: null, error: null, devices: null }).kind,
    ).toBe('signed-out');
    expect(
      deviceListState({
        loading: false,
        account: { signed_in: true, server_url: null },
        error: null,
        devices: null,
      }).kind,
    ).toBe('no-server');
    expect(
      deviceListState({
        loading: false,
        account: signedIn,
        error: '无法连接服务器',
        devices: null,
      }).kind,
    ).toBe('error');
  });

  it('is ready with the server rows, including an empty server list', () => {
    const rows = [device()];
    expect(
      deviceListState({ loading: false, account: signedIn, error: null, devices: rows }),
    ).toEqual({ kind: 'ready', devices: rows });
    expect(
      deviceListState({ loading: false, account: signedIn, error: null, devices: [] }),
    ).toEqual({ kind: 'ready', devices: [] });
  });
});

describe('device copy', () => {
  it('includes platform and relative activity', () => {
    const text = deviceSubtitle(device({ last_active_at: 1_700_000_000 }), 1_700_000_060);
    expect(text).toContain('Windows');
    expect(text).toContain('1 分钟前');
  });

  it('names the device in the revoke confirmation', () => {
    expect(revokeConfirmPrompt(device({ name: '笔记本' }))).toContain('笔记本');
    expect(REVOKE_ALL_PROMPT).toContain('所有设备');
  });

  it('formats a missing build time honestly', () => {
    expect(formatBuildTime(null)).toBe('未知');
    expect(formatBuildTime(1_700_000_000)).toMatch(/^\d{4}-\d{2}-\d{2} /);
  });
});
