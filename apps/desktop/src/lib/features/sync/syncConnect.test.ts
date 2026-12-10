import { describe, expect, it } from 'vitest';

import { normalizeConnectInput, validateConnectInput } from './syncConnect';

describe('normalizeConnectInput', () => {
  it('trims both fields', () => {
    expect(normalizeConnectInput('  ws://host:1  ', '  za1.a.b  ')).toEqual({
      serverUrl: 'ws://host:1',
      token: 'za1.a.b',
    });
  });
});

describe('validateConnectInput', () => {
  it('requires a server URL', () => {
    expect(validateConnectInput('', 'token')).toMatch(/服务器地址/);
    expect(validateConnectInput('   ', 'token')).toMatch(/服务器地址/);
  });

  it('requires a ws:// or wss:// scheme', () => {
    expect(validateConnectInput('http://host', 'token')).toMatch(/ws:\/\//);
    expect(validateConnectInput('host:8080', 'token')).toMatch(/ws:\/\//);
  });

  it('requires a host after the scheme', () => {
    expect(validateConnectInput('ws://', 'token')).toMatch(/主机/);
    expect(validateConnectInput('wss:///sync', 'token')).toMatch(/主机/);
  });

  it('requires a token', () => {
    expect(validateConnectInput('ws://host:8080', '')).toMatch(/令牌/);
  });

  it('accepts a well-formed ws and wss URL', () => {
    expect(validateConnectInput('ws://127.0.0.1:8080/sync', 'za1.a.b')).toBeNull();
    expect(validateConnectInput('wss://sync.example.com', 'zs1.a.b')).toBeNull();
    expect(validateConnectInput('ws://[::1]:9000', 'token')).toBeNull();
  });
});
