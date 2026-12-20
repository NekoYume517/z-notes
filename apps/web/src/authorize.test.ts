import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import Authorize from './Authorize';
import type { Session } from './lib/auth';
import type { DeviceAuthApi, DeviceRequestInfo } from './lib/deviceAuth';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'alice@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

const PENDING: DeviceRequestInfo = {
  state: 'pending',
  user_code: 'ABCD-1234',
  application: 'Z-Notes 桌面客户端',
  expires_in: 600,
  device_name: 'DESKTOP-TEST',
  platform: 'windows',
};

function fakeApi(overrides: Partial<DeviceAuthApi> = {}) {
  const api = {
    request: vi.fn().mockResolvedValue(PENDING),
    approve: vi.fn().mockResolvedValue({ status: 'approved' }),
    ...overrides,
  };
  return api as typeof api & DeviceAuthApi;
}

const mounted: Array<{ destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-theme-preference');
  document.body.innerHTML = '';
});

function mount(props: Parameters<typeof Authorize>[0]) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() => root.render(createElement(Authorize, props)));
  mounted.push({
    destroy: () => {
      root.unmount();
      target.remove();
    },
  });
}

function buttonByText(text: string): HTMLButtonElement {
  const found = Array.from(document.body.querySelectorAll('button')).find(
    button => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

function fillInput(selector: string, value: string): void {
  const input = document.querySelector(selector) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('browser device authorization page', () => {
  it('signs in on the login form, then shows the request and approves it', async () => {
    const api = fakeApi();
    const login = vi.fn().mockResolvedValue(SESSION);
    const register = vi.fn().mockResolvedValue(undefined);
    mount({ api, initialSession: null, code: 'ABCD1234', login, register });

    await vi.waitFor(() => expect(document.body.textContent).toContain('登录 Z-Notes'));
    expect(document.body.textContent).toContain('登录后确认登录到 Z-Notes 桌面端。');
    expect(document.body.textContent).toContain('Z-NOTES · 本地优先的笔记工作区');
    expect(document.querySelector('input[type="password"]')).not.toBeNull();

    // Registration toggle keeps the same form and switches the submit label.
    flushSync(() => buttonByText('还没有账号？注册一个').click());
    expect(document.body.textContent).toContain('创建账号');
    expect(buttonByText('注册并登录')).toBeTruthy();
    flushSync(() => buttonByText('已有账号？直接登录').click());
    expect(buttonByText('登录')).toBeTruthy();

    flushSync(() => {
      fillInput('input[type="email"]', 'alice@example.com');
      fillInput('input[type="password"]', 'secret123');
    });
    flushSync(() => buttonByText('登录').click());
    await vi.waitFor(() => expect(login).toHaveBeenCalled());
    expect(login.mock.calls[0][0]).toBe('alice@example.com');
    expect(login.mock.calls[0][1]).toBe('secret123');

    await vi.waitFor(() => expect(api.request).toHaveBeenCalledWith('ABCD1234'));
    await vi.waitFor(() => expect(document.body.textContent).toContain('确认登录 Z-Notes 桌面端'));
    expect(document.querySelector('[data-testid="authorize-code"]')?.textContent).toBe('ABCD-1234');
    expect(document.body.textContent).toContain('Z-Notes 桌面客户端');
    expect(document.body.textContent).toContain('DESKTOP-TEST · Windows');
    expect(document.body.textContent).toContain('alice@example.com');

    flushSync(() => buttonByText('确认登录').click());
    await vi.waitFor(() => expect(api.approve).toHaveBeenCalledWith('ABCD1234', true));
    await vi.waitFor(() => expect(document.body.textContent).toContain('授权完成，可以返回 Z-Notes 桌面客户端继续。'));
  });

  it('shows the consent step directly for an already signed-in browser session and can cancel', async () => {
    const api = fakeApi();
    mount({ api, initialSession: SESSION, code: 'ABCD-1234' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('确认登录 Z-Notes 桌面端'));
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(document.body.textContent).toContain('alice@example.com');
    flushSync(() => buttonByText('取消').click());
    await vi.waitFor(() => expect(api.approve).toHaveBeenCalledWith('ABCD1234', false));
    await vi.waitFor(() => expect(document.body.textContent).toContain('已取消这次授权，可以返回 Z-Notes 桌面客户端重新登录。'));
  });

  it('reports an already processed request', async () => {
    const api = fakeApi({
      request: vi.fn().mockResolvedValue({ ...PENDING, state: 'approved' }),
    });
    mount({ api, initialSession: SESSION, code: 'ABCD1234' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('这次授权请求已经处理过，可以返回 Z-Notes 桌面客户端。'));
    expect(document.querySelector('[data-testid="authorize-code"]')).toBeNull();
  });

  it('shows the expired message when the request flow is gone', async () => {
    const api = fakeApi({
      request: vi.fn().mockRejectedValue({ code: 'flow_expired', message: '授权已过期' }),
    });
    mount({ api, initialSession: SESSION, code: 'ABCD1234' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('登录请求已过期，请回到 Z-Notes 重新发起登录。'));
  });

  it('rejects a malformed authorization link without calling the server', async () => {
    const api = fakeApi();
    mount({ api, initialSession: SESSION, code: 'bad' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('授权链接无效，请回到 Z-Notes 桌面客户端重新登录。'));
    expect(api.request).not.toHaveBeenCalled();
  });

  it('reports expiry when approving fails with flow_expired', async () => {
    const api = fakeApi({
      approve: vi.fn().mockRejectedValue({ code: 'flow_expired', message: '授权已过期' }),
    });
    mount({ api, initialSession: SESSION, code: 'ABCD1234' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('确认登录 Z-Notes 桌面端'));
    flushSync(() => buttonByText('确认登录').click());
    await vi.waitFor(() => expect(document.body.textContent).toContain('登录请求已过期，请回到 Z-Notes 重新发起登录。'));
  });

  it('returns to the login form when the session is rejected while reading the request', async () => {
    const api = fakeApi({
      request: vi.fn().mockRejectedValue({ code: 'UNAUTHORIZED', message: '登录已过期' }),
    });
    mount({ api, initialSession: SESSION, code: 'ABCD1234' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('登录状态已失效，请重新登录后继续确认。'));
    expect(document.querySelector('input[type="email"]')).not.toBeNull();
  });

  it('registers then continues to the consent step', async () => {
    const api = fakeApi();
    const login = vi.fn().mockResolvedValue(SESSION);
    const register = vi.fn().mockResolvedValue(undefined);
    mount({ api, initialSession: null, code: 'ABCD1234', login, register });
    await vi.waitFor(() => expect(document.body.textContent).toContain('登录 Z-Notes'));
    flushSync(() => buttonByText('还没有账号？注册一个').click());
    flushSync(() => {
      fillInput('input[type="email"]', 'new@example.com');
      fillInput('input[type="password"]', 'correct horse battery');
    });
    flushSync(() => buttonByText('注册并登录').click());
    await vi.waitFor(() => expect(register).toHaveBeenCalledWith('new@example.com', 'correct horse battery', expect.anything()));
    await vi.waitFor(() => expect(login).toHaveBeenCalled());
    await vi.waitFor(() => expect(document.body.textContent).toContain('确认登录 Z-Notes 桌面端'));
  });

  it('maps registration errors to readable Chinese messages', async () => {
    const api = fakeApi();
    const login = vi.fn();
    const register = vi.fn().mockRejectedValue({ code: 'email_taken', message: 'taken' });
    mount({ api, initialSession: null, code: 'ABCD1234', login, register });
    await vi.waitFor(() => expect(document.body.textContent).toContain('登录 Z-Notes'));
    flushSync(() => buttonByText('还没有账号？注册一个').click());
    flushSync(() => {
      fillInput('input[type="email"]', 'taken@example.com');
      fillInput('input[type="password"]', 'correct horse battery');
    });
    flushSync(() => buttonByText('注册并登录').click());
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toBe('这个邮箱已经注册过，请直接登录'));
    expect(login).not.toHaveBeenCalled();
  });

  it('switches the appearance theme from the top-right toggle', async () => {
    const api = fakeApi();
    mount({ api, initialSession: SESSION, code: 'ABCD1234' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('确认登录 Z-Notes 桌面端'));
    flushSync(() => (document.querySelector('button[aria-label="深色"]') as HTMLButtonElement).click());
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(localStorage.getItem('znotes.theme')).toBe('dark');
  });
});
