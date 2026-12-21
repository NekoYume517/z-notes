import { describe, expect, it, vi } from 'vitest';
import { createMcpApi, describeMcpError } from './mcpApi';

function fakeStatus() {
  return {
    available: true,
    running: true,
    enabled: true,
    port: 3927,
    actual_port: 3927,
    url: 'http://127.0.0.1:3927/mcp',
    read_only: false,
    require_auth: false,
    token: 'znmcp_token',
    token_hint: '••••••••oken',
    error: null,
    notice: null,
    executable_path: 'znotes-desktop.exe',
    tools: [],
  };
}

describe('createMcpApi', () => {
  it('unwraps command envelopes and fills omitted update fields with null', async () => {
    const status = fakeStatus();
    const bindings = {
      mcpServerStatus: vi.fn(async () => status),
      mcpServerUpdateConfig: vi.fn(async () => ({ status: 'ok', data: status })),
      mcpServerStart: vi.fn(async () => ({ status: 'ok', data: status })),
      mcpServerStop: vi.fn(async () => ({ status: 'ok', data: status })),
      mcpServerRegenerateToken: vi.fn(async () => ({ status: 'ok', data: status })),
      mcpServerTest: vi.fn(async () => ({
        status: 'ok',
        data: { ok: true, message: '连接成功', latency_ms: 5, tool_count: 13 },
      })),
    };
    const api = createMcpApi(bindings as never);
    await expect(api.status()).resolves.toEqual(status);
    await expect(api.updateConfig({ enabled: true })).resolves.toEqual(status);
    expect(bindings.mcpServerUpdateConfig).toHaveBeenCalledWith({
      enabled: true,
      port: null,
      read_only: null,
      require_auth: null,
    });
    await expect(api.updateConfig({ port: 4000, read_only: true })).resolves.toEqual(status);
    expect(bindings.mcpServerUpdateConfig).toHaveBeenLastCalledWith({
      enabled: null,
      port: 4000,
      read_only: true,
      require_auth: null,
    });
    await expect(api.updateConfig({ require_auth: true })).resolves.toEqual(status);
    expect(bindings.mcpServerUpdateConfig).toHaveBeenLastCalledWith({
      enabled: null,
      port: null,
      read_only: null,
      require_auth: true,
    });
    await expect(api.regenerateToken()).resolves.toEqual(status);
    await expect(api.testConnection()).resolves.toMatchObject({ ok: true, tool_count: 13 });
  });

  it('throws readable errors from the error envelope', async () => {
    const bindings = {
      mcpServerUpdateConfig: vi.fn(async () => ({
        status: 'error',
        error: { code: 'INVALID_QUERY', message: '端口必须在 1024–65535 之间', detail: 'bad port' },
      })),
    };
    const api = createMcpApi(bindings as never);
    await expect(api.updateConfig({ port: 80 })).rejects.toThrow(
      '端口必须在 1024–65535 之间（bad port）',
    );
    expect(describeMcpError(new Error('boom'))).toBe('boom');
    expect(describeMcpError({ message: 'msg', detail: 'd' })).toBe('msg（d）');
    expect(describeMcpError('plain')).toBe('plain');
  });
});
