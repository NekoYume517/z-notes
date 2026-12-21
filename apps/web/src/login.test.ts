import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import Login from './Login';
import AuthForm from './AuthForm';
import { clearSession, type Session } from './lib/auth';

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

describe('registration mode fields', () => {
  const SESSION: Session = {
    access: 'za1.a.b',
    refresh: 'zr1.c.d',
    userId: 'user-1',
    email: 'alice@example.com',
    deviceId: 'web-device',
    serverUrl: 'http://127.0.0.1:8787',
    issuedAt: Date.now(),
  };

  function mountForm(props: Partial<Parameters<typeof AuthForm>[0]> = {}) {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    const onlogin = vi.fn();
    const login = vi.fn().mockResolvedValue(SESSION);
    const register = vi.fn().mockResolvedValue(undefined);
    flushSync(() =>
      root.render(
        createElement(AuthForm, {
          serverUrl: 'http://127.0.0.1:8787',
          onlogin,
          login,
          register,
          ...props,
        }),
      ),
    );
    mounted.push({
      destroy: () => {
        root.unmount();
        target.remove();
      },
    });
    return { onlogin, login, register };
  }

  it('asks for an invite code when the server registers by invite', async () => {
    const { register, onlogin } = mountForm({
      registrationMode: async () => 'invite',
    });
    expect(document.querySelector('input[aria-label="邀请码"]')).toBeNull();
    flushSync(() => buttonByText('还没有账号？注册一个').click());
    await vi.waitFor(() =>
      expect(document.querySelector('input[aria-label="邀请码"]')).not.toBeNull(),
    );
    const invite = document.querySelector('input[aria-label="邀请码"]') as HTMLInputElement;
    expect(invite.placeholder).toBe('请输入管理员提供的邀请码');
    expect(invite.getAttribute('autocomplete')).toBe('off');
    flushSync(() => {
      fillInput('input[type="email"]', 'alice@example.com');
      fillInput('input[type="password"]', 'correct horse battery');
    });
    flushSync(() => buttonByText('注册并登录').click());
    await vi.waitFor(() =>
      expect(document.querySelector('[role="alert"]')?.textContent).toBe('请填写邀请码'),
    );
    expect(register).not.toHaveBeenCalled();
    expect(onlogin).not.toHaveBeenCalled();
    flushSync(() => fillInput('input[aria-label="邀请码"]', ' INVITE-1 '));
    flushSync(() => buttonByText('注册并登录').click());
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
    expect(register).toHaveBeenCalledWith('alice@example.com', 'correct horse battery', {
      serverUrl: 'http://127.0.0.1:8787',
      inviteCode: 'INVITE-1',
    });
    await vi.waitFor(() => expect(onlogin).toHaveBeenCalledTimes(1));
  });

  it('requests an email code and shows cooldown in email_code mode', async () => {
    const requestCode = vi.fn().mockResolvedValue(undefined);
    const { register } = mountForm({
      registrationMode: async () => 'email_code',
      requestCode,
    });
    flushSync(() => buttonByText('还没有账号？注册一个').click());
    await vi.waitFor(() =>
      expect(document.querySelector('input[aria-label="邮箱验证码"]')).not.toBeNull(),
    );
    const codeInput = document.querySelector('input[aria-label="邮箱验证码"]') as HTMLInputElement;
    expect(codeInput.placeholder).toBe('6 位邮箱验证码');
    expect(codeInput.getAttribute('inputmode')).toBe('numeric');
    expect(codeInput.maxLength).toBe(6);
    flushSync(() => fillInput('input[type="email"]', 'alice@example.com'));
    flushSync(() => buttonByText('获取验证码').click());
    await vi.waitFor(() => expect(requestCode).toHaveBeenCalledTimes(1));
    expect(requestCode).toHaveBeenCalledWith('alice@example.com', {
      serverUrl: 'http://127.0.0.1:8787',
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[role="status"]')?.textContent).toBe('验证码已发送，请查收邮箱'),
    );
    const resend = buttonByText('60 秒后重发');
    expect(resend.disabled).toBe(true);
    flushSync(() => {
      fillInput('input[type="password"]', 'correct horse battery');
    });
    flushSync(() => buttonByText('注册并登录').click());
    await vi.waitFor(() =>
      expect(document.querySelector('[role="alert"]')?.textContent).toBe('请填写邮箱验证码'),
    );
    expect(register).not.toHaveBeenCalled();
    flushSync(() => fillInput('input[aria-label="邮箱验证码"]', '123456'));
    flushSync(() => buttonByText('注册并登录').click());
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
    expect(register).toHaveBeenCalledWith('alice@example.com', 'correct horse battery', {
      serverUrl: 'http://127.0.0.1:8787',
      emailCode: '123456',
    });
  });

  it('shows no extra fields in open registration mode', async () => {
    mountForm({ registrationMode: async () => 'open' });
    flushSync(() => buttonByText('还没有账号？注册一个').click());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.querySelector('input[aria-label="邀请码"]')).toBeNull();
    expect(document.querySelector('input[aria-label="邮箱验证码"]')).toBeNull();
    expect(document.body.textContent).not.toContain('获取验证码');
  });

  it('maps server registration errors to readable messages', async () => {
    const { register } = mountForm({
      registrationMode: async () => 'invite',
    });
    register.mockRejectedValueOnce(
      Object.assign(new Error('invite invalid'), { code: 'invalid_invite' }),
    );
    flushSync(() => buttonByText('还没有账号？注册一个').click());
    await vi.waitFor(() =>
      expect(document.querySelector('input[aria-label="邀请码"]')).not.toBeNull(),
    );
    flushSync(() => {
      fillInput('input[type="email"]', 'alice@example.com');
      fillInput('input[type="password"]', 'correct horse battery');
      fillInput('input[aria-label="邀请码"]', 'WRONG');
    });
    flushSync(() => buttonByText('注册并登录').click());
    await vi.waitFor(() =>
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(
        '邀请码无效、已过期或已用完',
      ),
    );
  });
});
