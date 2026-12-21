import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { McpStatusDto_Serialize, McpTestResultDto_Serialize } from '../../ipc/bindings';
import { SettingsStore } from '../../stores/settings';
import SettingsPage from '../settings/SettingsPage';
import type { SettingsApi } from '../settings/devicesApi';
import type { McpConfigUpdateInput } from './mcpApi';
import McpSettingsSection from './McpSettingsSection';
import { buildStreamableHttpClientConfig } from './mcpModel';

const TOKEN = 'znmcp_0123456789abcdef0123456789abcdef01234567';
const STUDIO_LABEL = 'Claude Desktop / Studio 配置（Streamable HTTP）';
const MCP_JSON_LABEL = 'MCP JSON（.mcp.json，Streamable HTTP）';

function makeStatus(overrides: Partial<McpStatusDto_Serialize> = {}): McpStatusDto_Serialize {
  return {
    available: true,
    running: false,
    enabled: false,
    port: 3927,
    actual_port: null,
    url: null,
    read_only: false,
    require_auth: false,
    token: TOKEN,
    token_hint: '••••••••4567',
    error: null,
    notice: null,
    executable_path: 'C:\\Apps\\znotes-desktop.exe',
    tools: [
      { name: 'read_note', description: '读取笔记正文', read_only: true },
      { name: 'update_note', description: '修改已有笔记', read_only: false },
    ],
    ...overrides,
  };
}

const RUNNING = makeStatus({
  running: true,
  enabled: true,
  actual_port: 3927,
  url: 'http://127.0.0.1:3927/mcp',
});

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.restoreAllMocks();
});

function mount(element: ReturnType<typeof createElement>) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(element));
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return target;
}

type MockedMcp = {
  status: ReturnType<typeof vi.fn>;
  updateConfig: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  regenerateToken: ReturnType<typeof vi.fn>;
  testConnection: ReturnType<typeof vi.fn>;
};

