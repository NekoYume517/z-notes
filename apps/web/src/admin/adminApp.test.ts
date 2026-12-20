import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import AdminApp from './AdminApp';
import type {
  AdminActivityEvent,
  AdminApi,
  AdminInvite,
  AdminOverview,
  AdminUser,
  AttachmentsReport,
  RegistrationSettings,
  SystemInfo,
} from '../lib/adminApi';
import type { Session } from '../lib/auth';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'u1',
  email: 'admin@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

function overview(range: '24h' | '7d'): AdminOverview {
  return {
    range,
    todayWords: 1234,
    todayNotesUpdated: 3,
    totalWords: 98765,
    totalNotes: 42,
    totalUsers: 5,
    syncCount: range === '24h' ? 120 : 880,
    uploadBytes: 2048,
    downloadBytes: 4096,
    onlineUsers: 3,
    onlineDevices: 4,
    attachmentCount: 9,
    attachmentBytes: 8192,
    dedupeSavedBytes: 1024,
    aiCalls: 7,
    aiTokens: 9000,
    aiPromptTokens: 3000,
    aiCompletionTokens: 6000,
    cpuPercent: 12,
    memoryBytes: 1048576,
    processMemoryBytes: 1048576,
    points: [
      { label: '10:00', timestamp: 1, uploadBytes: 1000, downloadBytes: 2000, syncCount: 50, words: 100, notes: 1, cpuPercent: 10, memoryBytes: 500 },
      { label: '11:00', timestamp: 2, uploadBytes: 1048, downloadBytes: 2096, syncCount: 70, words: 200, notes: 2, cpuPercent: 20, memoryBytes: 600 },
    ],
  };
}

const SYSTEM: SystemInfo = {
  cpuPercent: 42.5,
  hostname: 'test-host',
  memoryUsedBytes: 4 * 1024 ** 3,
  memoryTotalBytes: 8 * 1024 ** 3,
  processMemoryBytes: 256 * 1024 ** 2,
  uptimeSeconds: 90061,
  dbSizeBytes: 4096,
  diskFreeBytes: 100 * 1024 ** 3,
  diskTotalBytes: 200 * 1024 ** 3,
  version: '1.2.3',
  os: 'linux',
  cpuCores: 8,
  activeConnections: 5,
  points: [
    { timestamp: Date.now() - 2000, cpuPercent: 30, memoryBytes: 100, processMemoryBytes: 50 },
    { timestamp: Date.now() - 1000, cpuPercent: 40, memoryBytes: 120, processMemoryBytes: 60 },
  ],
  fetchedAt: Date.now(),
};

const USERS: AdminUser[] = [
  { id: 'u1', email: 'admin@example.com', role: 'admin', isAdmin: true, disabled: false, createdAt: Date.now() - 100000, lastActiveAt: Date.now() - 1000, sessionCount: 2, deviceCount: 2, noteCount: 10 },
  { id: 'u2', email: 'bob@example.com', role: 'user', isAdmin: false, disabled: false, createdAt: Date.now() - 50000, lastActiveAt: Date.now() - 60000, sessionCount: 1, deviceCount: 1, noteCount: 3 },
  { id: 'u3', email: 'carol@example.com', role: 'user', isAdmin: false, disabled: true, createdAt: Date.now() - 20000, lastActiveAt: 0, sessionCount: 0, deviceCount: 0, noteCount: 0 },
];

function makeInvites(): AdminInvite[] {
  return [
    { code: 'ACTIVE01', createdAt: Date.now() - 1000, expiresAt: Date.now() + 86400000, maxUses: 5, uses: 1, revoked: false, note: '团队', createdBy: '' },
    { code: 'EXPIRED1', createdAt: Date.now() - 100000, expiresAt: Date.now() - 1000, maxUses: null, uses: 0, revoked: false, note: '', createdBy: '' },
    { code: 'REVOKED1', createdAt: Date.now() - 100000, expiresAt: null, maxUses: null, uses: 0, revoked: true, note: '', createdBy: '' },
  ];
}

