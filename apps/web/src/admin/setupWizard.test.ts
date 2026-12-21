import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import SetupWizard from './SetupWizard';
import type { SetupApi, SetupCompleteInput } from '../lib/adminApi';
import type { Session } from '../lib/auth';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'admin@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

const mounted: Array<{ destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  localStorage.clear();
  document.body.innerHTML = '';
});

function mount(props: Parameters<typeof SetupWizard>[0]) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() => root.render(createElement(SetupWizard, props)));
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
  if (!found) throw new Error('no button labelled ' + text + ' in ' + document.body.textContent);
  return found;
}

function fill(ariaLabel: string, value: string): void {
  const input = document.querySelector(`input[aria-label="${ariaLabel}"]`) as HTMLInputElement;
  if (!input) throw new Error('no input ' + ariaLabel);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function fillStep1(email = 'admin@example.com', password = 'supersecret', confirm = password): void {
  flushSync(() => {
    fill('管理员邮箱', email);
    fill('密码', password);
    fill('确认密码', confirm);
  });
}

function fakeSetupApi(overrides: Partial<SetupApi> = {}) {
  const api = {
    status: vi.fn().mockResolvedValue({ needsSetup: true, supported: true }),
    complete: vi.fn().mockResolvedValue(undefined),
    testSmtp: vi.fn().mockResolvedValue({ ok: true, message: '测试邮件已发送到 to@example.com' }),
    ...overrides,
  };
  return api as unknown as { [K in keyof SetupApi]: ReturnType<typeof vi.fn> };
}

describe('first-deployment setup wizard', () => {
  it('validates the admin account before advancing', () => {
    mount({ setupApi: fakeSetupApi(), onComplete: vi.fn() });
    expect(document.querySelector('[data-step="1"]')).not.toBeNull();
    expect(document.body.textContent).toContain('创建管理员账号');
    expect(document.querySelectorAll('.setup-progress-item.is-current')).toHaveLength(1);

    flushSync(() => buttonByText('下一步').click());
    expect(document.body.textContent).toContain('请输入管理员邮箱');
    expect(document.body.textContent).toContain('请输入密码');
    expect(document.querySelector('[data-step="1"]')).not.toBeNull();

    fillStep1('not-an-email', 'short', 'different');
    flushSync(() => buttonByText('下一步').click());
    expect(document.body.textContent).toContain('请输入有效的邮箱地址');
    expect(document.body.textContent).toContain('密码至少需要 8 位');
    expect(document.body.textContent).toContain('两次输入的密码不一致');
    expect(document.querySelector('[data-step="1"]')).not.toBeNull();

    fillStep1();
    flushSync(() => buttonByText('下一步').click());
    expect(document.querySelector('[data-step="2"]')).not.toBeNull();
    expect(document.body.textContent).toContain('注册方式与邮件服务');
  });

  it('configures registration mode, validates required SMTP fields and tests mail', async () => {
    const api = fakeSetupApi();
    mount({ setupApi: api, onComplete: vi.fn() });
    fillStep1();
    flushSync(() => buttonByText('下一步').click());

    const cards = Array.from(document.querySelectorAll('.setup-mode-card'));
    expect(cards).toHaveLength(3);
    expect(document.body.textContent).toContain('直接注册');
    expect(document.body.textContent).toContain('需要邮箱验证码');
    expect(document.body.textContent).toContain('管理员邀请码');

    // Email-code mode requires SMTP host + from.
    flushSync(() => (cards[1] as HTMLButtonElement).click());
    flushSync(() => buttonByText('下一步').click());
    expect(document.body.textContent).toContain('邮箱验证码模式需要填写 SMTP 主机');
    expect(document.body.textContent).toContain('邮箱验证码模式需要填写发件人地址');
    expect(document.querySelector('[data-step="2"]')).not.toBeNull();

    // Invalid port is rejected.
    flushSync(() => {
      fill('SMTP 主机', 'smtp.example.com');
      fill('发件人地址', 'Z-Notes <noreply@example.com>');
      fill('SMTP 端口', '70000');
    });
    flushSync(() => buttonByText('下一步').click());
    expect(document.body.textContent).toContain('端口需为 1–65535 之间的整数');

    flushSync(() => {
      fill('SMTP 端口', '587');
      fill('SMTP 用户名', 'mailer');
      fill('SMTP 密码', 'smtp-secret');
      fill('测试收件邮箱', 'to@example.com');
    });
    flushSync(() => buttonByText('发送测试邮件').click());
    await vi.waitFor(() => expect(api.testSmtp).toHaveBeenCalledTimes(1));
    expect(api.testSmtp.mock.calls[0][0]).toBe('to@example.com');
    expect(api.testSmtp.mock.calls[0][1]).toMatchObject({
      host: 'smtp.example.com',
      port: 587,
      username: 'mailer',
      password: 'smtp-secret',
      from: 'Z-Notes <noreply@example.com>',
      secure: false,
    });
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('测试邮件已发送到 to@example.com'),
    );

    // SSL/TLS toggle updates the summary.
    flushSync(() => buttonByText('SSL/TLS').click());
    flushSync(() => buttonByText('下一步').click());
    expect(document.querySelector('[data-step="3"]')).not.toBeNull();
    expect(document.body.textContent).toContain('需要邮箱验证码');
    expect(document.body.textContent).toContain('smtp.example.com:587 · SSL/TLS');
    expect(document.body.textContent).toContain('admin@example.com');

    // Going back keeps earlier answers.
    flushSync(() => buttonByText('上一步').click());
    expect(document.querySelector('[data-step="2"]')).not.toBeNull();
    expect((document.querySelector('input[aria-label="SMTP 主机"]') as HTMLInputElement).value).toBe(
      'smtp.example.com',
    );
  });

  it('completes setup, signs the admin in and hands over the session', async () => {
    const api = fakeSetupApi();
    const login = vi.fn().mockResolvedValue(SESSION);
    const onComplete = vi.fn();
    mount({ setupApi: api, login, onComplete });

    fillStep1();
    flushSync(() => buttonByText('下一步').click());
    flushSync(() => buttonByText('下一步').click());
    expect(document.querySelector('[data-step="3"]')).not.toBeNull();
    flushSync(() => buttonByText('完成设置并进入管理后台').click());

    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onComplete).toHaveBeenCalledWith(SESSION);
    const input = api.complete.mock.calls[0][0] as SetupCompleteInput;
    expect(input).toMatchObject({
      email: 'admin@example.com',
      password: 'supersecret',
      mode: 'open',
    });
    expect(input.smtp.port).toBe(587);
    expect(login).toHaveBeenCalledWith('admin@example.com', 'supersecret', {
      serverUrl: expect.any(String),
    });
  });

  it('shows completion and login errors on the final step so the user can retry', async () => {
    const api = fakeSetupApi({
      complete: vi.fn().mockRejectedValue(Object.assign(new Error('服务器暂时不可用'), { code: 'http_500' })),
    });
    const login = vi.fn().mockResolvedValue(SESSION);
    const onComplete = vi.fn();
    mount({ setupApi: api, login, onComplete });
    fillStep1();
    flushSync(() => buttonByText('下一步').click());
    flushSync(() => buttonByText('下一步').click());
    flushSync(() => buttonByText('完成设置并进入管理后台').click());

    await vi.waitFor(() => expect(document.body.textContent).toContain('服务器暂时不可用'));
    expect(onComplete).not.toHaveBeenCalled();
    expect(document.querySelector('[data-step="3"]')).not.toBeNull();

    api.complete.mockResolvedValueOnce(undefined);
    login.mockRejectedValueOnce(new Error('bad password'));
    flushSync(() => buttonByText('完成设置并进入管理后台').click());
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('初始化已完成，但自动登录失败：bad password'),
    );
    expect(onComplete).not.toHaveBeenCalled();
  });
  it('loads shared admin component styles before the wizard stylesheet', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/admin/SetupWizard.tsx'), 'utf8');
    const adminIndex = source.indexOf("import './admin.css';");
    const wizardIndex = source.indexOf("import './setup-wizard.css';");
    expect(adminIndex).toBeGreaterThanOrEqual(0);
    expect(wizardIndex).toBeGreaterThan(adminIndex);
  });
});
