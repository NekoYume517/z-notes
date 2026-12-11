import { afterEach, expect, it, vi } from 'vitest';
vi.mock('svelte', async () => {
  // @ts-expect-error client runtime for mounting
  return await import('../../../../node_modules/svelte/src/index-client.js');
});
vi.mock('svelte/internal/init-operations', async () => {
  // @ts-expect-error client runtime for mounting
  return await import('../../../../node_modules/svelte/src/internal/init-operations.js');
});
// @ts-expect-error client runtime for mounting
import { flushSync, mount, unmount } from '../../../../node_modules/svelte/src/index-client.js';
import SyncStatus from './SyncStatus.svelte';
import { initialSyncStatus } from './syncStatus';
const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach((fn) => fn()));
async function render(accountName: string | null, phase = 'idle') {
  const target = document.createElement('div');
  document.body.append(target);
  const onopen = vi.fn();
  const api = { status: vi.fn().mockResolvedValue({ ...initialSyncStatus(), phase }), now: vi.fn() };
  const component = mount(SyncStatus as never, { target, props: { api, accountName, onopen, live: false } as never });
  cleanup.push(() => { unmount(component); target.remove(); });
  flushSync();
  await new Promise((resolve) => setTimeout(resolve, 20));
  flushSync();
  return { target, onopen, api };
}
it('shows the account and synced status and opens settings', async () => {
  const { target, onopen, api } = await render('alice@example.com');
  expect(target.textContent).toContain('alice@example.com');
  expect(target.textContent).toContain('已同步');
  target.querySelector('button')!.click();
  expect(onopen).toHaveBeenCalledOnce();
  expect(api.now).not.toHaveBeenCalled();
  expect(target.querySelector('input')).toBeNull();
});
it('shows signed-out status', async () => {
  const { target } = await render(null, 'offline');
  expect(target.textContent).toContain('未登录');
  expect(target.textContent).not.toContain('访问令牌');
});
it('shows reconnecting and offline states', async () => {
  const reconnecting = await render('alice@example.com', 'connecting');
  expect(reconnecting.target.textContent).toContain('重连中');
  const offline = await render('alice@example.com', 'offline');
  expect(offline.target.textContent).toContain('离线');
});
