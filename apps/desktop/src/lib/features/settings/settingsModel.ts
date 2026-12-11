/**
 * Pure presentation logic for the settings page (N71).
 */
import type { DeviceDto_Serialize } from '../../ipc/bindings';

export type DeviceListState =
  | { kind: 'loading' }
  | { kind: 'signed-out' }
  | { kind: 'no-server' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; devices: DeviceDto_Serialize[] };

export function platformLabel(platform: string | null | undefined): string {
  const value = (platform ?? '').trim().toLowerCase();
  switch (value) {
    case 'windows':
    case 'win32':
      return 'Windows';
    case 'macos':
    case 'darwin':
      return 'macOS';
    case 'linux':
      return 'Linux';
    case 'ios':
      return 'iOS';
    case 'android':
      return 'Android';
    case '':
      return '未知平台';
    default:
      return (platform ?? '').trim();
  }
}

export function formatDate(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) return '未知时间';
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    date.getFullYear() +
    '-' +
    pad(date.getMonth() + 1) +
    '-' +
    pad(date.getDate()) +
    ' ' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes())
  );
}

export function formatRelativeTime(
  unixSeconds: number | null | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string | null {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds)) return null;
  const delta = Math.max(0, Math.floor(nowSeconds - unixSeconds));
  if (delta < 60) return '刚刚';
  const minutes = Math.floor(delta / 60);
  if (minutes < 60) return minutes + ' 分钟前';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + ' 小时前';
  const days = Math.floor(hours / 24);
  if (days < 30) return days + ' 天前';
  return formatDate(unixSeconds);
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  if (ms >= 1000) {
    const seconds = ms / 1000;
    return Number.isInteger(seconds) ? seconds + ' 秒' : seconds.toFixed(1) + ' 秒';
  }
  return Math.round(ms) + ' 毫秒';
}

/**
 * Decide what the device section shows.
 *
 * The contract calls out three distinct failures, and none of them may look
 * like an empty list:
 * - not signed in: explain that devices appear after signing in;
 * - signed in without a server address: explain that a server must be set;
 * - a failed request: show the network message and a retry action.
 */
export function deviceListState(input: {
  loading: boolean;
  account: { signed_in: boolean; server_url?: string | null } | null;
  error: string | null;
  devices: DeviceDto_Serialize[] | null;
}): DeviceListState {
  if (input.loading) return { kind: 'loading' };
  if (!input.account || !input.account.signed_in) return { kind: 'signed-out' };
  if (!input.account.server_url) return { kind: 'no-server' };
  if (input.error) return { kind: 'error', message: input.error };
  return { kind: 'ready', devices: input.devices ?? [] };
}

export function deviceSubtitle(
  device: DeviceDto_Serialize,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const parts = [platformLabel(device.platform)];
  const active = formatRelativeTime(device.last_active_at, nowSeconds);
  parts.push(active ? '最近活跃 ' + active : '最近活跃时间未知');
  return parts.join(' · ');
}

export function revokeConfirmPrompt(device: DeviceDto_Serialize): string {
  return (
    '确定要让「' +
    (device.name || '这台设备') +
    '」退出登录吗？该设备会立即断开连接，需要重新登录才能继续使用。'
  );
}

export const REVOKE_ALL_PROMPT =
  '确定要让所有设备退出登录吗？包括当前设备在内的全部设备都会立即断开，需要重新登录才能继续使用。';

export function formatBuildTime(unixSeconds: number | null | undefined): string {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds)) return '未知';
  return formatDate(unixSeconds);
}
