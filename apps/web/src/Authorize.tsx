/**
 * Browser device-authorization page (`/authorize?code=XXXX-XXXX`).
 *
 * The desktop client starts a device flow and opens this page in the system
 * browser. Signed-out visitors sign in or register here first (reusing the
 * same Z-Notes form as the browser login page); signed-in visitors see the
 * request code, the desktop application name and their account, then confirm
 * or cancel. Tokens are never shown here — the desktop collects them by
 * polling with its high-entropy device code.
 */

import { useEffect, useRef, useState } from 'react';
import AuthShell from '../../desktop/src/lib/features/onboarding/AuthShell';
import AuthForm from './AuthForm';
import {
  clearSession,
  loadSession,
  originOf,
  saveSession,
  type FetchLike,
  type Session,
} from './lib/auth';
import {
  createDeviceAuthApi,
  type DeviceAuthApi,
  type DeviceRequestInfo,
} from './lib/deviceAuth';
import './Authorize.css';

export interface AuthorizeProps {
  api?: DeviceAuthApi;
  initialSession?: Session | null;
  code?: string;
  login?: (email: string, password: string, options: { serverUrl: string }) => Promise<Session>;
  register?: (email: string, password: string, options: { serverUrl: string }) => Promise<void>;
}

type Phase = 'loading' | 'login' | 'consent' | 'complete' | 'error';

const PLATFORM_LABELS: Record<string, string> = {
  windows: 'Windows',
  win32: 'Windows',
  macos: 'macOS',
  darwin: 'macOS',
  linux: 'Linux',
  ios: 'iOS',
  android: 'Android',
  web: '浏览器',
};

function normalizeCode(raw: string): string | null {
  const cleaned = raw
    .trim()
    .split('')
    .filter(ch => ch !== '-' && !/\s/.test(ch))
    .join('')
    .toUpperCase();
  return cleaned.length === 8 && /^[A-Z0-9]{8}$/.test(cleaned) ? cleaned : null;
}

function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function deviceLine(info: DeviceRequestInfo): string {
  const platformKey = (info.platform ?? '').trim().toLowerCase();
  const platform = PLATFORM_LABELS[platformKey] ?? info.platform ?? '';
  const name = (info.device_name ?? '').trim();
  if (name && platform) return `${name} · ${platform}`;
  return name || platform;
}

function errorCodeOf(cause: unknown): string {
  return typeof cause === 'object' && cause !== null && 'code' in cause
    ? String((cause as { code: unknown }).code)
    : '';
}

