/**
 * Browser-authorized sign-in controls (OAuth device-flow style).
 *
 * Clicking "在浏览器中登录" asks the desktop backend to start a device flow,
 * which opens the system browser at `/authorize?code=XXXX-XXXX`. The panel
 * shows the user code, polls for approval and hands the signed-in account to
 * the caller once the browser confirms. No password is ever typed here: the
 * browser page owns login/registration.
 *
 * Shared by the first-launch login gate and the signed-out "我的" settings
 * card.
 */

import { useEffect, useRef, useState } from 'react';
import type {
  AccountInfoDto_Serialize,
  BrowserLoginPollDto_Serialize,
  BrowserLoginStartDto,
} from '../../ipc/bindings';
import {
  DEFAULT_SERVER_URL,
  browserBaseUrl,
  safeAuthorizeUrl,
  validateServerUrl,
} from './defaultServer';
import './BrowserLoginPanel.css';

/** The slice of the settings API this panel needs (injectable in tests). */
export interface BrowserLoginApi {
  browserLoginStart(serverUrl: string): Promise<BrowserLoginStartDto>;
  browserLoginPoll(flowId: string): Promise<BrowserLoginPollDto_Serialize>;
  browserLoginCancel(flowId: string): Promise<void>;
  openBrowserUrl(url: string): Promise<void>;
}

export interface BrowserLoginPanelProps {
  api: BrowserLoginApi;
  onSuccess: (account: AccountInfoDto_Serialize) => void | Promise<void>;
  eyebrow?: string;
  title: string;
  subtitle?: string;
  headingLevel?: 1 | 2;
  /** When provided, renders the secondary "offline" button. */
  offlineLabel?: string;
  onOffline?: () => void;
  /** Test override for the polling interval (ms). */
  pollIntervalMs?: number;
}

interface ActiveFlow {
  flowId: string;
  userCode: string;
  authorizeUrl: string;
  intervalMs: number;
  expiresAt: number;
}

