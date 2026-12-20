import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { AccountInfoDto_Serialize } from '../../ipc/bindings';
import BrowserLoginPanel, { type BrowserLoginApi } from './BrowserLoginPanel';

const ACCOUNT: AccountInfoDto_Serialize = {
  signed_in: true,
  email: 'alice@example.com',
  user_id: 'user-1',
  device_id: 'desktop-1',
  server_url: 'ws://127.0.0.1:8787',
  device_name: 'DESKTOP-TEST',
  platform: 'windows',
};

const START = {
  flow_id: 'flow-1',
  user_code: 'ABCD-1234',
  authorize_url: 'http://127.0.0.1:8787/authorize?code=ABCD1234',
  expires_in: 600,
  interval: 2,
};

function fakeApi(overrides: Partial<BrowserLoginApi> = {}) {
  const api = {
    browserLoginStart: vi.fn().mockResolvedValue(START),
    browserLoginPoll: vi.fn().mockResolvedValue({ status: 'pending', account: null }),
    browserLoginCancel: vi.fn().mockResolvedValue(undefined),
    openBrowserUrl: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return api as typeof api & BrowserLoginApi;
}

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mount(api: BrowserLoginApi, props: Record<string, unknown> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const onSuccess = vi.fn().mockResolvedValue(undefined);
  const onOffline = vi.fn();
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(BrowserLoginPanel, {
        api,
        onSuccess,
        title: '登录 Z-Notes',
        pollIntervalMs: 5,
        ...props,
      }),
    ),
  );
  mounted.push({
    target,
    destroy: () => {
      root.unmount();
      target.remove();
    },
  });
  return { target, onSuccess, onOffline };
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    button => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('BrowserLoginPanel', () => {
  it('starts the default-server flow, shows the code and polls pending → approved', async () => {
    let releasePending: () => void = () => {};
    const pendingGate = new Promise<void>(resolve => {
      releasePending = resolve;
    });
    const poll = vi
      .fn()
      .mockImplementationOnce(async () => {
        await pendingGate;
        return { status: 'pending', account: null };
      })
      .mockResolvedValueOnce({ status: 'approved', account: ACCOUNT });
    const api = fakeApi({ browserLoginPoll: poll });
    const { target, onSuccess } = mount(api, {
      eyebrow: '你的笔记工作区',
      subtitle: '完成后会自动回到这里。',
    });
    expect(target.textContent).toContain('你的笔记工作区');
    expect(target.textContent).toContain('完成后会自动回到这里。');
    expect(target.textContent).toContain('默认服务器：ws://127.0.0.1:8787');
    flushSync(() => buttonByText(target, '在浏览器中登录').click());
    await vi.waitFor(() => expect(api.browserLoginStart).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="browser-login-code"]')?.textContent).toBe('ABCD-1234'));
    expect(target.textContent).toContain('请在浏览器中完成登录并确认授权，完成后会自动回到这里。');
    expect(target.textContent).toContain('在浏览器中确认以下授权码');
    releasePending();
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledWith(ACCOUNT));
    await vi.waitFor(() => expect(api.browserLoginPoll).toHaveBeenCalledTimes(2));
    expect(api.browserLoginPoll).toHaveBeenCalledWith('flow-1');
    // Polling stops once approved.
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(api.browserLoginPoll).toHaveBeenCalledTimes(2);
  });

  it('reopens the same browser URL and cancels polling on 取消', async () => {
    const api = fakeApi();
    const { target } = mount(api, { pollIntervalMs: 50 });
    flushSync(() => buttonByText(target, '在浏览器中登录').click());
    await vi.waitFor(() => expect(target.querySelector('[data-testid="browser-login-code"]')).not.toBeNull());
    flushSync(() => buttonByText(target, '重新打开浏览器').click());
    await vi.waitFor(() => expect(api.openBrowserUrl).toHaveBeenCalledWith(START.authorize_url));
    flushSync(() => buttonByText(target, '取消').click());
    expect(api.browserLoginCancel).toHaveBeenCalledWith('flow-1');
    expect(target.querySelector('[data-testid="browser-login-code"]')).toBeNull();
    expect(buttonByText(target, '在浏览器中登录')).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 90));
    expect(api.browserLoginPoll).not.toHaveBeenCalled();
  });

  it('returns to idle with a notice when the browser denies the request', async () => {
    const api = fakeApi({
      browserLoginPoll: vi.fn().mockResolvedValue({ status: 'denied', account: null }),
    });
    const { target, onSuccess } = mount(api);
    flushSync(() => buttonByText(target, '在浏览器中登录').click());
    await vi.waitFor(() => expect(target.textContent).toContain('已在浏览器中取消登录'));
    expect(onSuccess).not.toHaveBeenCalled();
    expect(buttonByText(target, '在浏览器中登录')).toBeTruthy();
  });

  it('shows the expired notice when the poll reports an expired flow', async () => {
    const api = fakeApi({
      browserLoginPoll: vi.fn().mockResolvedValue({ status: 'expired', account: null }),
    });
    const { target } = mount(api);
    flushSync(() => buttonByText(target, '在浏览器中登录').click());
    await vi.waitFor(() => expect(target.textContent).toContain('登录请求已过期，请重新发起登录'));
    expect(target.querySelector('[data-testid="browser-login-code"]')).toBeNull();
  });

  it('keeps polling through a network error and clears the error on success', async () => {
    let releaseSecond: () => void = () => {};
    const secondGate = new Promise<void>(resolve => {
      releaseSecond = resolve;
    });
    const poll = vi
      .fn()
      .mockRejectedValueOnce(new Error('无法连接服务器'))
      .mockImplementationOnce(async () => {
        await secondGate;
        return { status: 'approved', account: ACCOUNT };
      });
    const api = fakeApi({ browserLoginPoll: poll });
    const { target, onSuccess } = mount(api);
    flushSync(() => buttonByText(target, '在浏览器中登录').click());
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain('无法连接服务器'));
    releaseSecond();
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledWith(ACCOUNT));
    expect(api.browserLoginPoll).toHaveBeenCalledTimes(2);
  });

  it('validates a self-hosted server address and sends the normalised address', async () => {
    const api = fakeApi({
      browserLoginStart: vi.fn(async (url: string) =>
        url === 'wss://notes.example.com'
          ? { ...START, authorize_url: 'https://notes.example.com/authorize?code=ABCD1234' }
          : START,
      ),
    });
    const { target } = mount(api);
    flushSync(() => buttonByText(target, '连接其他自建服务器').click());
    const input = target.querySelector('input[type="url"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    // Switching back to the default server is available before starting.
    expect(buttonByText(target, '改回默认服务器')).toBeTruthy();
    flushSync(() => typeInto(input, 'not a server'));
    flushSync(() => buttonByText(target, '在浏览器中登录').click());
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain('服务器地址格式不正确'));
    expect(api.browserLoginStart).not.toHaveBeenCalled();

    flushSync(() => typeInto(input, 'https://notes.example.com/'));
    flushSync(() => buttonByText(target, '在浏览器中登录').click());
    await vi.waitFor(() => expect(api.browserLoginStart).toHaveBeenCalledWith('wss://notes.example.com'));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="browser-login-code"]')?.textContent).toBe('ABCD-1234'));
  });

  it('shows the start error and re-enables the primary button', async () => {
    const api = fakeApi({
      browserLoginStart: vi.fn().mockRejectedValue(new Error('无法连接服务器（127.0.0.1:8787），请检查网络与服务器地址')),
    });
    const { target } = mount(api);
    flushSync(() => buttonByText(target, '在浏览器中登录').click());
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain('无法连接服务器'));
    expect((buttonByText(target, '在浏览器中登录') as HTMLButtonElement).disabled).toBe(false);
  });

  it('rejects an invalid authorization URL from the server', async () => {
    const api = fakeApi({
      browserLoginStart: vi.fn().mockResolvedValue({
        ...START,
        authorize_url: 'https://evil.example/authorize?code=ABCD1234',
      }),
    });
    const { target } = mount(api);
    flushSync(() => buttonByText(target, '在浏览器中登录').click());
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain('授权信息无效'));
    expect(api.browserLoginCancel).toHaveBeenCalledWith('flow-1');
    expect(api.browserLoginPoll).not.toHaveBeenCalled();
  });

  it('renders the optional offline button', () => {
    const api = fakeApi();
    const onOffline = vi.fn();
    const { target } = mount(api, {
      offlineLabel: '不连接服务器，离线使用',
      onOffline,
    });
    const offline = buttonByText(target, '不连接服务器，离线使用');
    flushSync(() => offline.click());
    expect(onOffline).toHaveBeenCalledTimes(1);
  });
});
