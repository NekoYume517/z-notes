import { beforeEach, describe, expect, it } from 'vitest';

import {
  SESSION_REFRESH_AGE_MS,
  clearSession,
  fetchRegistrationMode,
  loadSession,
  refreshSession,
  refreshSessionSingleFlight,
  registerAccount,
  requestEmailCode,
  saveSession,
  sessionNeedsRefresh,
  type FetchLike,
  type Session,
} from './auth';

const NOW = 1_800_000_000_000;

function staleSession(ageMs: number = SESSION_REFRESH_AGE_MS + 60_000): Session {
  return {
    access: 'za1.old',
    refresh: 'zr1.old',
    userId: 'user-1',
    email: 'u@example.com',
    deviceId: 'web-device',
    serverUrl: 'http://127.0.0.1:8787',
    issuedAt: NOW - ageMs,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const TOKENS = {
  access_token: 'za1.new',
  refresh_token: 'zr1.new',
  token_type: 'Bearer',
  expires_in: 900,
  user_id: 'user-1',
  device_id: 'web-device',
};

beforeEach(() => {
  clearSession();
});

describe('session issue stamp', () => {
  it('treats a session saved without issuedAt as stale', () => {
    localStorage.setItem(
      'znotes.web.session',
      JSON.stringify({
        access: 'za1.legacy',
        refresh: 'zr1.legacy',
        userId: 'user-1',
        email: 'u@example.com',
        deviceId: 'web-device',
        serverUrl: 'http://127.0.0.1:8787',
      }),
    );
    const loaded = loadSession();
    expect(loaded?.issuedAt).toBe(0);
    expect(sessionNeedsRefresh(loaded!)).toBe(true);
  });

  it('keeps a fresh session and flags one older than twelve minutes', () => {
    expect(sessionNeedsRefresh({ issuedAt: NOW - 60_000 }, NOW)).toBe(false);
    expect(sessionNeedsRefresh({ issuedAt: NOW - SESSION_REFRESH_AGE_MS + 1_000 }, NOW)).toBe(false);
    expect(sessionNeedsRefresh({ issuedAt: NOW - SESSION_REFRESH_AGE_MS }, NOW)).toBe(true);
    expect(sessionNeedsRefresh({ issuedAt: 0 }, NOW)).toBe(true);
  });

  it('records issuedAt when a session is refreshed', async () => {
    const fetchImpl: FetchLike = async () => jsonResponse(TOKENS);
    const before = Date.now();
    const next = await refreshSession(staleSession(), fetchImpl);
    expect(next.access).toBe('za1.new');
    expect(next.refresh).toBe('zr1.new');
    expect(next.issuedAt).toBeGreaterThanOrEqual(before);
    expect(sessionNeedsRefresh(next)).toBe(false);
    expect(loadSession()?.access).toBe('za1.new');
  });
});

describe('single-flight refresh', () => {
  it('sends one /api/auth/refresh for concurrent callers', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async (url) => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(url).toBe('http://127.0.0.1:8787/api/auth/refresh');
      return jsonResponse(TOKENS);
    };
    const session = await refreshSessionSingleFlight(staleSession(), fetchImpl);
    expect(session.access).toBe('za1.new');
    expect(calls).toBe(1);
  });

  it('lets concurrent callers share one in-flight request and reuse the rotated stored session', async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      await gate;
      return jsonResponse(TOKENS);
    };
    const old = staleSession();
    const pending = [
      refreshSessionSingleFlight(old, fetchImpl),
      refreshSessionSingleFlight(old, fetchImpl),
      refreshSessionSingleFlight(old, fetchImpl),
    ];
    release?.();
    const results = await Promise.all(pending);
    expect(calls).toBe(1);
    expect(results.map((s) => s.access)).toEqual(['za1.new', 'za1.new', 'za1.new']);
    expect(loadSession()?.access).toBe('za1.new');

    // A caller still holding the rotated-away refresh token gets the stored
    // session without hitting the server again (reuse would revoke the device).
    const late = await refreshSessionSingleFlight(old, fetchImpl);
    expect(late.access).toBe('za1.new');
    expect(calls).toBe(1);
  });

  it('clears the session on a rejected refresh token', async () => {
    const fetchImpl: FetchLike = async () =>
      jsonResponse({ error: 'invalid_credentials', message: 'bad' }, 401);
    saveSession(staleSession());
    await expect(refreshSession(staleSession(), fetchImpl)).rejects.toMatchObject({
      code: 'session_expired',
    });
    expect(loadSession()).toBeNull();
  });

  it('clears the session when the server reports refresh-token reuse', async () => {
    const fetchImpl: FetchLike = async () =>
      jsonResponse({ error: 'token_reuse', message: 'reused' }, 401);
    saveSession(staleSession());
    await expect(refreshSession(staleSession(), fetchImpl)).rejects.toMatchObject({
      code: 'session_expired',
    });
    expect(loadSession()).toBeNull();
  });

  it('keeps the session on a network failure so a later attempt can succeed', async () => {
    const original = staleSession();
    saveSession(original);
    const offline: FetchLike = async () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(refreshSession(original, offline)).rejects.toMatchObject({
      code: 'network_error',
      transient: true,
    });
    expect(loadSession()?.refresh).toBe('zr1.old');
  });

  it('keeps the session on a server hiccup (5xx) and allows a retry', async () => {
    const original = staleSession();
    saveSession(original);
    let calls = 0;
    const flaky: FetchLike = async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ error: 'busy' }, 503);
      return jsonResponse(TOKENS);
    };
    await expect(refreshSession(original, flaky)).rejects.toMatchObject({ transient: true });
    expect(loadSession()?.refresh).toBe('zr1.old');
    const next = await refreshSessionSingleFlight(original, flaky);
    expect(next.access).toBe('za1.new');
    expect(calls).toBe(2);
  });
});

