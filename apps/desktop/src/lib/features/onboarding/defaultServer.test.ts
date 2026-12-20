import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SERVER_URL,
  browserBaseUrl,
  normalizeServerUrl,
  safeAuthorizeUrl,
  validateServerUrl,
} from './defaultServer';
import {
  LOGIN_GATE_OFFLINE_KEY,
  clearLoginGateOffline,
  readLoginGateOffline,
  shouldShowLoginGate,
  writeLoginGateOffline,
} from './loginGateState';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    data,
  };
}

describe('default server configuration', () => {
  it('falls back to the local development server when no build-time value is set', () => {
    expect(DEFAULT_SERVER_URL).toBe('ws://127.0.0.1:8787');
  });

  it('normalises addresses: trims, maps http(s) to ws(s) and drops trailing slashes', () => {
    expect(normalizeServerUrl('  ws://127.0.0.1:8787/  ')).toBe('ws://127.0.0.1:8787');
    expect(normalizeServerUrl('http://127.0.0.1:8787/')).toBe('ws://127.0.0.1:8787');
    expect(normalizeServerUrl('https://notes.example.com/')).toBe('wss://notes.example.com');
    expect(normalizeServerUrl('HTTPS://Notes.Example.com/prefix/')).toBe(
      'wss://notes.example.com/prefix',
    );
    expect(normalizeServerUrl('wss://notes.example.com')).toBe('wss://notes.example.com');
  });

  it('rejects empty and malformed addresses', () => {
    for (const bad of [
      '',
      '   ',
      '127.0.0.1:8787',
      'ftp://example.com',
      'ws://',
      'ws://user:pass@example.com',
      'ws://example.com/?x=1',
      'ws://exa mple.com',
    ]) {
      expect(normalizeServerUrl(bad), bad).toBeNull();
    }
  });

  it('returns readable Chinese errors from validateServerUrl', () => {
    expect(validateServerUrl('')).toEqual({ ok: false, error: '请填写服务器地址' });
    const invalid = validateServerUrl('not-a-server');
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toContain('服务器地址格式不正确');
    }
    expect(validateServerUrl('https://notes.example.com/')).toEqual({
      ok: true,
      url: 'wss://notes.example.com',
    });
  });

  it('builds the browser base URL and only accepts same-origin http(s) /authorize URLs', () => {
    expect(browserBaseUrl('ws://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(browserBaseUrl('wss://notes.example.com')).toBe('https://notes.example.com');
    expect(browserBaseUrl('bad')).toBeNull();

    expect(safeAuthorizeUrl('http://127.0.0.1:8787/authorize?code=ABCD1234')).toBe(
      'http://127.0.0.1:8787/authorize?code=ABCD1234',
    );
    expect(safeAuthorizeUrl('https://notes.example.com/authorize?code=ABCD1234')).toBe(
      'https://notes.example.com/authorize?code=ABCD1234',
    );
    for (const bad of [
      'javascript:alert(1)',
      'file:///authorize',
      'http://user:pass@example.com/authorize',
      'http://example.com/other?code=ABCD1234',
      'ws://127.0.0.1:8787/authorize',
      '',
    ]) {
      expect(safeAuthorizeUrl(bad), bad).toBeNull();
    }
  });
});

describe('login gate decision and offline preference', () => {
  it('shows the gate only for a brand-new, never-configured, non-offline account', () => {
    expect(shouldShowLoginGate({ signed_in: false, server_url: null }, false)).toBe(true);
    expect(shouldShowLoginGate({ signed_in: false, server_url: '' }, false)).toBe(true);
    // Signed in, previously configured (signed out after login) or offline: never.
    expect(shouldShowLoginGate({ signed_in: true, server_url: null }, false)).toBe(false);
    expect(shouldShowLoginGate({ signed_in: false, server_url: 'ws://127.0.0.1:8787' }, false)).toBe(false);
    expect(shouldShowLoginGate({ signed_in: false, server_url: null }, true)).toBe(false);
    expect(shouldShowLoginGate(null, false)).toBe(false);
  });

  it('remembers the offline choice under znotes.loginGate.offline', () => {
    const storage = memoryStorage();
    expect(LOGIN_GATE_OFFLINE_KEY).toBe('znotes.loginGate.offline');
    expect(readLoginGateOffline(storage)).toBe(false);
    writeLoginGateOffline(storage);
    expect(storage.data.get('znotes.loginGate.offline')).toBe('1');
    expect(readLoginGateOffline(storage)).toBe(true);
    clearLoginGateOffline(storage);
    expect(readLoginGateOffline(storage)).toBe(false);
  });
});