function fakeApi(overrides: Partial<MockedMcp> = {}): MockedMcp {
  const api: MockedMcp = {
    status: vi.fn(async () => makeStatus()),
    updateConfig: vi.fn(async (input: McpConfigUpdateInput) => {
      const base = makeStatus();
      const enabled = input.enabled ?? base.enabled;
      const port = input.port ?? base.port;
      const read_only = input.read_only ?? base.read_only;
      const require_auth = input.require_auth ?? base.require_auth;
      return {
        ...base,
        enabled,
        port,
        read_only,
        require_auth,
        running: enabled,
        actual_port: enabled ? port : null,
        url: enabled ? `http://127.0.0.1:${port}/mcp` : null,
      };
    }),
    start: vi.fn(),
    stop: vi.fn(),
    regenerateToken: vi.fn(async () =>
      makeStatus({
        token: 'znmcp_ffffffffffffffffffffffffffffffffffffffff',
        token_hint: '••••••••ffff',
      }),
    ),
    testConnection: vi.fn(
      async (): Promise<McpTestResultDto_Serialize> => ({
        ok: true,
        message: '连接成功，13 个工具可用',
        latency_ms: 12,
        tool_count: 13,
      }),
    ),
  };
  for (const key of Object.keys(overrides) as Array<keyof MockedMcp>) {
    const override = overrides[key];
    if (override) api[key] = override;
  }
  return api;
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

function buttonByAria(target: HTMLElement, label: string): HTMLButtonElement {
  const found = target.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error('no button with aria-label ' + label);
  return found;
}

function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('McpSettingsSection', () => {
  it('loads the disabled-by-default status, masked token and two Streamable HTTP configs without a tool list', async () => {
    const api = fakeApi();
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-status"]')).not.toBeNull());
    expect(api.status).toHaveBeenCalledTimes(1);
    const status = target.querySelector('[data-testid="mcp-status"]')!;
    expect(status.textContent).toBe('已关闭');
    expect(status.getAttribute('data-state')).toBe('stopped');
    expect(target.querySelector('[data-testid="mcp-url"]')?.textContent).toBe('未监听');
    const toggle = buttonByAria(target, '启用 MCP 通道');
    expect(toggle.getAttribute('role')).toBe('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.className).toContain('mcp-switch');
    expect(toggle.querySelector('.mcp-switch-thumb')).not.toBeNull();
    expect(target.querySelector('[data-testid="mcp-token"]')?.textContent).toBe('••••••••4567');
    expect(target.querySelector('[data-testid="mcp-token"]')?.textContent).not.toContain('znmcp_');

    // Tool list is gone from the settings UI.
    expect(target.querySelector('[data-testid="mcp-tool-list"]')).toBeNull();
    expect(target.textContent).not.toContain('可用工具');
    expect(target.textContent).not.toContain('read_note');

    // Exactly two copyable Streamable HTTP configurations; loopback needs no
    // auth by default so neither snippet carries an Authorization header.
    const expected = buildStreamableHttpClientConfig('http://127.0.0.1:3927/mcp', TOKEN);
    const studio = target.querySelector('[data-testid="mcp-snippet-studio"]')?.textContent ?? '';
    const mcpJson = target.querySelector('[data-testid="mcp-snippet-mcp-json"]')?.textContent ?? '';
    expect(studio).toBe(expected);
    expect(mcpJson).toBe(expected);
    expect(studio).toContain('"type": "http"');
    expect(studio).toContain('"url": "http://127.0.0.1:3927/mcp"');
    expect(studio).not.toContain('Authorization');
    expect(studio).not.toContain('headers');
    expect(studio).not.toContain(TOKEN);
    expect(studio).not.toContain('sse');
    expect(studio).not.toContain('/sse');
    expect(studio).not.toContain('--mcp-stdio');
    expect(studio).not.toContain('"command"');
    expect(JSON.parse(studio)).toEqual({
      mcpServers: {
        znotes: {
          type: 'http',
          url: 'http://127.0.0.1:3927/mcp',
        },
      },
    });
    expect(target.querySelectorAll('.mcp-config-card').length).toBe(2);
    expect(target.textContent).toContain(STUDIO_LABEL);
    expect(target.textContent).toContain(MCP_JSON_LABEL);
    expect(target.textContent).not.toContain('SSE');
    expect(target.textContent).not.toContain('SSE 端点');
    expect(target.textContent).toContain('Streamable HTTP 端点');
    expect(buttonByAria(target, `复制${STUDIO_LABEL}`)).toBeTruthy();
    expect(buttonByAria(target, `复制${MCP_JSON_LABEL}`)).toBeTruthy();
    // Test connection is disabled while the server is stopped.
    expect(buttonByText(target, '测试连接').disabled).toBe(true);
  });

  it('toggles the channel on, shows the running endpoint and allows testing the connection', async () => {
    const api = fakeApi();
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-status"]')).not.toBeNull());
    flushSync(() => buttonByAria(target, '启用 MCP 通道').click());
    await vi.waitFor(() => expect(api.updateConfig).toHaveBeenCalledWith({ enabled: true }));
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="mcp-status"]')?.textContent).toBe('运行中'),
    );
    expect(target.querySelector('[data-testid="mcp-url"]')?.textContent).toBe(
      'http://127.0.0.1:3927/mcp',
    );
    expect(target.querySelector('[data-testid="mcp-action-notice"]')?.textContent).toBe(
      'MCP 通道已开启',
    );
    expect(buttonByAria(target, '启用 MCP 通道').getAttribute('aria-checked')).toBe('true');

    const testButton = buttonByText(target, '测试连接');
    expect(testButton.disabled).toBe(false);
    flushSync(() => testButton.click());
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="mcp-test-result"]')?.textContent).toContain(
        '连接成功，13 个工具可用',
      ),
    );
    expect(target.querySelector('[data-testid="mcp-test-result"]')?.textContent).toContain('12 ms');
    expect(api.testConnection).toHaveBeenCalledTimes(1);
  });

  it('reports a failed connection test', async () => {
    const api = fakeApi({
      status: vi.fn(async () => RUNNING),
      testConnection: vi.fn(async () => ({
        ok: false,
        message: '访问令牌校验失败（HTTP 401）',
        latency_ms: null,
        tool_count: null,
      })),
    });
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(buttonByText(target, '测试连接').disabled).toBe(false));
    flushSync(() => buttonByText(target, '测试连接').click());
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="mcp-test-result"]')?.textContent).toBe(
        '访问令牌校验失败（HTTP 401）',
      ),
    );
    expect(target.querySelector('[data-testid="mcp-test-result"]')?.getAttribute('role')).toBe(
      'alert',
    );
  });

  it('validates the port locally and saves a valid port', async () => {
    const api = fakeApi({ status: vi.fn(async () => RUNNING) });
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-status"]')).not.toBeNull());
    const input = target.querySelector<HTMLInputElement>('input[aria-label="MCP 端口"]')!;
    expect(input.value).toBe('3927');

    flushSync(() => typeInto(input, '80'));
    flushSync(() => buttonByText(target, '保存端口').click());
    expect(target.querySelector('[data-testid="mcp-port-error"]')?.textContent).toContain('1024');
    expect(api.updateConfig).not.toHaveBeenCalled();

    flushSync(() => typeInto(input, '4000'));
    expect(target.querySelector('[data-testid="mcp-port-error"]')).toBeNull();
    flushSync(() => buttonByText(target, '保存端口').click());
    await vi.waitFor(() => expect(api.updateConfig).toHaveBeenCalledWith({ port: 4000 }));
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="mcp-action-notice"]')?.textContent).toBe(
        '端口已保存',
      ),
    );
    expect(input.value).toBe('4000');
  });

  it('shows port-conflict fallback and uses the actual port in the Streamable HTTP config', async () => {
    const api = fakeApi({
      status: vi.fn(async () =>
        makeStatus({
          enabled: true,
          running: true,
          actual_port: 3928,
          url: 'http://127.0.0.1:3928/mcp',
          notice: '端口 3927 已被占用，已自动改用 3928',
        }),
      ),
    });
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-notice"]')).not.toBeNull());
    expect(target.querySelector('[data-testid="mcp-notice"]')?.textContent).toContain('3928');
    expect(target.querySelector('[data-testid="mcp-actual-port"]')?.textContent).toContain('3928');
    const studio = JSON.parse(
      target.querySelector('[data-testid="mcp-snippet-studio"]')?.textContent ?? '{}',
    );
    expect(studio.mcpServers.znotes.type).toBe('http');
    expect(studio.mcpServers.znotes.url).toBe('http://127.0.0.1:3928/mcp');
    expect(target.querySelector('.mcp-inline-code')?.textContent).toBe(
      'http://127.0.0.1:3928/mcp',
    );
  });

  it('displays a start error returned in the status', async () => {
    const api = fakeApi({
      status: vi.fn(async () =>
        makeStatus({
          enabled: true,
          running: false,
          error: '端口 3927 及后续 10 个端口均被占用，无法启动 MCP 服务',
        }),
      ),
    });
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-status-error"]')).not.toBeNull());
    expect(target.querySelector('[data-testid="mcp-status"]')?.textContent).toBe('启动失败');
    expect(target.querySelector('[data-testid="mcp-status-error"]')?.textContent).toContain(
      '均被占用',
    );
  });

  it('switches between read-only and read-write modes', async () => {
    const api = fakeApi({ status: vi.fn(async () => RUNNING) });
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-status"]')).not.toBeNull());
    const readOnly = buttonByText(target, '只读');
    const readWrite = buttonByText(target, '可读写');
    expect(readOnly.getAttribute('aria-pressed')).toBe('false');
    expect(readWrite.getAttribute('aria-pressed')).toBe('true');
    flushSync(() => readOnly.click());
    await vi.waitFor(() => expect(api.updateConfig).toHaveBeenCalledWith({ read_only: true }));
    await vi.waitFor(() => expect(buttonByText(target, '只读').getAttribute('aria-pressed')).toBe('true'));
    expect(buttonByText(target, '可读写').getAttribute('aria-pressed')).toBe('false');
    expect(target.querySelector('[data-testid="mcp-action-notice"]')?.textContent).toBe(
      '已切换为只读模式',
    );
  });

  it('reveals the token and regenerates it back to a masked display', async () => {
    const api = fakeApi({ status: vi.fn(async () => RUNNING) });
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-token"]')).not.toBeNull());
    expect(target.querySelector('[data-testid="mcp-token"]')?.textContent).toBe('••••••••4567');
    flushSync(() => buttonByAria(target, '显示令牌').click());
    expect(target.querySelector('[data-testid="mcp-token"]')?.textContent).toBe(TOKEN);
    flushSync(() => buttonByAria(target, '隐藏令牌').click());
    expect(target.querySelector('[data-testid="mcp-token"]')?.textContent).toBe('••••••••4567');

    flushSync(() => buttonByAria(target, '显示令牌').click());
    flushSync(() => buttonByText(target, '重新生成令牌').click());
    await vi.waitFor(() => expect(api.regenerateToken).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="mcp-action-notice"]')?.textContent).toContain(
        '旧令牌立即失效',
      ),
    );
    expect(target.querySelector('[data-testid="mcp-token"]')?.textContent).toBe('••••••••ffff');
  });

  it('copies both Streamable HTTP configurations to the clipboard', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const api = fakeApi({ status: vi.fn(async () => RUNNING) });
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-snippet-studio"]')).not.toBeNull());
    const expected = buildStreamableHttpClientConfig('http://127.0.0.1:3927/mcp', TOKEN);
    const studioCopy = buttonByAria(target, `复制${STUDIO_LABEL}`);
    flushSync(() => studioCopy.click());
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toBe(expected);
    await vi.waitFor(() => expect(buttonByAria(target, `复制${STUDIO_LABEL}`).textContent?.trim()).toBe('已复制'));

    const jsonCopy = buttonByAria(target, `复制${MCP_JSON_LABEL}`);
    flushSync(() => jsonCopy.click());
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText.mock.calls[1][0]).toBe(expected);
    await vi.waitFor(() => expect(buttonByAria(target, `复制${MCP_JSON_LABEL}`).textContent?.trim()).toBe('已复制'));
  });


  it('defaults token protection off and toggles require_auth through updateConfig', async () => {
    const api = fakeApi({ status: vi.fn(async () => RUNNING) });
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-status"]')).not.toBeNull());
    const authSwitch = target.querySelector<HTMLButtonElement>(
      '[data-testid="mcp-require-auth-switch"]',
    )!;
    expect(authSwitch.getAttribute('role')).toBe('switch');
    expect(authSwitch.getAttribute('aria-checked')).toBe('false');
    expect(authSwitch.getAttribute('aria-label')).toBe('需要访问令牌');
    expect(target.textContent).toContain('默认仅本机回环访问，不需要鉴权');

    flushSync(() => authSwitch.click());
    await vi.waitFor(() => expect(api.updateConfig).toHaveBeenCalledWith({ require_auth: true }));
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="mcp-action-notice"]')?.textContent).toBe(
        '已开启访问令牌保护',
      ),
    );
    expect(authSwitch.getAttribute('aria-checked')).toBe('true');
    const withAuth =
      target.querySelector('[data-testid="mcp-snippet-studio"]')?.textContent ?? '';
    expect(withAuth).toContain(`"headers": { "Authorization": "Bearer ${TOKEN}" }`);
    expect(JSON.parse(withAuth).mcpServers.znotes.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
    });

    flushSync(() => authSwitch.click());
    await vi.waitFor(() => expect(api.updateConfig).toHaveBeenLastCalledWith({ require_auth: false }));
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="mcp-action-notice"]')?.textContent).toBe(
        '已关闭访问令牌保护',
      ),
    );
    expect(authSwitch.getAttribute('aria-checked')).toBe('false');
    const withoutAuth =
      target.querySelector('[data-testid="mcp-snippet-studio"]')?.textContent ?? '';
    expect(withoutAuth).not.toContain('Authorization');
  });

  it('copies the full token even while it is masked', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const api = fakeApi({ status: vi.fn(async () => RUNNING) });
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-token"]')).not.toBeNull());
    // Token stays masked on screen.
    expect(target.querySelector('[data-testid="mcp-token"]')?.textContent).toBe('••••••••4567');
    const copyButton = buttonByAria(target, '复制令牌');
    expect(copyButton.getAttribute('data-testid')).toBe('mcp-copy-token');
    flushSync(() => copyButton.click());
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toBe(TOKEN);
    expect(writeText.mock.calls[0][0]).not.toContain('•');
    await vi.waitFor(() =>
      expect(target.querySelector('[data-testid="mcp-copy-token"]')?.textContent?.trim()).toBe(
        '已复制',
      ),
    );
    expect(target.querySelector('[data-testid="mcp-token"]')?.textContent).toBe('••••••••4567');
  });

  it('shows a copy error when the clipboard is unavailable', async () => {
    Object.defineProperty(window.navigator, 'clipboard', {
      value: undefined,
      configurable: true,
    });
    const originalExec = document.execCommand;
    Object.defineProperty(document, 'execCommand', { value: undefined, configurable: true });
    try {
      const api = fakeApi({ status: vi.fn(async () => RUNNING) });
      const target = mount(createElement(McpSettingsSection, { api }));
      await vi.waitFor(() =>
        expect(target.querySelector('[data-testid="mcp-snippet-studio"]')).not.toBeNull(),
      );
      flushSync(() => buttonByAria(target, `复制${STUDIO_LABEL}`).click());
      await vi.waitFor(() =>
        expect(target.querySelector('[data-testid="mcp-action-error"]')?.textContent).toContain(
          '复制失败',
        ),
      );
    } finally {
      Object.defineProperty(document, 'execCommand', { value: originalExec, configurable: true });
    }
  });

  it('shows a load error with a retry action', async () => {
    const api = fakeApi();
    api.status.mockRejectedValueOnce(new Error('尚未打开笔记库'));
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.textContent).toContain('尚未打开笔记库'));
    flushSync(() => buttonByText(target, '重试').click());
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-status"]')).not.toBeNull());
    expect(api.status).toHaveBeenCalledTimes(2);
  });

  it('shows an unavailable notice when no vault is open', async () => {
    const api = fakeApi({ status: vi.fn(async () => makeStatus({ available: false, token: '', token_hint: '' })) });
    const target = mount(createElement(McpSettingsSection, { api }));
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-unavailable"]')).not.toBeNull());
    expect(buttonByAria(target, '启用 MCP 通道').disabled).toBe(true);
  });

  it('is mounted lazily from a dedicated MCP tab on the settings page', async () => {
    const mcp = fakeApi({ status: vi.fn(async () => RUNNING) });
    const settingsApi = {
      accountInfo: vi.fn(async () => ({
        signed_in: false,
        email: null,
        user_id: null,
        device_id: null,
        server_url: null,
        device_name: 'x',
        platform: 'windows',
      })),
      listDevices: vi.fn(async () => []),
      attachmentUsage: vi.fn(async () => ({ total_bytes: 0, total_count: 0, kinds: [], top_notes: [] })),
      appInfo: vi.fn(async () => ({ version: '0.1.0', build_time: 1 })),
    } as unknown as SettingsApi;
    const target = mount(
      createElement(SettingsPage, {
        settings: new SettingsStore(null),
        api: settingsApi,
        mcpApi: mcp,
      }),
    );
    const tab = Array.from(target.querySelectorAll('nav button')).find(
      (button) => button.textContent?.trim() === 'MCP',
    ) as HTMLButtonElement | undefined;
    expect(tab).toBeTruthy();
    expect(mcp.status).not.toHaveBeenCalled();
    flushSync(() => tab!.click());
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-settings"]')).not.toBeNull());
    await vi.waitFor(() => expect(target.querySelector('[data-testid="mcp-status"]')?.textContent).toBe('运行中'));
    expect(mcp.status).toHaveBeenCalledTimes(1);
  });
});
