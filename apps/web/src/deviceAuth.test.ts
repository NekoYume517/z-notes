import { beforeEach, describe, expect, it } from 'vitest';
import { clearSession, saveSession, type Session } from './lib/auth';
import { configureBridge, invoke } from './lib/bridge';
import { createDeviceAuthApi, type DeviceAuthHost } from './lib/deviceAuth';
import { MemoryCache } from './lib/cache';

const ORIGIN = 'http://127.0.0.1:8787';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'u@example.com',
  deviceId: 'web-device',
  serverUrl: ORIGIN,
  issuedAt: Date.now(),
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface Seen {
  url: string;
  method: string;
  authorization: string | null;
  body: unknown;
}

function record(url: string, init?: RequestInit): Seen {
  const headers = new Headers(init?.headers);
  return {
    url,
    method: init?.method ?? 'GET',
    authorization: headers.get('authorization'),
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  };
}

beforeEach(() => {
  clearSession();
});

describe('device authorization browser client', () => {
  it('reads a pending request and approves it with the account bearer token', async () => {
    const seen: Seen[] = [];
    const host: DeviceAuthHost = {
      fetchImpl: async (url, init) => {
        seen.push(record(url, init));
        if (url.includes('/api/auth/device/request')) {
          return jsonResponse({
            state: 'pending',
            user_code: 'ABCD-1234',
            application: 'Z-Notes 桌面客户端',
            expires_in: 500,
            device_name: 'DESKTOP-TEST',
            platform: 'windows',
          });
        }
        return jsonResponse({ status: 'approved' });
      },
      origin: ORIGIN,
      getSession: () => ({ ...SESSION }),
      setSession: () => {},
      onSessionLost: () => {},
    };
    const api = createDeviceAuthApi(host);
    const info = await api.request('ABCD1234');
    expect(info.state).toBe('pending');
    expect(info.application).toBe('Z-Notes 桌面客户端');
    expect(seen[0].url).toBe(`${ORIGIN}/api/auth/device/request?code=ABCD1234`);
    expect(seen[0].method).toBe('GET');
    expect(seen[0].authorization).toBe('Bearer za1.access');

    const approved = await api.approve('ABCD1234', true);
    expect(approved.status).toBe('approved');
    expect(seen[1].url).toBe(`${ORIGIN}/api/auth/device/approve`);
    expect(seen[1].method).toBe('POST');
    expect(seen[1].authorization).toBe('Bearer za1.access');
    expect(seen[1].body).toEqual({ user_code: 'ABCD1234', approve: true });
  });

  it('refreshes once on 401 and replays the request with the new token', async () => {
    let current = { ...SESSION };
    const urls: string[] = [];
    const host: DeviceAuthHost = {
      fetchImpl: async (url, init) => {
        urls.push(url);
        if (url.endsWith('/api/auth/refresh')) {
          return jsonResponse({
            access_token: 'za1.new',
            refresh_token: 'zr1.new',
            token_type: 'Bearer',
            expires_in: 900,
            user_id: 'user-1',
            device_id: 'web-device',
          });
        }
        const headers = new Headers(init?.headers);
        if (urls.filter(entry => entry.includes('/api/auth/device/request')).length === 1) {
          return jsonResponse({ error: 'invalid_token', message: 'expired' }, 401);
        }
        expect(headers.get('authorization')).toBe('Bearer za1.new');
        return jsonResponse({
          state: 'pending',
          user_code: 'ABCD-1234',
          application: 'Z-Notes 桌面客户端',
          expires_in: 500,
        });
      },
      origin: ORIGIN,
      getSession: () => current,
      setSession: session => {
        if (session) current = session;
      },
      onSessionLost: () => {},
    };
    const info = await createDeviceAuthApi(host).request('ABCD1234');
    expect(info.state).toBe('pending');
    expect(current.access).toBe('za1.new');
    expect(urls).toEqual([
      `${ORIGIN}/api/auth/device/request?code=ABCD1234`,
      `${ORIGIN}/api/auth/refresh`,
      `${ORIGIN}/api/auth/device/request?code=ABCD1234`,
    ]);
  });

  it('maps expired flows and requires a session', async () => {
    const host: DeviceAuthHost = {
      fetchImpl: async () => jsonResponse({ error: 'flow_expired', message: '授权已过期' }, 410),
      origin: ORIGIN,
      getSession: () => ({ ...SESSION }),
      setSession: () => {},
      onSessionLost: () => {},
    };
    await expect(createDeviceAuthApi(host).request('ABCD1234')).rejects.toMatchObject({
      code: 'flow_expired',
      message: '授权已过期',
    });

    let lost = 0;
    const anonymous: DeviceAuthHost = {
      fetchImpl: async () => jsonResponse({}),
      origin: ORIGIN,
      getSession: () => null,
      setSession: () => {},
      onSessionLost: () => {
        lost += 1;
      },
    };
    await expect(createDeviceAuthApi(anonymous).request('ABCD1234')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(lost).toBe(0);
  });
});

describe('web bridge fallbacks for desktop-only browser login commands', () => {
  it('rejects desktop device-authorization commands with a readable error', async () => {
    saveSession({ ...SESSION });
    configureBridge({
      fetchImpl: async () => jsonResponse({ status: 'ok', data: null }),
      cache: new MemoryCache(),
      origin: ORIGIN,
    });
    await expect(invoke('account_browser_login_start', { serverUrl: 'ws://127.0.0.1:8787' })).rejects.toMatchObject({
      code: 'INVALID_QUERY',
      message: '网页端已通过当前会话登录，无需浏览器授权',
    });
    await expect(invoke('open_browser_url', { url: 'file:///etc/passwd' })).rejects.toMatchObject({
      code: 'INVALID_QUERY',
    });
    clearSession();
  });
});
