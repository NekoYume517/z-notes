import { describe, expect, it, vi } from 'vitest';
import { AccountSync } from './accountSync';
import { initialSyncStatus } from './syncStatus';

const identity = { server_url: 'ws://localhost:8787', token: 'access-1', role: 'write' as const, display_name: 'alice@example.com' };
function setup() {
  const api = { connect: vi.fn().mockResolvedValue({ ...initialSyncStatus(), phase: 'idle' }), disconnect: vi.fn().mockResolvedValue(initialSyncStatus()) };
  const resolve = vi.fn().mockResolvedValue(identity);
  const changed = vi.fn();
  return { api, resolve, changed, session: new AccountSync(changed, api, resolve) };
}
describe('account sync lifecycle', () => {
  it('connects from saved identity after login without token input', async () => {
    const { session, api, changed } = setup();
    await session.signedIn();
    expect(api.connect).toHaveBeenCalledWith(identity.server_url, identity.token);
    expect(changed).toHaveBeenCalledWith(identity, null);
  });
  it('disconnects on logout and prevents periodic checks from reconnecting', async () => {
    const { session, api, changed } = setup();
    await session.signedIn();
    await session.signOut();
    await session.refresh();
    expect(api.disconnect).toHaveBeenCalledOnce();
    expect(api.connect).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenLastCalledWith(null, null);
  });
  it('reconnects with refreshed identity and keeps the account online', async () => {
    const { session, api, resolve, changed } = setup();
    await session.signedIn();
    const renewed = { ...identity, token: 'access-2' };
    resolve.mockResolvedValue(renewed);
    await session.refresh();
    await session.refresh();
    expect(api.connect).toHaveBeenCalledTimes(2);
    expect(api.connect).toHaveBeenLastCalledWith(identity.server_url, renewed.token);
    expect(api.disconnect).not.toHaveBeenCalled();
    expect(changed).toHaveBeenLastCalledWith(renewed, null);
  });
  it('clears the account and disconnects after a rejected refresh', async () => {
    const { session, api, resolve, changed } = setup();
    await session.signedIn();
    resolve.mockRejectedValue(new Error('登录已失效，请重新登录'));
    await session.refresh();
    expect(api.disconnect).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenLastCalledWith(null, '登录已失效，请重新登录');
  });
  it('keeps identity on transient refresh failure and retries', async () => {
    const { session, api, resolve, changed } = setup();
    await session.signedIn();
    resolve.mockRejectedValueOnce(new Error('暂时无法续期登录，将自动重试'));
    await session.refresh();
    expect(changed).toHaveBeenLastCalledWith(identity, '暂时无法续期登录，将自动重试');
    await session.refresh();
    expect(api.disconnect).not.toHaveBeenCalled();
  });
});
