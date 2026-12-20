/**
 * First-launch login gate decision and its persisted "offline" choice.
 *
 * The gate is shown only for a brand-new desktop user: the vault opened, the
 * account is not signed in, the local profile has never stored a server
 * address (so a signed-out previous account does not trigger it), and the
 * user has not chosen "不连接服务器，离线使用" before.
 */

export const LOGIN_GATE_OFFLINE_KEY = 'znotes.loginGate.offline';

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function readLoginGateOffline(storage: StorageLike | null = defaultStorage()): boolean {
  try {
    return storage?.getItem(LOGIN_GATE_OFFLINE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeLoginGateOffline(storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.setItem(LOGIN_GATE_OFFLINE_KEY, '1');
  } catch {
    // Storage unavailable: the choice applies for this session only.
  }
}

export function clearLoginGateOffline(storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.removeItem(LOGIN_GATE_OFFLINE_KEY);
  } catch {
    // Ignore.
  }
}

export interface LoginGateAccountSnapshot {
  signed_in?: boolean;
  server_url?: string | null;
}

/** Whether the login gate should cover the workspace for this snapshot. */
export function shouldShowLoginGate(
  info: LoginGateAccountSnapshot | null | undefined,
  offline: boolean,
): boolean {
  if (offline || !info) return false;
  if (info.signed_in) return false;
  return (info.server_url ?? '').trim() === '';
}