function errorMessageOf(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) return cause.message;
  if (typeof cause === 'object' && cause !== null && 'message' in cause) {
    const message = (cause as { message: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return fallback;
}

export default function Authorize({
  api,
  initialSession,
  code,
  login,
  register,
}: AuthorizeProps = {}) {
  const rawCode =
    code ??
    (typeof location !== 'undefined'
      ? new URLSearchParams(location.search).get('code') ?? ''
      : '');
  const normalizedCode = normalizeCode(rawCode);
  const displayCode = normalizedCode ? formatCode(normalizedCode) : '';

  const [sessionState, setSessionState] = useState<Session | null>(() =>
    initialSession !== undefined ? initialSession : loadSession(),
  );
  const [phase, setPhase] = useState<Phase>('loading');
  const [requestInfo, setRequestInfo] = useState<DeviceRequestInfo | null>(null);
  const [completeTitle, setCompleteTitle] = useState('');
  const [completeText, setCompleteText] = useState('');
  const [errorText, setErrorText] = useState('');
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const apiRef = useRef<DeviceAuthApi | null>(null);

  if (!apiRef.current && !api) {
    apiRef.current = createDeviceAuthApi({
      fetchImpl: ((input: string, init?: RequestInit) =>
        globalThis.fetch(input, init)) as FetchLike,
      origin: originOf(),
      getSession: loadSession,
      setSession: next => {
        if (next) saveSession(next);
        else clearSession();
      },
      onSessionLost: () => {
        clearSession();
        setSessionState(null);
      },
    });
  }
  const activeApi = api ?? apiRef.current!;

  async function loadRequest(current: Session): Promise<void> {
    if (!normalizedCode) {
      setErrorText('授权链接无效，请回到 Z-Notes 桌面客户端重新登录。');
      setPhase('error');
      return;
    }
    const gen = ++generation.current;
    setPhase('loading');
    setErrorText('');
    setActionError('');
    setNotice('');
    try {
      const info = await activeApi.request(normalizedCode);
      if (gen !== generation.current) return;
      if (info.state === 'pending') {
        setRequestInfo(info);
        setPhase('consent');
      } else {
        setCompleteTitle('授权已处理');
        setCompleteText('这次授权请求已经处理过，可以返回 Z-Notes 桌面客户端。');
        setPhase('complete');
      }
    } catch (cause) {
      if (gen !== generation.current) return;
      const codeName = errorCodeOf(cause);
      if (codeName === 'UNAUTHORIZED') {
        if (current) clearSession();
        setSessionState(null);
        setNotice('登录状态已失效，请重新登录后继续确认。');
        setPhase('login');
        return;
      }
      if (codeName === 'flow_expired' || codeName === 'http_410') {
        setErrorText('登录请求已过期，请回到 Z-Notes 重新发起登录。');
      } else if (codeName === 'invalid_code' || codeName === 'http_422') {
        setErrorText('授权链接无效，请回到 Z-Notes 桌面客户端重新登录。');
      } else {
        setErrorText(errorMessageOf(cause, '无法读取授权请求，请稍后重试。'));
      }
      setPhase('error');
    }
  }

  useEffect(() => {
    if (!normalizedCode) {
      setErrorText('授权链接无效，请回到 Z-Notes 桌面客户端重新登录。');
      setPhase('error');
      return;
    }
    if (!sessionState) {
      setPhase('login');
      setNotice(prev => prev || '登录后确认登录到 Z-Notes 桌面端。');
      return;
    }
    void loadRequest(sessionState);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [normalizedCode, sessionState]);

  async function decide(allow: boolean): Promise<void> {
    if (busy || !normalizedCode) return;
    setBusy(true);
    setActionError('');
    try {
      await activeApi.approve(normalizedCode, allow);
      setCompleteTitle(allow ? '授权完成' : '已取消授权');
      setCompleteText(
        allow
          ? '授权完成，可以返回 Z-Notes 桌面客户端继续。'
          : '已取消这次授权，可以返回 Z-Notes 桌面客户端重新登录。',
      );
      setPhase('complete');
    } catch (cause) {
      const codeName = errorCodeOf(cause);
      if (codeName === 'UNAUTHORIZED') {
        clearSession();
        setSessionState(null);
        setNotice('登录状态已失效，请重新登录后继续确认。');
        setPhase('login');
        return;
      }
      if (codeName === 'flow_expired' || codeName === 'http_410') {
        setErrorText('登录请求已过期，请回到 Z-Notes 重新发起登录。');
        setPhase('error');
        return;
      }
      if (codeName === 'flow_processed' || codeName === 'http_409') {
        setCompleteTitle('授权已处理');
        setCompleteText('这次授权请求已经处理过，可以返回 Z-Notes 桌面客户端。');
        setPhase('complete');
        return;
      }
      setActionError(errorMessageOf(cause, '授权没有完成，请稍后重试。'));
    } finally {
      setBusy(false);
    }
  }

  const device = requestInfo ? deviceLine(requestInfo) : '';

  return (
    <AuthShell>
      {phase === 'loading' && (
        <div className="authorize-loading" role="status">
          <span className="authorize-spinner" aria-hidden="true" />
          <p>正在读取授权请求…</p>
        </div>
      )}
      {phase === 'login' && (
        <AuthForm
          serverUrl={originOf()}
          notice={notice || '登录后确认登录到 Z-Notes 桌面端。'}
          onlogin={next => setSessionState(next)}
          login={login}
          register={register}
        />
      )}
      {phase === 'consent' && (
        <div className="authorize-panel">
          <p className="authorize-eyebrow">桌面端授权</p>
          <h1 className="authorize-title">确认登录 Z-Notes 桌面端</h1>
          <p className="authorize-sub">请确认下面的授权码与桌面客户端上显示的一致。</p>
          <div className="authorize-code" data-testid="authorize-code">{displayCode}</div>
          <dl className="authorize-details">
            <div>
              <dt>应用</dt>
              <dd>{requestInfo?.application || 'Z-Notes 桌面客户端'}</dd>
            </div>
            {device && (
              <div>
                <dt>设备</dt>
                <dd>{device}</dd>
              </div>
            )}
            <div>
              <dt>当前账号</dt>
              <dd>{sessionState?.email || '已登录'}</dd>
            </div>
          </dl>
          <p className="authorize-purpose">
            确认后，桌面客户端将登录到当前账号并同步你的笔记；你也可以取消这次授权。
          </p>
          {actionError && (
            <p className="authorize-error" role="alert">{actionError}</p>
          )}
          <div className="authorize-actions">
            <button
              type="button"
              className="authorize-primary"
              disabled={busy}
              onClick={() => void decide(true)}
            >
              {busy ? '请稍候…' : '确认登录'}
            </button>
            <button
              type="button"
              className="authorize-secondary"
              disabled={busy}
              onClick={() => void decide(false)}
            >
              取消
            </button>
          </div>
        </div>
      )}
      {phase === 'complete' && (
        <div className="authorize-panel authorize-complete">
          <span className="authorize-check" aria-hidden="true">✓</span>
          <h1 className="authorize-title">{completeTitle}</h1>
          <p className="authorize-sub" role="status">{completeText}</p>
        </div>
      )}
      {phase === 'error' && (
        <div className="authorize-panel">
          <p className="authorize-eyebrow">桌面端授权</p>
          <h1 className="authorize-title">无法继续授权</h1>
          <p className="authorize-error" role="alert">{errorText}</p>
        </div>
      )}
    </AuthShell>
  );
}
