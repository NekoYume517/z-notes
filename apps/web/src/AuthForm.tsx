import { useEffect, useRef, useState } from 'react';
import {
  registerAccount,
  loginWithPassword,
  fetchRegistrationMode,
  requestEmailCode,
  type RegistrationMode,
  type Session,
} from './lib/auth';
import './Login.css';

export interface AuthFormProps {
  serverUrl: string;
  onlogin: (session: Session) => void;
  /** Short note shown above the form (e.g. desktop authorization hint). */
  notice?: string;
  /** Injectable for tests; defaults to the real browser auth helpers. */
  login?: (email: string, password: string, options: { serverUrl: string }) => Promise<Session>;
  register?: (
    email: string,
    password: string,
    options: { serverUrl: string; inviteCode?: string; emailCode?: string },
  ) => Promise<void>;
  /** Injectable for tests; defaults to reading `/api/setup/status`. */
  registrationMode?: () => Promise<RegistrationMode>;
  /** Injectable for tests; defaults to requesting an email verification code. */
  requestCode?: (email: string, options: { serverUrl: string }) => Promise<void>;
}

const MESSAGES: Record<string, string> = {
  invalid_credentials: '邮箱或密码不正确',
  invalid_email: '请输入有效的邮箱地址',
  weak_password: '密码太短或太常见，请换一个',
  email_taken: '这个邮箱已经注册过，请直接登录',
  network_error: '无法连接服务器，请检查网络',
  invite_required: '请填写邀请码',
  invalid_invite: '邀请码无效、已过期或已用完',
  email_code_required: '请填写邮箱验证码',
  invalid_email_code: '邮箱验证码不正确或已过期',
  rate_limited: '操作过于频繁，请稍后再试',
  email_code_disabled: '当前服务器未开启邮箱验证码注册',
  smtp_not_configured: '服务器尚未配置邮件服务，请联系管理员',
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESEND_COOLDOWN_SECONDS = 60;

export function describeAuthError(cause: unknown): string {
  const code =
    typeof cause === 'object' && cause !== null && 'code' in cause
      ? String((cause as { code: unknown }).code)
      : '';
  if (code === 'invalid_email_code') {
    const message = cause instanceof Error ? cause.message : '';
    if (message && message !== code) return message;
    return MESSAGES.invalid_email_code;
  }
  if (code && MESSAGES[code]) return MESSAGES[code];
  if (cause instanceof Error) return cause.message;
  return '登录失败，请重试';
}

export default function AuthForm({
  serverUrl,
  onlogin,
  notice,
  login = loginWithPassword,
  register = registerAccount,
  registrationMode,
  requestCode,
}: AuthFormProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [regMode, setRegMode] = useState<RegistrationMode>('open');
  const [inviteCode, setInviteCode] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [codeNotice, setCodeNotice] = useState('');
  const [codeBusy, setCodeBusy] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const modeSeq = useRef(0);

  useEffect(() => {
    const seq = ++modeSeq.current;
    const loader = registrationMode ?? (() => fetchRegistrationMode(serverUrl));
    let cancelled = false;
    Promise.resolve()
      .then(() => loader())
      .then(result => {
        if (cancelled || seq !== modeSeq.current) return;
        setRegMode(result === 'invite' || result === 'email_code' ? result : 'open');
      })
      .catch(() => {
        if (cancelled || seq !== modeSeq.current) return;
        setRegMode('open');
      });
    return () => {
      cancelled = true;
    };
  }, [mode, serverUrl, registrationMode]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => {
      setCooldown(prev => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  async function submit(): Promise<void> {
    if (busy) return;
    setError('');
    if (mode === 'register') {
      if (regMode === 'invite' && !inviteCode.trim()) {
        setError('请填写邀请码');
        return;
      }
      if (regMode === 'email_code' && !emailCode.trim()) {
        setError('请填写邮箱验证码');
        return;
      }
    }
    setBusy(true);
    try {
      if (mode === 'register') {
        const options: { serverUrl: string; inviteCode?: string; emailCode?: string } = {
          serverUrl,
        };
        if (regMode === 'invite') options.inviteCode = inviteCode.trim();
        if (regMode === 'email_code') options.emailCode = emailCode.trim();
        await register(email, password, options);
      }
      const session = await login(email, password, { serverUrl });
      onlogin(session);
    } catch (cause) {
      setError(describeAuthError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function sendCode(): Promise<void> {
    if (busy || codeBusy || cooldown > 0) return;
    const trimmed = email.trim();
    if (!trimmed || !EMAIL_PATTERN.test(trimmed)) {
      setError('请输入有效的邮箱地址');
      return;
    }
    setError('');
    setCodeNotice('');
    setCodeBusy(true);
    try {
      const request =
        requestCode ??
        ((address: string, options: { serverUrl: string }) =>
          requestEmailCode(address, { serverUrl: options.serverUrl }));
      await request(trimmed, { serverUrl });
      setCodeNotice('验证码已发送，请查收邮箱');
      setCooldown(RESEND_COOLDOWN_SECONDS);
    } catch (cause) {
      setError(describeAuthError(cause));
    } finally {
      setCodeBusy(false);
    }
  }

  function toggle(): void {
    setReveal(false);
    setMode(mode === 'login' ? 'register' : 'login');
    setError('');
    setInviteCode('');
    setEmailCode('');
    setCodeNotice('');
    setCodeBusy(false);
    setCooldown(0);
  }

  const showInvite = mode === 'register' && regMode === 'invite';
  const showEmailCode = mode === 'register' && regMode === 'email_code';

  return (
    <div className="web-auth-form">
      <p className="web-auth-eyebrow">你的笔记工作区</p>
      <h1 className="web-auth-title">{mode === 'login' ? '登录 Z-Notes' : '创建账号'}</h1>
      <p className="web-auth-sub">在浏览器和桌面端同步笔记。</p>
      {notice && <p className="web-auth-notice" role="status">{notice}</p>}
      <form onSubmit={event => { event.preventDefault(); void submit(); }}>
        <label>
          邮箱
          <input
            type="email"
            disabled={busy}
            autoComplete="username"
            value={email}
            onChange={event => setEmail(event.target.value)}
            required
            placeholder="you@example.com"
          />
        </label>
        <label>
          <span className="password-label">密码</span>
          <input
            disabled={busy}
            type={reveal ? 'text' : 'password'}
            autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
            value={password}
            onChange={event => setPassword(event.target.value)}
            required
            minLength={8}
            placeholder="至少 8 位"
          />
        </label>
        <button
          type="button"
          className="web-auth-link reveal"
          aria-pressed={reveal}
          onClick={() => setReveal(!reveal)}
        >
          {reveal ? '隐藏密码' : '显示密码'}
        </button>
        {showInvite && (
          <label>
            <span className="password-label">邀请码</span>
            <input
              type="text"
              disabled={busy}
              autoComplete="off"
              aria-label="邀请码"
              aria-required="true"
              value={inviteCode}
              onChange={event => setInviteCode(event.target.value)}
              placeholder="请输入管理员提供的邀请码"
            />
          </label>
        )}
        {showEmailCode && (
          <div className="web-auth-code-row">
            <label>
              <span className="password-label">邮箱验证码</span>
              <input
                type="text"
                disabled={busy}
                inputMode="numeric"
                maxLength={6}
                autoComplete="one-time-code"
                aria-label="邮箱验证码"
                aria-required="true"
                value={emailCode}
                onChange={event => setEmailCode(event.target.value)}
                placeholder="6 位邮箱验证码"
              />
            </label>
            <button
              type="button"
              className="web-auth-code-button"
              disabled={busy || codeBusy || cooldown > 0}
              onClick={() => void sendCode()}
            >
              {cooldown > 0
                ? `${cooldown} 秒后重发`
                : codeBusy
                  ? '发送中…'
                  : '获取验证码'}
            </button>
          </div>
        )}
        {showEmailCode && codeNotice && (
          <p className="web-auth-code-notice" role="status">{codeNotice}</p>
        )}
        {error && (
          <p className="web-auth-error" role="alert">{error}</p>
        )}
        <button className="web-auth-primary" type="submit" disabled={busy}>
          {busy ? '请稍候…' : mode === 'login' ? '登录' : '注册并登录'}
        </button>
      </form>
      <footer>
        <button className="web-auth-link" type="button" onClick={toggle}>
          {mode === 'login' ? '还没有账号？注册一个' : '已有账号？直接登录'}
        </button>
        <span className="web-auth-server">{serverUrl}</span>
      </footer>
    </div>
  );
}