function describeError(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export default function BrowserLoginPanel({
  api,
  onSuccess,
  eyebrow,
  title,
  subtitle,
  headingLevel = 2,
  offlineLabel,
  onOffline,
  pollIntervalMs,
}: BrowserLoginPanelProps) {
  const Heading = headingLevel === 1 ? 'h1' : 'h2';
  const [serverMode, setServerMode] = useState<'default' | 'custom'>('default');
  const [customServer, setCustomServer] = useState('');
  const [busy, setBusy] = useState(false);
  const [flow, setFlow] = useState<ActiveFlow | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const generation = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const flowRef = useRef<ActiveFlow | null>(null);
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;
  const apiRef = useRef(api);
  apiRef.current = api;

  function updateFlow(next: ActiveFlow | null): void {
    flowRef.current = next;
    setFlow(next);
  }

  function clearTimer(): void {
    if (timer.current !== undefined) {
      window.clearTimeout(timer.current);
      timer.current = undefined;
    }
  }

  function schedule(active: ActiveFlow, gen: number): void {
    clearTimer();
    if (gen !== generation.current) return;
    timer.current = window.setTimeout(() => {
      void pollOnce(active, gen);
    }, active.intervalMs);
  }

  function expireFlow(active: ActiveFlow): void {
    clearTimer();
    updateFlow(null);
    setError('');
    setNotice('登录请求已过期，请重新发起登录');
    void apiRef.current.browserLoginCancel(active.flowId).catch(() => {});
  }

  async function pollOnce(active: ActiveFlow, gen: number): Promise<void> {
    timer.current = undefined;
    if (gen !== generation.current) return;
    if (Date.now() >= active.expiresAt) {
      expireFlow(active);
      return;
    }
    try {
      const result = await apiRef.current.browserLoginPoll(active.flowId);
      if (gen !== generation.current) return;
      if (result.status === 'approved' && result.account) {
        clearTimer();
        updateFlow(null);
        setError('');
        setNotice('');
        setFinishing(true);
        try {
          await onSuccessRef.current(result.account);
        } finally {
          if (gen === generation.current) setFinishing(false);
        }
        return;
      }
      if (result.status === 'denied') {
        clearTimer();
        updateFlow(null);
        setError('');
        setNotice('已在浏览器中取消登录');
        return;
      }
      if (result.status === 'expired') {
        clearTimer();
        updateFlow(null);
        setError('');
        setNotice('登录请求已过期，请重新发起登录');
        return;
      }
      setError('');
      schedule(active, gen);
    } catch (reason) {
      if (gen !== generation.current) return;
      // Network hiccup: show the reason but keep polling until the flow
      // expires, so a brief disconnect does not lose the approval.
      setError(describeError(reason));
      schedule(active, gen);
    }
  }

  async function startFlow(): Promise<void> {
    if (busy || flowRef.current) return;
    setError('');
    setNotice('');
    let target = DEFAULT_SERVER_URL;
    if (serverMode === 'custom') {
      const checked = validateServerUrl(customServer);
      if (!checked.ok) {
        setError(checked.error);
        return;
      }
      target = checked.url;
    }
    const gen = ++generation.current;
    clearTimer();
    setBusy(true);
    try {
      const started = await apiRef.current.browserLoginStart(target);
      if (gen !== generation.current) return;
      const authorizeUrl = safeAuthorizeUrl(started.authorize_url);
      const expectedOrigin = browserBaseUrl(target);
      let sameOrigin = false;
      if (authorizeUrl && expectedOrigin) {
        try {
          sameOrigin = new URL(authorizeUrl).origin === new URL(expectedOrigin).origin;
        } catch {
          sameOrigin = false;
        }
      }
      if (!authorizeUrl || !sameOrigin || !started.flow_id || !started.user_code) {
        void apiRef.current.browserLoginCancel(started.flow_id).catch(() => {});
        setError('服务器返回的授权信息无效，请检查服务器地址');
        return;
      }
      const intervalSeconds = started.interval > 0 ? started.interval : 2;
      const intervalMs = Math.max(
        5,
        pollIntervalMs ?? Math.max(20, intervalSeconds * 1000),
      );
      const next: ActiveFlow = {
        flowId: started.flow_id,
        userCode: started.user_code,
        authorizeUrl,
        intervalMs,
        expiresAt: Date.now() + Math.max(1, started.expires_in) * 1000,
      };
      updateFlow(next);
      schedule(next, gen);
    } catch (reason) {
      if (gen !== generation.current) return;
      setError(describeError(reason));
    } finally {
      if (gen === generation.current) setBusy(false);
    }
  }

  function cancelFlow(): void {
    generation.current += 1;
    clearTimer();
    const current = flowRef.current;
    updateFlow(null);
    setBusy(false);
    setFinishing(false);
    setError('');
    setNotice('');
    if (current) void apiRef.current.browserLoginCancel(current.flowId).catch(() => {});
  }

  function reopenBrowser(): void {
    const current = flowRef.current;
    if (!current) return;
    void apiRef.current.openBrowserUrl(current.authorizeUrl).catch(reason => {
      setError(describeError(reason));
    });
  }

  function toggleServerMode(): void {
    if (busy || flowRef.current) return;
    setError('');
    setNotice('');
    setServerMode(mode => (mode === 'default' ? 'custom' : 'default'));
  }

  useEffect(() => {
    return () => {
      generation.current += 1;
      clearTimer();
      const current = flowRef.current;
      if (current) {
        void apiRef.current.browserLoginCancel(current.flowId).catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="browser-login-panel">
      {eyebrow && <p className="blp-eyebrow">{eyebrow}</p>}
      <Heading className="blp-title">{title}</Heading>
      {subtitle && <p className="blp-subtitle">{subtitle}</p>}
      {error && <p className="blp-error" role="alert">{error}</p>}
      {notice && <p className="blp-notice" role="status">{notice}</p>}
      {flow ? (
        <div className="blp-waiting" role="group" aria-label="浏览器授权登录">
          <div className="blp-waiting-head">
            <span className="blp-spinner" aria-hidden="true" />
            <p className="blp-status" role="status">
              请在浏览器中完成登录并确认授权，完成后会自动回到这里。
            </p>
          </div>
          <p className="blp-code-label">在浏览器中确认以下授权码</p>
          <div className="blp-code" data-testid="browser-login-code">{flow.userCode}</div>
          <div className="blp-waiting-actions">
            <button type="button" className="blp-link" onClick={reopenBrowser}>
              重新打开浏览器
            </button>
            <button type="button" className="blp-secondary" onClick={cancelFlow} disabled={finishing}>
              取消
            </button>
          </div>
          {finishing && (
            <p className="blp-status" role="status">正在完成登录…</p>
          )}
        </div>
      ) : (
        <div className="blp-idle">
          {serverMode === 'custom' && (
            <label className="blp-field">
              <span>服务器地址</span>
              <input
                type="url"
                value={customServer}
                onChange={event => setCustomServer(event.target.value)}
                placeholder="ws://127.0.0.1:8787 或 https://notes.example.com"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void startFlow();
                  }
                }}
              />
            </label>
          )}
          <button
            type="button"
            className="blp-primary"
            disabled={busy}
            onClick={() => void startFlow()}
          >
            {busy ? '正在打开浏览器…' : '在浏览器中登录'}
          </button>
          <p className="blp-server-hint">
            {serverMode === 'custom'
              ? '支持 ws://、wss://、http://、https:// 地址。'
              : `默认服务器：${DEFAULT_SERVER_URL}`}
          </p>
          <button
            type="button"
            className="blp-link blp-switch-server"
            disabled={busy}
            onClick={toggleServerMode}
          >
            {serverMode === 'default' ? '连接其他自建服务器' : '改回默认服务器'}
          </button>
          {offlineLabel && onOffline && (
            <button
              type="button"
              className="blp-secondary blp-offline"
              disabled={busy}
              onClick={onOffline}
            >
              {offlineLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
