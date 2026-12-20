import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MCP_DEFAULT_PORT,
  MCP_PORT_MAX,
  MCP_PORT_MIN,
  buildSseClientConfig,
  copySnippetText,
  maskToken,
  mcpEndpointUrl,
  mcpSseUrl,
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

  it('builds loopback endpoint URLs', () => {
    expect(mcpEndpointUrl(3927)).toBe('http://127.0.0.1:3927/mcp');
    expect(mcpSseUrl(3927)).toBe('http://127.0.0.1:3927/sse');
  });

  it('builds the exact SSE mcpServers JSON configuration', () => {
    const url = mcpSseUrl(3927);
    const text = buildSseClientConfig(url, 'znmcp_secret');
    expect(text).toBe(
      [
        '{',
        '  "mcpServers": {',
        '    "znotes": {',
        '      "type": "sse",',
        '      "url": "http://127.0.0.1:3927/sse",',
        '      "headers": { "Authorization": "Bearer znmcp_secret" }',
        '    }',
        '  }',
        '}',
      ].join('\n'),
    );
    expect(JSON.parse(text)).toEqual({
      mcpServers: {
        znotes: {
          type: 'sse',
          url: 'http://127.0.0.1:3927/sse',
          headers: { Authorization: 'Bearer znmcp_secret' },
        },
      },
    });
    expect(text).not.toContain('command');
    expect(text).not.toContain('--mcp-stdio');
  });

  it('json-escapes the URL and token values in the SSE configuration', () => {
    const token = 'znmcp_"quoted"\\slash';
    const text = buildSseClientConfig('http://127.0.0.1:4000/sse', `  ${token}  `);
    expect(() => JSON.parse(text)).not.toThrow();
    const parsed = JSON.parse(text);
    expect(parsed.mcpServers.znotes.url).toBe('http://127.0.0.1:4000/sse');
    expect(parsed.mcpServers.znotes.headers.Authorization).toBe(`Bearer ${token}`);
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
