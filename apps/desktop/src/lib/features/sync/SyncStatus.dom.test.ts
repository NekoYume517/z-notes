import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import SyncSettings from './SyncSettings';
import { initialSyncStatus } from './syncStatus';
const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach(fn => fn()));

async function render(accountName: string | null, phase = 'idle', server_url: string | null = null) {
  const target = document.createElement('div');
  document.body.append(target);
  const api = {
    status: vi.fn().mockResolvedValue({ ...initialSyncStatus(), phase, server_url }),
    now: vi.fn().mockResolvedValue({ ...initialSyncStatus(), phase: 'idle' }),
    connect: vi.fn(), disconnect: vi.fn(),
  };
  const root = createRoot(target);
  cleanup.push(() => { root.unmount(); target.remove(); });
  flushSync(() => root.render(createElement(SyncSettings, { api, accountName, live: false })));
  await vi.waitFor(() => expect(target.querySelector('[role=status]')?.getAttribute('data-tone'))
    .toBe(phase === 'idle' ? 'ok' : phase === 'offline' ? 'offline' : 'busy'));
  return { target, api };
}

it('keeps token fields collapsed until advanced connection is opened', async () => {
  const { target, api } = await render('alice@example.com');
  expect(target.textContent).toContain('alice@example.com');
  expect(target.textContent).toContain('已同步');
  expect(target.querySelector('input')).toBeNull();
  flushSync(() => target.querySelector('button')!.click());
  expect(target.querySelector('input[type=password]')).toBeTruthy();
  expect(api.now).not.toHaveBeenCalled();
});

it('shows signed-out status', async () => {
  const { target } = await render(null, 'offline');
  expect(target.textContent).toContain('未登录');
  expect(target.textContent).not.toContain('访问令牌');
});

it('shows reconnecting and retries offline sessions', async () => {
  const reconnecting = await render('alice@example.com', 'connecting');
  expect(reconnecting.target.textContent).toContain('重连中');
  const offline = await render('alice@example.com', 'offline');
  expect(offline.target.textContent).toContain('离线');
  flushSync(() => offline.target.querySelector('button')!.click());
  expect(offline.api.now).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(offline.target.textContent).toContain('已同步'));
});

it('keeps token-only connections visible when no account is signed in', async () => {
  const { target } = await render(null, 'idle', 'wss://example.com');
  expect(target.textContent).toContain('已同步');
  expect(target.textContent).not.toContain('未登录');
});
