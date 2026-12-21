import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import SetupGate from './SetupGate';
import type { SetupApi } from '../lib/adminApi';
import type { Session } from '../lib/auth';

const mounted: Array<{ destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = '';
});

function mount(props: Parameters<typeof SetupGate>[0]) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() => root.render(createElement(SetupGate, props)));
  mounted.push({
    destroy: () => {
      root.unmount();
      target.remove();
    },
  });
}

function fill(ariaLabel: string, value: string): void {
  const input = document.querySelector(`input[aria-label="${ariaLabel}"]`) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function buttonByText(text: string): HTMLButtonElement {
  const found = Array.from(document.body.querySelectorAll('button')).find(
    button => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

function fakeSetupApi(overrides: Partial<SetupApi> = {}) {
  const api = {
    status: vi.fn().mockResolvedValue({ needsSetup: false, supported: true }),
    complete: vi.fn().mockResolvedValue(undefined),
    testSmtp: vi.fn().mockResolvedValue({ ok: true, message: 'sent' }),
    ...overrides,
  };
  return api as typeof api & SetupApi;
}

describe('first-deployment setup gate', () => {
  it('renders children when the server is already initialised', async () => {
    const api = fakeSetupApi();
    mount({
      setupApi: api,
      onSetupComplete: vi.fn(),
      children: createElement('div', { 'data-testid': 'workspace' }, '工作区内容'),
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="workspace"]')).not.toBeNull(),
    );
    expect(api.status).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="setup-wizard"]')).toBeNull();
  });

  it('shows the lazy setup wizard when needs_setup is true and completes into a session', async () => {
    const api = fakeSetupApi({
      status: vi.fn().mockResolvedValue({ needsSetup: true, supported: true }),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/auth/login')) {
          return new Response(
            JSON.stringify({
              access_token: 'za1.access',
              refresh_token: 'zr1.refresh',
              user_id: 'u1',
              device_id: 'web-device',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      }),
    );
    const onSetupComplete = vi.fn<(session: Session) => void>();
    mount({
      setupApi: api,
      onSetupComplete,
      children: createElement('div', { 'data-testid': 'workspace' }, '工作区内容'),
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="setup-wizard"]')).not.toBeNull(),
    );
    expect(document.querySelector('[data-testid="workspace"]')).toBeNull();

    flushSync(() => {
      fill('管理员邮箱', 'admin@example.com');
      fill('密码', 'supersecret');
      fill('确认密码', 'supersecret');
    });
    flushSync(() => buttonByText('下一步').click());
    flushSync(() => buttonByText('下一步').click());
    flushSync(() => buttonByText('完成设置并进入管理后台').click());
    await vi.waitFor(() => expect(onSetupComplete).toHaveBeenCalledTimes(1));
    expect(onSetupComplete.mock.calls[0][0]).toMatchObject({
      access: 'za1.access',
      email: 'admin@example.com',
    });
    expect(api.complete).toHaveBeenCalledTimes(1);
  });

  it('shows a retry screen when the status check fails', async () => {
    const status = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('无法连接服务器，请检查网络'), { code: 'network_error' }))
      .mockResolvedValue({ needsSetup: false, supported: true });
    const api = fakeSetupApi({ status });
    mount({
      setupApi: api,
      onSetupComplete: vi.fn(),
      children: createElement('div', { 'data-testid': 'workspace' }, '工作区内容'),
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain('无法连接服务器'));
    expect(document.body.textContent).toContain('无法连接服务器，请检查网络');
    flushSync(() => buttonByText('重试').click());
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="workspace"]')).not.toBeNull(),
    );
    expect(status).toHaveBeenCalledTimes(2);
  });
  it('loads shared admin component styles for the gate buttons and spinner', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/admin/SetupGate.tsx'), 'utf8');
    const adminIndex = source.indexOf("import './admin.css';");
    const gateIndex = source.indexOf("import './setup-gate.css';");
    expect(adminIndex).toBeGreaterThanOrEqual(0);
    expect(gateIndex).toBeGreaterThan(adminIndex);
  });
});