function makeRegistration(): RegistrationSettings {
  return {
    mode: 'open',
    smtp: { host: 'smtp.example.com', port: 587, username: 'mailer', password: '', from: 'noreply@example.com', secure: false },
  };
}

function makeAttachments(): AttachmentsReport {
  return {
    items: [
      {
        id: 'att-1',
        userId: 'bob@example.com',
        filename: 'old-image.png',
        size: 2048,
        noteUid: 'note-1',
        unreferencedSince: Date.now() - 3600000,
        expiresAt: Date.now() + 3 * 86400000 + 3600000,
        remainingSeconds: 3 * 86400 + 3600,
        referenced: false,
      },
    ],
    totalCount: 12,
    totalBytes: 5000,
    blobCount: 8,
    blobBytes: 3000,
    dedupeSavedBytes: 2000,
    unreferencedCount: 1,
    unreferencedBytes: 2048,
    retentionDays: 30,
    fetchedAt: Date.now(),
  };
}

function makeActivity(): AdminActivityEvent[] {
  return [
    { id: 'e1', createdAt: Date.now() - 1000, actor: 'admin@example.com', action: 'admin_user_update', detail: '停用了 bob@example.com', target: 'bob@example.com', ip: '127.0.0.1', level: 'warning' },
    { id: 'e2', createdAt: Date.now() - 60000, actor: 'bob@example.com', action: 'login', detail: '浏览器登录', target: '', ip: '10.0.0.2', level: 'info' },
  ];
}

function fakeApi(overrides: Partial<AdminApi> = {}) {
  const api = {
    overview: vi.fn((range: '24h' | '7d' = '24h') => Promise.resolve(overview(range))),
    system: vi.fn(() => Promise.resolve(SYSTEM)),
    users: vi.fn(() => Promise.resolve(USERS)),
    updateUser: vi.fn(() => Promise.resolve()),
    resetUserPassword: vi.fn((_id: string, password: string) => Promise.resolve({ password })),
    deleteUser: vi.fn(() => Promise.resolve()),
    invites: vi.fn(() => Promise.resolve(makeInvites())),
    createInvite: vi.fn((input: { expiresInSeconds?: number | null; maxUses?: number | null; note?: string }) =>
      Promise.resolve({
        code: 'NEWCODE1',
        createdAt: Date.now(),
        expiresAt: input.expiresInSeconds ? Date.now() + input.expiresInSeconds * 1000 : null,
        maxUses: input.maxUses ?? null,
        uses: 0,
        revoked: false,
        note: input.note ?? '',
        createdBy: '',
      }),
    ),
    revokeInvite: vi.fn(() => Promise.resolve()),
    registration: vi.fn(() => Promise.resolve(makeRegistration())),
    saveRegistration: vi.fn((settings: RegistrationSettings) => Promise.resolve(settings)),
    settings: vi.fn(() =>
      Promise.resolve({
        mode: 'open' as const,
        smtp: { host: 'smtp.example.com', port: 587, username: 'mailer', password: '', from: 'noreply@example.com', secure: false },
        smtpConfigured: true,
        setupCompleted: true,
      }),
    ),
    saveSettings: vi.fn((update: { mode?: 'open' | 'email' | 'invite' }) =>
      Promise.resolve({
        mode: update.mode ?? 'open',
        smtp: { host: 'smtp.example.com', port: 587, username: 'mailer', password: '', from: 'noreply@example.com', secure: false },
        smtpConfigured: true,
        setupCompleted: true,
      }),
    ),
    testSmtp: vi.fn(() => Promise.resolve({ ok: true, message: '测试邮件已发送' })),
    attachments: vi.fn(() => Promise.resolve(makeAttachments())),
    cleanupAttachments: vi.fn(() => Promise.resolve({ removedAttachments: 1, removedBlobs: 1, freedBytes: 2048 })),
    activity: vi.fn(() => Promise.resolve(makeActivity())),
    checkAccess: vi.fn(() => Promise.resolve(true)),
    ...overrides,
  };
  return api as unknown as { [K in keyof AdminApi]: ReturnType<typeof vi.fn> };
}

