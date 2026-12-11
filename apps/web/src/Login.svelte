<script lang="ts">
  import { registerAccount, loginWithPassword } from './lib/bridge';
  import type { Session } from './lib/auth';

  interface Props {
    serverUrl: string;
    onlogin: (session: Session) => void;
  }

  let { serverUrl, onlogin }: Props = $props();

  let mode = $state<'login' | 'register'>('login');
  let email = $state('');
  let password = $state('');
  let busy = $state(false);
  let error = $state('');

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
    error = '';
    busy = true;
    try {
      if (mode === 'register') {
        await registerAccount(email, password, { serverUrl });
      }
      const session = await loginWithPassword(email, password, { serverUrl });
      onlogin(session);
    } catch (cause) {
      error = describe(cause);
    } finally {
      busy = false;
    }
  }

  function toggle(): void {
    mode = mode === 'login' ? 'register' : 'login';
    error = '';
  }
</script>

<main class="login-page">
  <section class="login-card">
    <header>
      <span class="mark" aria-hidden="true">Z</span>
      <div>
        <h1>Z-Notes</h1>
        <p class="sub">在浏览器里使用你的笔记，和桌面端保持同步。</p>
      </div>
    </header>

    <form onsubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label>
        邮箱
        <input
          type="email"
          autocomplete="username"
          bind:value={email}
          required
          placeholder="you@example.com"
        />
      </label>
      <label>
        密码
        <input
          type="password"
          autocomplete={mode === 'register' ? 'new-password' : 'current-password'}
          bind:value={password}
          required
          minlength="8"
          placeholder="至少 8 位"
        />
      </label>
      {#if error}
        <p class="error" role="alert">{error}</p>
      {/if}
      <button class="primary" type="submit" disabled={busy}>
        {busy ? '请稍候…' : mode === 'login' ? '登录' : '注册并登录'}
      </button>
    </form>

    <footer>
      <button class="link" type="button" onclick={toggle}>
        {mode === 'login' ? '还没有账号？注册一个' : '已有账号？直接登录'}
      </button>
      <span class="server">{serverUrl}</span>
    </footer>
  </section>
</main>

<style>
  .login-page {
    display: grid;
    place-items: center;
    height: 100%;
    background: var(--color-bg);
  }

  .login-card {
    width: min(24rem, calc(100vw - 2rem));
    background: var(--color-surface);
    border-radius: 16px;
    box-shadow: 0 18px 50px rgb(15 23 42 / 12%);
    padding: 2rem 1.75rem 1.5rem;
  }

  header {
    display: flex;
    gap: 0.9rem;
    align-items: center;
    margin-bottom: 1.5rem;
  }

  .mark {
    display: grid;
    place-items: center;
    width: 2.6rem;
    height: 2.6rem;
    border-radius: 12px;
    background: var(--color-accent);
    color: var(--color-accent-contrast);
    font-weight: 700;
    font-size: 1.25rem;
  }

  h1 {
    margin: 0;
    font-size: 1.25rem;
  }

  .sub {
    margin: 0.2rem 0 0;
    color: var(--color-text-muted);
    font-size: 0.85rem;
    line-height: 1.4;
  }

  form {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  label {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    font-size: 0.82rem;
    color: var(--color-text);
  }

  input {
    border: 1px solid var(--color-border-strong);
    border-radius: 9px;
    padding: 0.62rem 0.75rem;
    font: inherit;
    font-size: 0.95rem;
  }

  input:focus {
    outline: 2px solid var(--color-focus-ring);
    outline-offset: 1px;
    border-color: transparent;
  }

  .primary {
    margin-top: 0.35rem;
    border: 0;
    border-radius: 9px;
    padding: 0.68rem 1rem;
    background: var(--color-accent);
    color: var(--color-accent-contrast);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  .primary:disabled {
    opacity: 0.6;
    cursor: progress;
  }

  .error {
    margin: 0;
    color: var(--color-danger);
    font-size: 0.83rem;
  }

  footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-top: 1.25rem;
    font-size: 0.8rem;
  }

  .link {
    border: 0;
    padding: 0;
    background: none;
    color: var(--color-accent);
    font: inherit;
    cursor: pointer;
  }

  .server {
    color: var(--color-text-subtle);
    font-family: ui-monospace, monospace;
    font-size: 0.72rem;
  }
  .primary:hover:not(:disabled) { background: var(--color-accent-hover); }
</style>