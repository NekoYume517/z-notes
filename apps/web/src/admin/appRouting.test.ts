import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import App, { routeFor } from '../App';
import { clearSession, saveSession, type Session } from '../lib/auth';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'u1',
  email: 'admin@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

const mounted: Array<{ destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.unstubAllGlobals();
  clearSession();
  localStorage.clear();
  document.body.innerHTML = '';
  history.replaceState(null, '', '/');
});

function mountApp(path: string) {
  history.replaceState(null, '', path);
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() => root.render(createElement(App)));
  mounted.push({
    destroy: () => {
      root.unmount();
      target.remove();
    },
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('web route classification', () => {
  it('classifies share, authorize, admin and workspace paths', () => {
    expect(routeFor('/')).toBe('app');
    expect(routeFor('/login')).toBe('app');
    expect(routeFor('/admin')).toBe('admin');
    expect(routeFor('/admin/users')).toBe('admin');
    expect(routeFor('/share')).toBe('share');
    expect(routeFor('/share/abc')).toBe('share');
    expect(routeFor('/api/shared/doc')).toBe('share');
    expect(routeFor('/authorize')).toBe('authorize');
  });
});

describe('/admin route guard', () => {
  it('asks signed-out visitors to log in before entering the admin panel', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/setup/status')) return json({ needs_setup: false });
        return json({}, 404);
      }),
    );
    mountApp('/admin');
    await vi.waitFor(() => expect(document.body.textContent).toContain('登录 Z-Notes'));
    expect(document.body.textContent).toContain('请使用管理员账号登录后进入管理面板。');
    expect(document.querySelector('[data-testid="admin-app"]')).toBeNull();
  });

  it('loads the admin panel for a signed-in administrator', async () => {
    saveSession({ ...SESSION });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/api/setup/status')) return json({ needs_setup: false });
      if (url.endsWith('/api/auth/me')) return json({ role: 'admin', is_admin: true });
      if (url.includes('/api/admin/overview')) return json({ total_notes: 1 });
      if (url.endsWith('/api/admin/system')) return json({ cpu_percent: 5 });
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    mountApp('/admin');
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="admin-app"]')).not.toBeNull(),
    );
    expect(document.querySelector('[data-testid="admin-forbidden"]')).toBeNull();
    await vi.waitFor(() => expect(document.body.textContent).toContain('概览'));
    // The admin header contains a link back to the workspace.
    expect(document.querySelector('a[href="/"]')).not.toBeNull();
  });

  it('shows the 403 screen for a signed-in regular user', async () => {
    saveSession({ ...SESSION, email: 'member@example.com' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/setup/status')) return json({ needs_setup: false });
        if (url.endsWith('/api/auth/me')) return json({ role: 'user', is_admin: false });
        return json({ error: 'forbidden', message: '需要管理员权限' }, 403);
      }),
    );
    mountApp('/admin');
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="admin-forbidden"]')).not.toBeNull(),
    );
    expect(document.body.textContent).toContain('当前账号没有管理员权限');
    expect(document.body.textContent).toContain('member@example.com');
  });

  it('shows the setup wizard before /admin on a brand-new server', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/setup/status')) return json({ needs_setup: true });
        return json({}, 404);
      }),
    );
    mountApp('/admin');
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="setup-wizard"]')).not.toBeNull(),
    );
    expect(document.body.textContent).toContain('初始化你的笔记服务器');
  });
});