const mounted: Array<{ destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = '';
});

function mount(props: Parameters<typeof AdminApp>[0]) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() => root.render(createElement(AdminApp, props)));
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
  if (!found) {
    throw new Error('no button labelled ' + text + ' in ' + (document.body.textContent ?? '').slice(0, 600));
  }
  return found;
}

function buttonByLabel(label: string): HTMLButtonElement {
  const found = document.body.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;
  if (!found) throw new Error('no button with aria-label ' + label);
  return found;
}

function navButton(section: string): HTMLButtonElement {
  const found = document.body.querySelector(`button[data-section="${section}"]`) as HTMLButtonElement | null;
  if (!found) throw new Error('no nav ' + section);
  return found;
}

function fill(selector: string, value: string): void {
  const input = document.querySelector(selector) as HTMLInputElement;
  if (!input) throw new Error('no input ' + selector);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('admin panel shell and access guard', () => {
  it('renders the 403 no-permission screen for non-admin accounts', async () => {
    const api = fakeApi({ checkAccess: vi.fn().mockResolvedValue(false) });
    const onLogout = vi.fn();
    mount({ api, session: SESSION, onLogout });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="admin-forbidden"]')).not.toBeNull());
    const text = document.body.textContent ?? '';
    expect(text).toContain('403');
    expect(text).toContain('当前账号没有管理员权限');
    expect(text).toContain('admin@example.com');
    expect(document.querySelector('a[href="/"]')?.textContent).toContain('返回工作区');
    expect(document.querySelector('[data-testid="admin-app"]')).toBeNull();

    // Re-checking runs the probe again.
    flushSync(() => buttonByText('重新检查权限').click());
    await vi.waitFor(() => expect(api.checkAccess).toHaveBeenCalledTimes(2));

    flushSync(() => buttonByText('切换账号').click());
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it('shows an error state with retry when the access probe fails', async () => {
    const checkAccess = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('无法连接服务器，请检查网络'), { code: 'network_error' }))
      .mockResolvedValue(true);
    const api = fakeApi({ checkAccess });
    mount({ api, session: SESSION });
    await vi.waitFor(() => expect(document.body.textContent).toContain('无法加载管理面板'));
    expect(document.body.textContent).toContain('无法连接服务器，请检查网络');
    flushSync(() => buttonByText('重试').click());
    await vi.waitFor(() => expect(document.querySelector('[data-testid="admin-app"]')).not.toBeNull());
  });

  it('shows the dashboard with stat cards and charts, and switches the range', async () => {
    const api = fakeApi();
    mount({ api, session: SESSION });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="admin-app"]')).not.toBeNull());
    await vi.waitFor(() => expect(document.body.textContent).toContain('1,234'));

    const text = document.body.textContent ?? '';
    expect(text).toContain('概览');
    expect(text).toContain('今日字数');
    expect(text).toContain('总笔记数');
    expect(text).toContain('同步次数');
    expect(text).toContain('在线用户');
    expect(text).toContain('上传流量');
    expect(text).toContain('下载流量');
    expect(text).toContain('附件数量');
    expect(text).toContain('去重节省');
    expect(text).toContain('AI 调用');
    expect(text).toContain('42');
    expect(text).toContain('在线设备 4 台');
    expect(document.querySelectorAll('svg.admin-chart-svg').length).toBeGreaterThanOrEqual(4);
    expect(document.querySelectorAll('.admin-chart-bar').length).toBeGreaterThan(0);
    expect(document.querySelectorAll('.admin-chart-line').length).toBeGreaterThan(0);
    expect(api.overview).toHaveBeenCalledWith('24h');
    expect(api.system).toHaveBeenCalled();

    flushSync(() => buttonByText('近 7 天').click());
    await vi.waitFor(() => expect(api.overview).toHaveBeenCalledWith('7d'));
    await vi.waitFor(() => expect(document.body.textContent).toContain('880'));
  });

  it('switches sections through the sidebar navigation and logs out', async () => {
    const api = fakeApi();
    const onLogout = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
    mount({ api, session: SESSION, onLogout });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="admin-app"]')).not.toBeNull());

    const labels = Array.from(document.querySelectorAll('.admin-nav-label')).map(node => node.textContent);
    expect(labels).toEqual(['概览', '用户管理', '注册与邀请', '附件与清理', '系统监控', '活动与设置']);

    flushSync(() => navButton('users').click());
    expect(navButton('users').getAttribute('aria-current')).toBe('page');
    await vi.waitFor(() => expect(document.body.textContent).toContain('用户管理'));
    await vi.waitFor(() => expect(document.body.textContent).toContain('bob@example.com'));

    flushSync(() => buttonByLabel('退出登录').click());
    await vi.waitFor(() => expect(onLogout).toHaveBeenCalledTimes(1));
  });
});

