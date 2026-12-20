/**
 * Pure helpers for the MCP settings section: port validation, token masking,
 * client configuration snippets and clipboard fallback.
 */

export const MCP_PORT_MIN = 1024;
export const MCP_PORT_MAX = 65535;
export const MCP_DEFAULT_PORT = 3927;

export type PortValidation =
  | { ok: true; port: number; error?: undefined }
  | { ok: false; port?: undefined; error: string };

/** Validate the port input field (integer in 1024–65535). */
export function validatePortInput(raw: string): PortValidation {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: '请输入端口号（1024–65535）' };
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: '端口必须是数字' };
  const port = Number(trimmed);
  if (!Number.isSafeInteger(port) || port < MCP_PORT_MIN || port > MCP_PORT_MAX) {
    return { ok: false, error: `端口必须在 ${MCP_PORT_MIN}–${MCP_PORT_MAX} 之间` };
  }
  return { ok: true, port };
}

/** Mask a bearer token: eight bullets plus the last four characters. */
export function maskToken(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 4) return '••••••••';
  return `••••••••${trimmed.slice(-4)}`;
}

/** Default MCP endpoint URL for a port on loopback. */
export function mcpEndpointUrl(port: number): string {
  return `http://127.0.0.1:${port}/mcp`;
}

/** Copyable Claude Code CLI command for the HTTP transport. */
export function buildClaudeCodeCommand(url: string, token: string): string {
  return `claude mcp add --transport http znotes ${url} --header "Authorization: Bearer ${token}"`;
}

/** Claude Desktop / generic `mcpServers` JSON using the HTTP transport. */
export function buildHttpClientConfig(url: string, token: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        znotes: {
          type: 'http',
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );
}

/** Claude Desktop / generic `mcpServers` JSON using the `--mcp-stdio` bridge. */
export function buildStdioClientConfig(executablePath: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        znotes: {
          command: executablePath || 'znotes-desktop.exe',
          args: ['--mcp-stdio'],
        },
      },
    },
    null,
    2,
  );
}

/** Codex `config.toml` entry using the `--mcp-stdio` bridge. */
export function buildCodexConfigToml(executablePath: string): string {
  const escaped = (executablePath || 'znotes-desktop.exe')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
  return `[mcp_servers.znotes]\ncommand = "${escaped}"\nargs = ["--mcp-stdio"]`;
}

/** Short status label for the settings page pill. */
export function mcpStatusLabel(status: {
  running: boolean;
  enabled: boolean;
  error?: string | null;
}): string {
  if (status.running) return '运行中';
  if (status.error) return '启动失败';
  return status.enabled ? '已开启，未运行' : '已关闭';
}

/** Copy text to the clipboard; resolves whether anything was written. */
export async function copySnippetText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy execCommand path.
  }
  if (typeof document === 'undefined' || !document.body) return false;
  if (typeof document.execCommand !== 'function') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-9999px';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}
