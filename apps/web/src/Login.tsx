import { useState } from 'react';
import './Login.css';
import Landscape from '../../desktop/src/lib/design/Landscape';
import { registerAccount, loginWithPassword } from './lib/bridge';
import type { Session } from './lib/auth';

interface Props {
  serverUrl: string;
  onlogin: (session: Session) => void;
}

export default function Login({ serverUrl, onlogin }: Props) {

  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const MESSAGES: Record<string, string> = {
    invalid_credentials: '邮箱或密码不正确',
    invalid_email: '请输入有效的邮箱地址',
    weak_password: '密码太短或太常见，请换一个',
    email_taken: '这个邮箱已经注册过，请直接登录',
    network_error: '无法连接服务器，请检查网络',
  };

  function describe(cause: unknown): string {
    const code =
      typeof cause === 'object' && cause !== null && 'code' in cause
        ? String((cause as { code: unknown }).code)
        : '';
    if (code && MESSAGES[code]) return MESSAGES[code];
    if (cause instanceof Error) return cause.message;
    return '登录失败，请重试';
  }

  async function submit(): Promise<void> {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      if (mode === 'register') {
        await registerAccount(email, password, { serverUrl });
      }
      const session = await loginWithPassword(email, password, { serverUrl });
      onlogin(session);
    } catch (cause) {
      setError(describe(cause));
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
    <main className="login-page">
      <section className="login-card">
        <div className="landscape"><Landscape /></div>
        <header>
          <span className="mark" aria-hidden="true">Z</span>
          <div>
            <h1>{mode === 'login' ? '登录 Z-Notes' : '创建账号'}</h1>
            <p className="sub">在浏览器和桌面端同步笔记。</p>
          </div>
        </header>

        <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <label>
            邮箱
            <input
              type="email" disabled={busy}
              autoComplete="username"
              value={email} onChange={(event) => setEmail(event.target.value)}
              required
              placeholder="you@example.com"
            />
          </label>
          <label>
            <span className="password-label">密码</span>
            <input
              disabled={busy} type={reveal ? 'text' : 'password'}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              value={password} onChange={(event) => setPassword(event.target.value)}
              required
              minLength={8}
              placeholder="至少 8 位"
            />
          </label>
          <button type="button" className="link reveal" aria-pressed={reveal}
            onClick={() => setReveal(!reveal)}>{reveal ? '隐藏密码' : '显示密码'}</button>
          {error && (
            <p className="error" role="alert">{error}</p>
          )}
          <button className="primary" type="submit" disabled={busy}>
            {busy ? '请稍候…' : mode === 'login' ? '登录' : '注册并登录'}
          </button>
        </form>

        <footer>
          <button className="link" type="button" onClick={toggle}>
            {mode === 'login' ? '还没有账号？注册一个' : '已有账号？直接登录'}
          </button>
          <span className="server">{serverUrl}</span>
        </footer>
      </section>
    </main>
  );
}