describe('users management section', () => {
  async function openUsers(api: AdminApi) {
    mount({ api, session: SESSION, initialSection: 'users' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('bob@example.com'));
  }

  it('lists users with role/status badges and protects the current account', async () => {
    const api = fakeApi();
    await openUsers(api);
    const text = document.body.textContent ?? '';
    expect(text).toContain('共 3 位用户');
    expect(text).toContain('当前账号');
    expect(text).toContain('管理员');
    expect(text).toContain('普通用户');
    expect(text).toContain('已停用');
    expect(text).toContain('2 个会话 · 2 台设备');

    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(3);
    const selfRow = rows[0];
    const selfButtons = Array.from(selfRow.querySelectorAll('button')).filter(button =>
      ['取消管理员', '停用', '删除'].includes(button.textContent?.trim() ?? ''),
    );
    expect(selfButtons.every(button => button.disabled)).toBe(true);
  });

  it('searches, promotes/demotes, enables/disables and deletes users', async () => {
    const api = fakeApi();
    await openUsers(api);
    flushSync(() => fill('input[aria-label="搜索用户"]', 'carol'));
    expect(document.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(document.body.textContent).toContain('carol@example.com');
    flushSync(() => fill('input[aria-label="搜索用户"]', ''));

    const rows = Array.from(document.querySelectorAll('tbody tr'));
    const bobRow = rows[1];
    const bobButtons = Array.from(bobRow.querySelectorAll('button')) as HTMLButtonElement[];
    flushSync(() => bobButtons.find(button => button.textContent?.trim() === '设为管理员')!.click());
    await vi.waitFor(() => expect(api.updateUser).toHaveBeenCalledWith('u2', { role: 'admin' }));
    await vi.waitFor(() => expect(document.body.textContent).toContain('已将 bob@example.com 设为管理员'));

    const carolRow = rows[2];
    const carolButtons = Array.from(carolRow.querySelectorAll('button')) as HTMLButtonElement[];
    flushSync(() => carolButtons.find(button => button.textContent?.trim() === '启用')!.click());
    await vi.waitFor(() => expect(api.updateUser).toHaveBeenCalledWith('u3', { disabled: false }));
    await vi.waitFor(() => expect(document.body.textContent).toContain('已启用 carol@example.com'));

    // Delete needs confirmation (re-query after the list refresh).
    const rowButton = (email: string, label: string): HTMLButtonElement => {
      const row = Array.from(document.querySelectorAll('tbody tr')).find(tr =>
        tr.textContent?.includes(email),
      );
      const button = Array.from(row?.querySelectorAll('button') ?? []).find(
        candidate => candidate.textContent?.trim() === label,
      );
      if (!button) throw new Error('no row button ' + label + ' for ' + email);
      return button as HTMLButtonElement;
    };
    flushSync(() => rowButton('bob@example.com', '删除').click());
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('bob@example.com');
    flushSync(() => buttonByText('取消').click());
    expect(api.deleteUser).not.toHaveBeenCalled();
    flushSync(() => rowButton('bob@example.com', '删除').click());
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    flushSync(() => buttonByText('删除用户').click());
    await vi.waitFor(() => expect(api.deleteUser).toHaveBeenCalledWith('u2'));
  });

  it('resets a password through the dialog and shows the generated password', async () => {
    const api = fakeApi();
    await openUsers(api);
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    const resetButton = Array.from(rows[1].querySelectorAll('button')).find(
      button => button.textContent?.trim() === '重置密码',
    ) as HTMLButtonElement;
    flushSync(() => resetButton.click());
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    // A generated password is pre-filled; weak passwords are rejected locally.
    const resetInput = document.querySelector('input[aria-label="新密码"]') as HTMLInputElement;
    expect(resetInput.value.length).toBeGreaterThanOrEqual(12);
    flushSync(() => fill('input[aria-label="新密码"]', 'short'));
    flushSync(() => buttonByText('确认重置').click());
    expect(document.body.textContent).toContain('新密码至少需要 8 位');
    expect(api.resetUserPassword).not.toHaveBeenCalled();
    flushSync(() => fill('input[aria-label="新密码"]', 'newpass1234'));
    flushSync(() => buttonByText('确认重置').click());
    await vi.waitFor(() => expect(api.resetUserPassword).toHaveBeenCalledWith('u2', 'newpass1234'));
    await vi.waitFor(() => expect(document.body.textContent).toContain('newpass1234'));
    expect(document.body.textContent).toContain('密码已重置');
    flushSync(() => buttonByText('完成').click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe('registration, invites and smtp section', () => {
  async function openRegistration(api: AdminApi) {
    mount({ api, session: SESSION, initialSection: 'registration' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('ACTIVE01'));
  }

  it('saves the registration mode and SMTP configuration, and sends a test mail', async () => {
    const api = fakeApi();
    await openRegistration(api);
    expect(document.body.textContent).toContain('直接注册');
    expect(document.body.textContent).toContain('需要邮箱验证码');
    expect(document.body.textContent).toContain('管理员邀请码');

    // Choosing email mode requires SMTP host/from.
    const cards = Array.from(document.querySelectorAll('.admin-mode-card')) as HTMLButtonElement[];
    flushSync(() => cards[1].click());
    expect(cards[1].getAttribute('aria-checked')).toBe('true');
    flushSync(() => {
      fill('input[aria-label="SMTP 主机"]', '');
    });
    flushSync(() => buttonByText('保存设置').click());
    expect(document.body.textContent).toContain('邮箱验证码模式需要填写 SMTP 主机');
    expect(api.saveRegistration).not.toHaveBeenCalled();

    flushSync(() => {
      fill('input[aria-label="SMTP 主机"]', 'smtp.example.com');
      fill('input[aria-label="SMTP 密码"]', 'smtp-secret');
    });
    flushSync(() => buttonByText('SSL/TLS').click());
    flushSync(() => buttonByText('保存设置').click());
    await vi.waitFor(() => expect(api.saveRegistration).toHaveBeenCalledTimes(1));
    expect(api.saveRegistration.mock.calls[0][0]).toMatchObject({
      mode: 'email',
      smtp: {
        host: 'smtp.example.com',
        port: 587,
        password: 'smtp-secret',
        from: 'noreply@example.com',
        secure: true,
      },
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain('注册与邮件设置已保存'));

    flushSync(() => fill('input[aria-label="测试收件邮箱"]', 'to@example.com'));
    flushSync(() => buttonByText('发送测试邮件').click());
    await vi.waitFor(() => expect(api.testSmtp).toHaveBeenCalledWith('to@example.com', expect.any(Object)));
    await vi.waitFor(() => expect(document.body.textContent).toContain('测试邮件已发送'));
  });

  it('creates, lists and revokes invite codes', async () => {
    const api = fakeApi();
    await openRegistration(api);
    const text = document.body.textContent ?? '';
    expect(text).toContain('ACTIVE01');
    expect(text).toContain('EXPIRED1');
    expect(text).toContain('REVOKED1');
    expect(text).toContain('已过期');
    expect(text).toContain('已撤销');
    expect(text).toContain('1 / 5');
    expect(text).toContain('0 / 不限');

    flushSync(() => fill('input[aria-label="邀请码备注"]', '设计团队'));
    flushSync(() => buttonByText('生成邀请码').click());
    await vi.waitFor(() => expect(api.createInvite).toHaveBeenCalledTimes(1));
    expect(api.createInvite.mock.calls[0][0]).toEqual({
      expiresInSeconds: 604800,
      maxUses: 1,
      note: '设计团队',
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain('NEWCODE1'));
    expect(document.body.textContent).toContain('新邀请码已生成');

    const rows = Array.from(document.querySelectorAll('tbody tr'));
    const revoke = Array.from(rows[0].querySelectorAll('button')).find(
      button => button.textContent?.trim() === '撤销',
    ) as HTMLButtonElement;
    flushSync(() => revoke.click());
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    flushSync(() => buttonByText('撤销邀请码').click());
    await vi.waitFor(() => expect(api.revokeInvite).toHaveBeenCalledWith('ACTIVE01'));
  });
});

describe('attachments, system and activity sections', () => {
  it('lists unreferenced attachments with countdown and runs cleanup after confirmation', async () => {
    const api = fakeApi();
    mount({ api, session: SESSION, initialSection: 'attachments' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('old-image.png'));
    const text = document.body.textContent ?? '';
    expect(text).toContain('未引用附件');
    expect(text).toContain('30 天');
    expect(text).toContain('自动刷新');
    expect(text).toContain('bob@example.com');
    expect(text).toMatch(/\d+ 天 \d+ 小时/);
    expect(text).toContain('2.0 KB');

    flushSync(() => buttonByText('立即清理').click());
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('永久删除');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('old-image.png'.length ? '1' : '');
    const confirmCleanup = document.querySelector('[data-testid="confirm-dialog-ok"]') as HTMLButtonElement;
    flushSync(() => confirmCleanup.click());
    await vi.waitFor(() => expect(api.cleanupAttachments).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(document.body.textContent).toContain('已清理 1 个未引用附件'));
  });

  it('renders system monitoring stats and charts', async () => {
    const api = fakeApi();
    mount({ api, session: SESSION, initialSection: 'system' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('43%'));
    const text = document.body.textContent ?? '';
    expect(text).toContain('进程内存');
    expect(text).toContain('256 MB');
    expect(text).toContain('1 天 1 小时');
    expect(text).toContain('1.2.3');
    expect(text).toContain('8 核');
    expect(text).toContain('4.0 KB');
    expect(document.querySelectorAll('svg.admin-chart-svg').length).toBe(2);
  });

  it('lists activity events with filters and saves system settings', async () => {
    const api = fakeApi();
    mount({ api, session: SESSION, initialSection: 'activity' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('更新用户'));
    const text = document.body.textContent ?? '';
    expect(text).toContain('admin@example.com');
    expect(text).toContain('登录');
    expect(text).toContain('bob@example.com');
    expect(text).toContain('127.0.0.1');

    flushSync(() => fill('input[aria-label="搜索活动记录"]', '登录'));
    const items = document.querySelectorAll('.admin-activity-item');
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toContain('登录');
    flushSync(() => fill('input[aria-label="搜索活动记录"]', ''));

    flushSync(() => buttonByText('管理').click());
    expect(document.querySelectorAll('.admin-activity-item')).toHaveLength(1);

    // System settings card reflects the registration/SMTP settings view.
    await vi.waitFor(() => expect(document.body.textContent).toContain('smtp.example.com:587'));
    expect(document.body.textContent).toContain('已配置');
    expect(document.body.textContent).toContain('已完成');
    const saveButton = buttonByText('保存设置');
    expect(saveButton.disabled).toBe(true);

    const select = document.querySelector('select[aria-label="注册方式"]') as HTMLSelectElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    flushSync(() => {
      setter?.call(select, 'invite');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    flushSync(() => buttonByText('保存设置').click());
    await vi.waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1));
    expect(api.saveSettings.mock.calls[0][0]).toEqual({ mode: 'invite' });
    await vi.waitFor(() => expect(document.body.textContent).toContain('系统设置已保存'));
  });
});
