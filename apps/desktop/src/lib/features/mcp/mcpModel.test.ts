import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MCP_DEFAULT_PORT,
  MCP_PORT_MAX,
  MCP_PORT_MIN,
  buildClaudeCodeCommand,
  buildCodexConfigToml,
  buildHttpClientConfig,
  buildStdioClientConfig,
  copySnippetText,
  maskToken,
  mcpEndpointUrl,
  mcpStatusLabel,
  validatePortInput,
} from './mcpModel';

const originalClipboard = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard');

afterEach(() => {
  vi.restoreAllMocks();
  if (originalClipboard) {
    Object.defineProperty(window.navigator, 'clipboard', originalClipboard);
  } else {
    delete (window.navigator as unknown as { clipboard?: unknown }).clipboard;
  }
});

describe('MCP model helpers', () => {
  it('validates the port input as an integer in 1024–65535', () => {
    expect(MCP_DEFAULT_PORT).toBe(3927);
    expect(validatePortInput('3927')).toEqual({ ok: true, port: 3927 });
    expect(validatePortInput(' 1024 ')).toEqual({ ok: true, port: MCP_PORT_MIN });
    expect(validatePortInput(String(MCP_PORT_MAX))).toEqual({ ok: true, port: MCP_PORT_MAX });
    expect(validatePortInput('')).toMatchObject({ ok: false });
    expect(validatePortInput('abc')).toMatchObject({ ok: false, error: '端口必须是数字' });
    expect(validatePortInput('3927.5')).toMatchObject({ ok: false });
    expect(validatePortInput('80')).toMatchObject({ ok: false });
    expect(validatePortInput('65536')).toMatchObject({ ok: false });
    expect(validatePortInput('-1')).toMatchObject({ ok: false });
  });

  it('masks tokens to the last four characters', () => {
    expect(maskToken('')).toBe('');
    expect(maskToken('abcd')).toBe('••••••••');
    expect(maskToken('znmcp_0123456789abcdef')).toBe('••••••••cdef');
    expect(maskToken('znmcp_0123456789abcdef')).not.toContain('0123456789');
  });

  it('builds loopback endpoint URLs and client snippets', () => {
    expect(mcpEndpointUrl(3927)).toBe('http://127.0.0.1:3927/mcp');

    const command = buildClaudeCodeCommand('http://127.0.0.1:3927/mcp', 'znmcp_secret');
    expect(command).toBe(
      'claude mcp add --transport http znotes http://127.0.0.1:3927/mcp --header "Authorization: Bearer znmcp_secret"',
    );

    const httpConfig = JSON.parse(
      buildHttpClientConfig('http://127.0.0.1:3927/mcp', 'znmcp_secret'),
    );
    expect(httpConfig).toEqual({
      mcpServers: {
        znotes: {
          type: 'http',
          url: 'http://127.0.0.1:3927/mcp',
          headers: { Authorization: 'Bearer znmcp_secret' },
        },
      },
    });

    const stdioConfig = JSON.parse(buildStdioClientConfig('C:\\Apps\\znotes-desktop.exe'));
    expect(stdioConfig).toEqual({
      mcpServers: {
        znotes: { command: 'C:\\Apps\\znotes-desktop.exe', args: ['--mcp-stdio'] },
      },
    });
    expect(JSON.parse(buildStdioClientConfig('')).mcpServers.znotes.command).toBe(
      'znotes-desktop.exe',
    );

    const toml = buildCodexConfigToml('C:\\Apps\\znotes-desktop.exe');
    expect(toml).toContain('[mcp_servers.znotes]');
    expect(toml).toContain('command = "C:\\\\Apps\\\\znotes-desktop.exe"');
    expect(toml).toContain('args = ["--mcp-stdio"]');
  });

  it('labels the channel status', () => {
    expect(mcpStatusLabel({ running: true, enabled: true })).toBe('运行中');
    expect(mcpStatusLabel({ running: false, enabled: true })).toBe('已开启，未运行');
    expect(mcpStatusLabel({ running: false, enabled: false })).toBe('已关闭');
    expect(mcpStatusLabel({ running: false, enabled: true, error: '端口被占用' })).toBe('启动失败');
  });

  it('copies text through the async clipboard and reports failures', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    await expect(copySnippetText('hello')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');

    writeText.mockRejectedValueOnce(new Error('denied'));
    delete (window.navigator as unknown as { clipboard?: unknown }).clipboard;
    const originalExec = document.execCommand;
    Object.defineProperty(document, 'execCommand', {
      value: undefined,
      configurable: true,
    });
    try {
      await expect(copySnippetText('hello')).resolves.toBe(false);
    } finally {
      Object.defineProperty(document, 'execCommand', {
        value: originalExec,
        configurable: true,
      });
    }
  });
});