describe('registration mode and registration payloads', () => {
  it('reads registration_mode from /api/setup/status and falls back to open', async () => {
    const seen: string[] = [];
    const status = (body: unknown, ok = true): FetchLike => async input => {
      seen.push(input);
      return jsonResponse(body, ok ? 200 : 500);
    };
    await expect(
      fetchRegistrationMode('http://127.0.0.1:8787', status({ registration_mode: 'invite' })),
    ).resolves.toBe('invite');
    await expect(
      fetchRegistrationMode('http://127.0.0.1:8787', status({ registration_mode: 'email_code' })),
    ).resolves.toBe('email_code');
    await expect(
      fetchRegistrationMode('http://127.0.0.1:8787', status({ registration_mode: 'weird' })),
    ).resolves.toBe('open');
    await expect(
      fetchRegistrationMode('http://127.0.0.1:8787', status({ error: 'x' }, false)),
    ).resolves.toBe('open');
    const offline: FetchLike = async () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(fetchRegistrationMode('http://127.0.0.1:8787', offline)).resolves.toBe('open');
    expect(seen[0]).toBe('http://127.0.0.1:8787/api/setup/status');
  });

  it('sends invite_code / email_code only when provided', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl: FetchLike = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({ status: 'ok' });
    };
    await registerAccount('a@example.com', 'password123', {
      serverUrl: 'http://127.0.0.1:8787',
      fetchImpl,
    });
    await registerAccount('a@example.com', 'password123', {
      serverUrl: 'http://127.0.0.1:8787',
      fetchImpl,
      inviteCode: '  INVITE-1 ',
    });
    await registerAccount('a@example.com', 'password123', {
      serverUrl: 'http://127.0.0.1:8787',
      fetchImpl,
      emailCode: ' 123456 ',
    });
    expect(bodies[0]).toEqual({ email: 'a@example.com', password: 'password123' });
    expect(bodies[1]).toEqual({
      email: 'a@example.com',
      password: 'password123',
      invite_code: 'INVITE-1',
    });
    expect(bodies[2]).toEqual({
      email: 'a@example.com',
      password: 'password123',
      email_code: '123456',
    });
  });

  it('surfaces server errors when requesting an email verification code', async () => {
    const urls: string[] = [];
    await requestEmailCode('a@example.com', {
      serverUrl: 'http://127.0.0.1:8787',
      fetchImpl: async (input, init) => {
        urls.push(input);
        expect(JSON.parse(String(init?.body))).toEqual({ email: 'a@example.com' });
        return jsonResponse({ status: 'ok' });
      },
    });
    expect(urls).toEqual(['http://127.0.0.1:8787/api/auth/email-code']);
    await expect(
      requestEmailCode('a@example.com', {
        serverUrl: 'http://127.0.0.1:8787',
        fetchImpl: async () =>
          jsonResponse({ error: 'smtp_not_configured', message: '未配置 SMTP' }, 400),
      }),
    ).rejects.toMatchObject({ code: 'smtp_not_configured', message: '未配置 SMTP' });
  });
});
