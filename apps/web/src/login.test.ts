import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import Login from './Login';
import { clearSession } from './lib/auth';

const mounted: Array<{ destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.unstubAllGlobals();
  clearSession();
  localStorage.clear();
  document.body.innerHTML = '';
});

function mountLogin(serverUrl: string, onlogin: (session: unknown) => void) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() => root.render(createElement(Login, { serverUrl, onlogin })));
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

describe('web login page', () => {
  it('renders the Z-Notes split brand shell with the login/register form', () => {
    mountLogin('http://127.0.0.1:8787', vi.fn());
    const text = document.body.textContent ?? '';
    expect(text).toContain('Z-NOTES · 本地优先的笔记工作区');
    expect(text).toContain('笔记有序，');
    expect(text).toContain('思考有着落。');
    expect(text).toContain('登录 Z-Notes');
    expect(text).toContain('在浏览器和桌面端同步笔记。');
    expect(document.querySelector('input[type="email"]')).not.toBeNull();
    expect(document.querySelector('input[type="password"]')).not.toBeNull();
    for (const forbidden of ['文件箱', 'JIAOJIANBOX', '通知有序', '待办有着落']) {
      expect(text).not.toContain(forbidden);
    }
    flushSync(() => buttonByText('还没有账号？注册一个').click());
    expect(document.body.textContent).toContain('创建账号');
    expect(buttonByText('注册并登录')).toBeTruthy();
  });

  it('logs in with the email/password form and hands the session to onlogin', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          access_token: 'za1.a.b',
          refresh_token: 'zr1.c.d',
          token_type: 'Bearer',
          expires_in: 900,
          user_id: 'user-1',
          device_id: 'web-device',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const onlogin = vi.fn();
    mountLogin('http://127.0.0.1:8787', onlogin);
    flushSync(() => {
      fillInput('input[type="email"]', 'alice@example.com');
      fillInput('input[type="password"]', 'correct horse battery');
    });
    flushSync(() => buttonByText('登录').click());
    await vi.waitFor(() => expect(onlogin).toHaveBeenCalledTimes(1));
    const session = onlogin.mock.calls[0][0] as { email: string; access: string; serverUrl: string };
    expect(session.email).toBe('alice@example.com');
    expect(session.access).toBe('za1.a.b');
    expect(session.serverUrl).toBe('http://127.0.0.1:8787');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8787/api/auth/login',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('shows a readable error when the credentials are rejected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: 'invalid_credentials', message: 'bad' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const onlogin = vi.fn();
    mountLogin('http://127.0.0.1:8787', onlogin);
    flushSync(() => {
      fillInput('input[type="email"]', 'alice@example.com');
      fillInput('input[type="password"]', 'wrong password');
    });
    flushSync(() => buttonByText('登录').click());
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toBe('邮箱或密码不正确'));
    expect(onlogin).not.toHaveBeenCalled();
  });
});
