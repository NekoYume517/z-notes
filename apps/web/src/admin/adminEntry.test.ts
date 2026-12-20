import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import AdminEntry from './AdminEntry';
import type { AdminApi } from '../lib/adminApi';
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

const mounted: Array<{ destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  localStorage.clear();
  document.body.innerHTML = '';
});

function mount(props: Parameters<typeof AdminEntry>[0]) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() => root.render(createElement(AdminEntry, props)));
  mounted.push({
    destroy: () => {
      root.unmount();
      target.remove();
    },
  });
}

function fakeApi(checkAccess: AdminApi['checkAccess']) {
  return { checkAccess } as AdminApi;
}

describe('workspace admin panel entry', () => {
  it('shows the floating entry linking to /admin when the account is an admin', async () => {
    const checkAccess = vi.fn().mockResolvedValue(true);
    mount({ session: SESSION, api: fakeApi(checkAccess) });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="admin-entry-fab"]')).not.toBeNull(),
    );
    const link = document.querySelector('[data-testid="admin-entry-fab"]') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/admin');
    expect(link.getAttribute('aria-label')).toBe('打开管理面板');
    expect(link.textContent).toContain('管理面板');
    expect(checkAccess).toHaveBeenCalledTimes(1);
  });

  it('stays hidden for non-admin accounts', async () => {
    const checkAccess = vi.fn().mockResolvedValue(false);
    mount({ session: SESSION, api: fakeApi(checkAccess) });
    await vi.waitFor(() => expect(checkAccess).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(document.querySelector('[data-testid="admin-entry-fab"]')).toBeNull();
  });

  it('stays hidden when the permission probe fails or nobody is signed in', async () => {
    const failing = vi.fn().mockRejectedValue(new Error('offline'));
    mount({ session: SESSION, api: fakeApi(failing) });
    await vi.waitFor(() => expect(failing).toHaveBeenCalledTimes(1));
    expect(document.querySelector('[data-testid="admin-entry-fab"]')).toBeNull();

    const unused = vi.fn().mockResolvedValue(true);
    mount({ session: null, api: fakeApi(unused) });
    await Promise.resolve();
    expect(unused).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="admin-entry-fab"]')).toBeNull();
  });
});
