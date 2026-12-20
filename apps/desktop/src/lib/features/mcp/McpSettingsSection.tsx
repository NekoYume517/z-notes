import { useEffect, useRef, useState } from 'react';
import type { McpStatusDto_Serialize, McpTestResultDto_Serialize } from '../../ipc/bindings';
import { describeMcpError, mcpApi, type McpApi } from './mcpApi';
import {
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
import './McpSettings.css';

export interface McpSettingsSectionProps {
  /** Injectable backend for tests. */
  api?: McpApi;
}

interface Snippet {
  key: string;
  label: string;
  text: string;
}

/**
 * Settings → MCP: opt-in local MCP channel for external desktop agents.
 *
 * Shows the loopback endpoint status, enable toggle, port (with validation and
 * port-conflict fallback notice), read-only switch, masked token with reveal /
 * regenerate, a live test-connection probe, the exposed tool list and
 * copyable client configuration snippets for Claude Code, Claude Desktop and
 * Codex.
 */
export default function McpSettingsSection({ api = mcpApi }: McpSettingsSectionProps) {
  const [status, setStatus] = useState<McpStatusDto_Serialize | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState('');
  const [portDraft, setPortDraft] = useState('');
  const [portError, setPortError] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<McpTestResultDto_Serialize | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError('');
    void api
      .status()
      .then((next) => {
        if (!active) return;
        setStatus(next);
        setPortDraft(String(next.port));
        setLoading(false);
      })
      .catch((error) => {
        if (!active) return;
        setLoadError(describeMcpError(error));
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, reloadKey]);

  useEffect(
    () => () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    },
    [],
  );

  async function runAction(
    name: string,
    action: () => Promise<McpStatusDto_Serialize>,
    onSuccess?: (next: McpStatusDto_Serialize) => void,
    notice?: string,
  ): Promise<void> {
    setBusy(name);
    setActionError('');
    setActionNotice('');
    try {
      const next = await action();
      setStatus(next);
      onSuccess?.(next);
      if (!next.error && notice) setActionNotice(notice);
    } catch (error) {
      setActionError(describeMcpError(error));
    } finally {
      setBusy(null);
    }
  }

  function toggleEnabled(): void {
    if (!status) return;
    const nextEnabled = !status.enabled;
    void runAction(
      'toggle',
      () => api.updateConfig({ enabled: nextEnabled }),
      undefined,
      nextEnabled ? 'MCP 通道已开启' : 'MCP 通道已关闭',
    );
  }

  function savePort(): void {
    if (!status) return;
    const validation = validatePortInput(portDraft);
    if (!validation.ok) {
      setPortError(validation.error);
      return;
    }
    setPortError('');
    if (validation.port === status.port) {
      setActionNotice('端口未变化');
      return;
    }
    const port = validation.port;
    void runAction(
      'port',
      () => api.updateConfig({ port }),
      (next) => setPortDraft(String(next.port)),
      '端口已保存',
    );
  }

  function setReadOnly(readOnly: boolean): void {
    if (!status || status.read_only === readOnly) return;
    void runAction(
      'mode',
      () => api.updateConfig({ read_only: readOnly }),
      undefined,
      readOnly ? '已切换为只读模式' : '已切换为可读写模式',
    );
  }

  function regenerateToken(): void {
    void runAction(
      'token',
      () => api.regenerateToken(),
      () => setShowToken(false),
      '已重新生成访问令牌，旧令牌立即失效',
    );
  }

  async function testConnection(): Promise<void> {
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await api.testConnection());
    } catch (error) {
      setTestResult({
        ok: false,
        message: describeMcpError(error),
        latency_ms: null,
        tool_count: null,
      });
    } finally {
      setTesting(false);
    }
  }

  async function copy(label: string, text: string): Promise<void> {
    const ok = await copySnippetText(text);
    if (!ok) {
      setActionError('复制失败，请手动选择文本复制');
      return;
    }
    setCopied(label);
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(null), 1600);
  }

  const heading = <h2>MCP 通道</h2>;
  const intro = (
    <p className="mcp-settings-hint">
      让 Claude Code、Claude Desktop、Codex 等外部桌面代理直接查询和编辑本机笔记库。服务只监听本机
      127.0.0.1，并使用访问令牌保护；默认关闭，开启后每次启动 Z-Notes 会自动运行。
    </p>
  );

  if (loading && !status) {
    return (
      <div className="mcp-settings-section" data-testid="mcp-settings">
        {heading}
        {intro}
        <p className="mcp-settings-hint" data-testid="mcp-loading">
          正在读取 MCP 配置…
        </p>
      </div>
    );
  }

  if (loadError && !status) {
    return (
      <div className="mcp-settings-section" data-testid="mcp-settings">
        {heading}
        {intro}
        <div className="mcp-error-block" role="alert">
          <span>{loadError}</span>
          <button type="button" onClick={() => setReloadKey((key) => key + 1)}>
            重试
          </button>
        </div>
      </div>
    );
  }

  if (!status) return null;

  const url = status.url ?? mcpEndpointUrl(status.actual_port ?? status.port);
  const tokenDisplay = showToken ? status.token : status.token_hint || maskToken(status.token);
  const snippets: Snippet[] = [
    {
      key: 'claude-code',
      label: 'Claude Code（HTTP）',
      text: buildClaudeCodeCommand(url, status.token),
    },
    {
      key: 'http-json',
      label: 'Claude Desktop / 通用 JSON（HTTP）',
      text: buildHttpClientConfig(url, status.token),
    },
    {
      key: 'stdio-json',
      label: 'Claude Desktop / 通用 JSON（stdio 代理）',
      text: buildStdioClientConfig(status.executable_path),
    },
    {
      key: 'codex-toml',
      label: 'Codex（config.toml，stdio 代理）',
      text: buildCodexConfigToml(status.executable_path),
    },
  ];
  const statusTone = status.running
    ? 'running'
    : status.error
      ? 'error'
      : status.enabled
        ? 'pending'
        : 'stopped';

  return (
    <div className="mcp-settings-section" data-testid="mcp-settings">
      {heading}
      {intro}

      {!status.available && (
        <p className="mcp-settings-hint" data-testid="mcp-unavailable">
          打开笔记库后可配置 MCP 通道。
        </p>
      )}

      <div className="mcp-status-card">
        <div className="mcp-status-row">
          <span className="mcp-status-pill" data-state={statusTone} data-testid="mcp-status">
            {mcpStatusLabel(status)}
          </span>
          <code className="mcp-endpoint" data-testid="mcp-url">
            {status.url ?? '未监听'}
          </code>
        </div>
        {status.error && (
          <p className="mcp-error" role="alert" data-testid="mcp-status-error">
            {status.error}
          </p>
        )}
        {status.notice && (
          <p className="mcp-notice" data-testid="mcp-notice">
            {status.notice}
          </p>
        )}
        {status.running && status.actual_port !== null && status.actual_port !== status.port && (
          <p className="mcp-settings-hint" data-testid="mcp-actual-port">
            配置端口 {status.port}，实际监听端口 {status.actual_port}
          </p>
        )}
      </div>

      <div className="settings-setting">
        <div className="settings-row settings-toggle-row">
          <span>启用 MCP 通道</span>
          <button
            type="button"
            role="switch"
            aria-checked={status.enabled}
            aria-label="启用 MCP 通道"
            disabled={busy !== null || !status.available}
            onClick={toggleEnabled}
          >
            {status.enabled ? '已开启' : '已关闭'}
          </button>
        </div>
        <small>关闭后本机端口立即停止监听，外部客户端将无法连接。</small>
      </div>

      <div className="settings-setting">
        <label className="mcp-field">
          <span className="mcp-field-label">监听端口（仅本机 127.0.0.1）</span>
          <div className="mcp-port-row">
            <input
              type="text"
              inputMode="numeric"
              aria-label="MCP 端口"
              value={portDraft}
              disabled={busy !== null || !status.available}
              onChange={(event) => {
                setPortDraft(event.currentTarget.value);
                setPortError('');
                setActionNotice('');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  savePort();
                }
              }}
            />
            <button
              type="button"
              disabled={busy !== null || !status.available}
              onClick={savePort}
            >
              保存端口
            </button>
          </div>
        </label>
        {portError && (
          <p className="mcp-error" role="alert" data-testid="mcp-port-error">
            {portError}
          </p>
        )}
        <small>默认 3927，可填 1024–65535；端口被占用时会自动顺延到下一个可用端口。</small>
      </div>

      <div className="settings-setting">
        <span className="mcp-field-label">访问模式</span>
        <div className="mcp-mode-options" role="group" aria-label="访问模式">
          <button
            type="button"
            aria-pressed={status.read_only}
            disabled={busy !== null || !status.available}
            onClick={() => setReadOnly(true)}
          >
            只读
          </button>
          <button
            type="button"
            aria-pressed={!status.read_only}
            disabled={busy !== null || !status.available}
            onClick={() => setReadOnly(false)}
          >
            可读写
          </button>
        </div>
        <small>只读模式允许查询、搜索与读取，拒绝创建、修改、重命名、移动笔记和标签变更。</small>
      </div>

      <div className="settings-setting">
        <span className="mcp-field-label">访问令牌</span>
        <div className="mcp-token-row">
          <code className="mcp-token-value" data-testid="mcp-token">
            {tokenDisplay}
          </code>
          <button
            type="button"
            aria-label={showToken ? '隐藏令牌' : '显示令牌'}
            onClick={() => setShowToken((visible) => !visible)}
          >
            {showToken ? '隐藏令牌' : '显示令牌'}
          </button>
          <button
            type="button"
            disabled={busy !== null || !status.available}
            onClick={regenerateToken}
          >
            重新生成令牌
          </button>
        </div>
        <small>令牌只保存在本机笔记库的 .znotes/mcp.json，不会同步、导出或写入笔记。</small>
      </div>

      <div className="settings-setting">
        <div className="mcp-test-row">
          <button
            type="button"
            disabled={testing || busy !== null || !status.running}
            onClick={() => void testConnection()}
          >
            {testing ? '正在测试…' : '测试连接'}
          </button>
          <small>向本机 MCP 端点发送一次真实握手与工具列表请求。</small>
        </div>
        {testResult && (
          <p
            className={testResult.ok ? 'mcp-test-ok' : 'mcp-error'}
            role={testResult.ok ? 'status' : 'alert'}
            data-testid="mcp-test-result"
          >
            {testResult.message}
            {testResult.latency_ms !== null ? `（${testResult.latency_ms} ms）` : ''}
          </p>
        )}
      </div>

      {actionError && (
        <p className="mcp-error" role="alert" data-testid="mcp-action-error">
          {actionError}
        </p>
      )}
      {actionNotice && (
        <p className="mcp-test-ok" role="status" data-testid="mcp-action-notice">
          {actionNotice}
        </p>
      )}

      <div className="mcp-block">
        <h3>可用工具（{status.tools.length}）</h3>
        <ul className="mcp-tool-list" data-testid="mcp-tool-list">
          {status.tools.map((tool) => (
            <li key={tool.name}>
              <code>{tool.name}</code>
              <span className={`mcp-tool-badge${tool.read_only ? ' read-only' : ' write'}`}>
                {tool.read_only ? '只读' : '可写'}
              </span>
              <span className="mcp-tool-desc" title={tool.description}>
                {tool.description}
              </span>
            </li>
          ))}
        </ul>
      </div>

      <div className="mcp-block">
        <h3>接入外部客户端</h3>
        <p className="mcp-settings-hint">
          复制下面的配置到对应客户端；令牌即本机访问凭证，请勿分享给他人。
        </p>
        {snippets.map((snippet) => (
          <div className="mcp-snippet" key={snippet.key}>
            <div className="mcp-snippet-head">
              <span className="mcp-field-label">{snippet.label}</span>
              <button
                type="button"
                aria-label={`复制${snippet.label}`}
                onClick={() => void copy(snippet.key, snippet.text)}
              >
                {copied === snippet.key ? '已复制' : '复制'}
              </button>
            </div>
            <pre className="mcp-snippet-code" data-testid={`mcp-snippet-${snippet.key}`}>
              <code>{snippet.text}</code>
            </pre>
          </div>
        ))}
        <small>
          stdio 代理（--mcp-stdio）会连接正在运行的 Z-Notes 本机服务，使用同一份配置与令牌；请保持 Z-Notes
          运行并已启用 MCP 通道。
        </small>
      </div>
    </div>
  );
}
