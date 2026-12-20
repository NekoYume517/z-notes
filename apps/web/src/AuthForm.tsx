import { useState } from 'react';
import { registerAccount, loginWithPassword, type Session } from './lib/auth';
import './Login.css';

export interface AuthFormProps {
  serverUrl: string;
  onlogin: (session: Session) => void;
  /** Short note shown above the form (e.g. desktop authorization hint). */
  notice?: string;
  /** Injectable for tests; defaults to the real browser auth helpers. */
  login?: (email: string, password: string, options: { serverUrl: string }) => Promise<Session>;
  register?: (email: string, password: string, options: { serverUrl: string }) => Promise<void>;
}

const MESSAGES: Record<string, string> = {
  invalid_credentials: '邮箱或密码不正确',
  invalid_email: '请输入有效的邮箱地址',
  weak_password: '密码太短或太常见，请换一个',
  email_taken: '这个邮箱已经注册过，请直接登录',
  network_error: '无法连接服务器，请检查网络',
};

export function describeAuthError(cause: unknown): string {
  const code =
    typeof cause === 'object' && cause !== null && 'code' in cause
      ? String((cause as { code: unknown }).code)
      : '';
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
}: AuthFormProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(): Promise<void> {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      if (mode === 'register') {
        await register(email, password, { serverUrl });
      }
      const session = await login(email, password, { serverUrl });
      onlogin(session);
    } catch (cause) {
      setError(describeAuthError(cause));
    } finally {
      setBusy(false);
    }
  }

  function toggle(): void {
    setReveal(false);
    setMode(mode === 'login' ? 'register' : 'login');
    setError('');
  }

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
