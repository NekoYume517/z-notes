import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { McpStatusDto_Serialize, McpTestResultDto_Serialize } from '../../ipc/bindings';
import { describeMcpError, mcpApi, type McpApi } from './mcpApi';
import {
  buildStreamableHttpClientConfig,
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
  description: string;
  text: string;
}

function StrokeIcon({ children, size = 16 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

const EyeIcon = () => (
  <StrokeIcon>
    <path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z" />
    <path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" />
  </StrokeIcon>
);

const EyeOffIcon = () => (
  <StrokeIcon>
    <path d="M4 4l16 16" />
    <path d="M9.9 5.2A9.8 9.8 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-3.1 4" />
    <path d="M6.2 7.4A17 17 0 0 0 2.5 12s3.5 6.5 9.5 6.5c1.5 0 2.8-.3 4-.8" />
    <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
  </StrokeIcon>
);

const RefreshIcon = () => (
  <StrokeIcon>
    <path d="M20 11a8 8 0 0 0-14.3-4.9L4 8" />
    <path d="M4 4v4h4" />
    <path d="M4 13a8 8 0 0 0 14.3 4.9L20 16" />
    <path d="M20 20v-4h-4" />
  </StrokeIcon>
);

const PlugIcon = () => (
  <StrokeIcon>
    <path d="M9 7V3m6 4V3" />
    <path d="M7 7h10v4a5 5 0 0 1-10 0Z" />
    <path d="M12 16v5" />
  </StrokeIcon>
);

const CopyIcon = () => (
  <StrokeIcon>
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    <path d="M8 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2Z" />
  </StrokeIcon>
);

const CheckIcon = () => (
  <StrokeIcon>
    <path d="M20 6L9 17l-5-5" />
  </StrokeIcon>
);

const AlertIcon = () => (
  <StrokeIcon>
    <path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z" />
    <path d="M12 8v4m0 4h.01" />
  </StrokeIcon>
);

/**
 * Settings → MCP: opt-in local MCP channel for external desktop agents.
 *
 * Shows the loopback endpoint status, a custom enable switch, access mode,
 * optional token protection (off by default on loopback), port (with
 * validation and port-conflict fallback notice), masked token with
 * reveal / copy / regenerate, a live test-connection probe, and two copyable
 * Streamable HTTP client configuration snippets (Claude Desktop / Studio and
 * generic MCP JSON).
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

  function toggleRequireAuth(): void {
    if (!status) return;
    const nextRequireAuth = !status.require_auth;
    void runAction(
      'auth',
      () => api.updateConfig({ require_auth: nextRequireAuth }),
      undefined,
      nextRequireAuth ? '已开启访问令牌保护' : '已关闭访问令牌保护',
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

  const heading = (
    <header className="mcp-header">
      <h2>MCP 通道</h2>
      <p className="mcp-subtitle">
        让 Claude Desktop、Studio 等外部桌面代理与浏览器端 MCP 客户端通过本机 Streamable HTTP
        端点直接查询和编辑笔记库。服务只监听本机 127.0.0.1，默认仅本机回环访问、不需要鉴权，可开启访问令牌保护；默认关闭，开启后每次启动
        Z-Notes 会自动运行。
      </p>
    </header>
  );

  if (loading && !status) {
    return (
      <div className="mcp-settings-section" data-testid="mcp-settings">
        {heading}
        <p className="mcp-loading" data-testid="mcp-loading">
          正在读取 MCP 配置…
        </p>
      </div>
    );
  }

  if (loadError && !status) {
    return (
      <div className="mcp-settings-section" data-testid="mcp-settings">
        {heading}
        <div className="mcp-error-block" role="alert">
          <span>{loadError}</span>
          <button
            type="button"
            className="mcp-btn"
            onClick={() => setReloadKey((key) => key + 1)}
          >
            重试
          </button>
        </div>
      </div>
    );
  }

  if (!status) return null;

  const endpointPort = status.actual_port ?? status.port;
  const endpointUrl = mcpEndpointUrl(endpointPort);
  const snippetText = buildStreamableHttpClientConfig(
    endpointUrl,
    status.token,
    status.require_auth,
  );
  const tokenDisplay = showToken ? status.token : status.token_hint || maskToken(status.token);
  const snippets: Snippet[] = [
    {
      key: 'studio',
      label: 'Claude Desktop / Studio 配置（Streamable HTTP）',
      description: '粘贴到 Claude Desktop 或 Studio 等桌面客户端的 MCP 配置中。',
      text: snippetText,
    },
    {
      key: 'mcp-json',
      label: 'MCP JSON（.mcp.json，Streamable HTTP）',
      description: '粘贴到项目根目录的 .mcp.json，或任何支持 mcpServers 的通用 MCP 客户端。',
      text: snippetText,
    },
  ];
  const statusTone = status.running
    ? 'running'
    : status.error
      ? 'error'
      : status.enabled
        ? 'pending'
        : 'stopped';
  const controlsDisabled = busy !== null || !status.available;

  return (
    <div className="mcp-settings-section" data-testid="mcp-settings">
      {heading}

      {!status.available && (
        <p className="mcp-banner mcp-banner-muted" data-testid="mcp-unavailable">
          打开笔记库后可配置 MCP 通道。
        </p>
      )}

      {actionError && (
        <p className="mcp-banner mcp-banner-error" role="alert" data-testid="mcp-action-error">
          {actionError}
        </p>
      )}
      {actionNotice && (
        <p className="mcp-banner mcp-banner-ok" role="status" data-testid="mcp-action-notice">
          {actionNotice}
        </p>
      )}

      <div className="mcp-card" role="group" aria-label="运行状态">
        <div className="mcp-card-head">
          <h3>运行状态</h3>
          <p>MCP 服务仅监听本机 127.0.0.1。默认关闭；开启后每次启动 Z-Notes 会自动运行。</p>
        </div>
        <div className="mcp-status-line">
          <span className="mcp-status-pill" data-state={statusTone} data-testid="mcp-status">
            {mcpStatusLabel(status)}
          </span>
          <code className="mcp-endpoint" data-testid="mcp-url">
            {status.url ?? '未监听'}
          </code>
          <button
            type="button"
            className="mcp-btn mcp-test-button"
            disabled={testing || busy !== null || !status.running}
            onClick={() => void testConnection()}
          >
            {testing ? <span className="mcp-spinner" aria-hidden="true" /> : <PlugIcon />}
            {testing ? '正在测试…' : '测试连接'}
          </button>
        </div>
        {status.error && (
          <p className="mcp-inline-error" role="alert" data-testid="mcp-status-error">
            <AlertIcon />
            <span>{status.error}</span>
          </p>
        )}
        {status.notice && (
          <p className="mcp-inline-note" data-testid="mcp-notice">
            {status.notice}
          </p>
        )}
        {status.running && status.actual_port !== null && status.actual_port !== status.port && (
          <p className="mcp-inline-note" data-testid="mcp-actual-port">
            配置端口 {status.port}，实际监听端口 {status.actual_port}
          </p>
        )}
        {testResult && (
          <p
            className={
              testResult.ok
                ? 'mcp-test-result mcp-test-result-ok'
                : 'mcp-test-result mcp-test-result-error'
            }
            role={testResult.ok ? 'status' : 'alert'}
            data-testid="mcp-test-result"
          >
            {testResult.ok ? <CheckIcon /> : <AlertIcon />}
            <span>
              {testResult.message}
              {testResult.latency_ms !== null ? `（${testResult.latency_ms} ms）` : ''}
            </span>
          </p>
        )}
        <p className="mcp-help">测试连接会向本机 MCP 端点发送一次真实握手与工具列表请求。</p>
      </div>

      <div className="mcp-card" role="group" aria-label="连接设置">
        <div className="mcp-card-head">
          <h3>连接设置</h3>
          <p>控制本机 MCP 服务是否启用、可访问的权限范围与监听端口。</p>
        </div>
        <div className="mcp-setting-list">
          <div className="mcp-setting-row">
            <div className="mcp-setting-text">
              <strong>启用 MCP 通道</strong>
              <span>关闭后本机端口立即停止监听，外部客户端将无法连接。</span>
            </div>
            <div className="mcp-setting-control">
              <button
                type="button"
                role="switch"
                aria-checked={status.enabled}
                aria-label="启用 MCP 通道"
                className="mcp-switch"
                data-testid="mcp-enable-switch"
                disabled={controlsDisabled}
                onClick={toggleEnabled}
              >
                <span className="mcp-switch-thumb" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="mcp-setting-row">
            <div className="mcp-setting-text">
              <strong>访问模式</strong>
              <span>只读模式允许查询、搜索与读取，拒绝创建、修改、重命名、移动笔记和标签变更。</span>
            </div>
            <div className="mcp-setting-control">
              <div className="mcp-segmented" role="group" aria-label="访问模式">
                <button
                  type="button"
                  aria-pressed={status.read_only}
                  disabled={controlsDisabled}
                  onClick={() => setReadOnly(true)}
                >
                  只读
                </button>
                <button
                  type="button"
                  aria-pressed={!status.read_only}
                  disabled={controlsDisabled}
                  onClick={() => setReadOnly(false)}
                >
                  可读写
                </button>
              </div>
            </div>
          </div>

          <div className="mcp-setting-row">
            <div className="mcp-setting-text">
              <strong>需要访问令牌</strong>
              <span>默认仅本机回环访问，不需要鉴权；开启后客户端必须携带访问令牌。</span>
            </div>
            <div className="mcp-setting-control">
              <button
                type="button"
                role="switch"
                aria-checked={status.require_auth}
                aria-label="需要访问令牌"
                className="mcp-switch"
                data-testid="mcp-require-auth-switch"
                disabled={controlsDisabled}
                onClick={toggleRequireAuth}
              >
                <span className="mcp-switch-thumb" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="mcp-setting-row">
            <div className="mcp-setting-text">
              <strong>监听端口（仅本机 127.0.0.1）</strong>
              <span>默认 3927，可填 1024–65535；端口被占用时会自动顺延到下一个可用端口。</span>
            </div>
            <div className="mcp-setting-control mcp-port-row">
              <input
                type="text"
                inputMode="numeric"
                aria-label="MCP 端口"
                className="mcp-port-input"
                value={portDraft}
                disabled={controlsDisabled}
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
                className="mcp-btn mcp-btn-primary"
                disabled={controlsDisabled}
                onClick={savePort}
              >
                保存端口
              </button>
            </div>
          </div>
        </div>
        {portError && (
          <p className="mcp-inline-error" role="alert" data-testid="mcp-port-error">
            <AlertIcon />
            <span>{portError}</span>
          </p>
        )}
      </div>

      <div className="mcp-card" role="group" aria-label="访问令牌">
        <div className="mcp-card-head">
          <h3>访问令牌</h3>
          <p>
            本地回环默认免鉴权；令牌仅在开启令牌保护或需要 bearer 头时使用。令牌只保存在本机笔记库的
            .znotes/mcp.json，不会同步、导出或写入笔记。
          </p>
        </div>
        <div className="mcp-token-row">
          <code className="mcp-token-value" data-testid="mcp-token">
            {tokenDisplay}
          </code>
          <button
            type="button"
            className="mcp-btn mcp-btn-icon"
            aria-label={showToken ? '隐藏令牌' : '显示令牌'}
            title={showToken ? '隐藏令牌' : '显示令牌'}
            onClick={() => setShowToken((visible) => !visible)}
          >
            {showToken ? <EyeOffIcon /> : <EyeIcon />}
          </button>
          <button
            type="button"
            className={`mcp-btn mcp-copy-btn${copied === 'token' ? ' copied' : ''}`}
            aria-label="复制令牌"
            data-testid="mcp-copy-token"
            disabled={!status.token}
            onClick={() => void copy('token', status.token)}
          >
            {copied === 'token' ? <CheckIcon /> : <CopyIcon />}
            {copied === 'token' ? '已复制' : '复制'}
          </button>
          <button
            type="button"
            className="mcp-btn"
            disabled={controlsDisabled}
            onClick={regenerateToken}
          >
            <RefreshIcon />
            重新生成令牌
          </button>
        </div>
      </div>

      <div className="mcp-card" role="group" aria-label="接入外部客户端">
        <div className="mcp-card-head">
          <h3>接入外部客户端</h3>
          <p>
            复制下面的 Streamable HTTP 配置到对应客户端的 MCP 配置中。两种写法结构一致，都通过本机
            Streamable HTTP 端点连接正在运行的 Z-Notes，沿用同一份配置；请保持 Z-Notes
            运行并已启用 MCP 通道，
            {status.require_auth
              ? '已开启访问令牌保护，配置中包含访问令牌，请勿分享给他人。'
              : '当前仅本机回环访问、不需要鉴权，配置中不含访问令牌；如需令牌保护可在上方开启。'}
          </p>
        </div>
        <div className="mcp-config-list">
          {snippets.map((snippet) => (
            <div className="mcp-config-card" key={snippet.key}>
              <div className="mcp-config-head">
                <div className="mcp-config-title">
                  <strong>{snippet.label}</strong>
                  <span>{snippet.description}</span>
                </div>
                <button
                  type="button"
                  className={`mcp-btn mcp-copy-btn${copied === snippet.key ? ' copied' : ''}`}
                  aria-label={`复制${snippet.label}`}
                  onClick={() => void copy(snippet.key, snippet.text)}
                >
                  {copied === snippet.key ? <CheckIcon /> : <CopyIcon />}
                  {copied === snippet.key ? '已复制' : '复制'}
                </button>
              </div>
              <pre className="mcp-snippet-code" data-testid={`mcp-snippet-${snippet.key}`}>
                <code>{snippet.text}</code>
              </pre>
            </div>
          ))}
        </div>
        <p className="mcp-help">
          Streamable HTTP 端点：<code className="mcp-inline-code">{endpointUrl}</code>
          ，仅在 Z-Notes 运行且已启用 MCP 通道时可连接。
        </p>
      </div>
    </div>
  );
}
