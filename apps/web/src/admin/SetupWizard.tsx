/**
 * First-deployment setup wizard.
 *
 * Shown full-screen before login/workspace whenever `GET /api/setup/status`
 * reports `needs_setup: true`. Three steps: admin account → registration &
 * SMTP configuration → review/complete (creates the admin through
 * `POST /api/setup/complete`, signs the admin in and enters `/admin`).
 */

import { useState } from 'react';
import { loginWithPassword, originOf, type Session } from '../lib/auth';
import {
  adminErrorMessage,
  defaultSetupApi,
  type RegistrationMode,
  type SetupApi,
  type SmtpConfig,
} from '../lib/adminApi';
import { REGISTRATION_MODE_LABELS } from './format';
import { Button, Field, Segmented, TextInput, ThemeToggle, BrandMark } from './components';
import { Icon, type AdminIconName } from './icons';
import './admin.css';
import './setup-wizard.css';

export interface SetupWizardProps {
  setupApi?: SetupApi;
  login?: (
    email: string,
    password: string,
    options: { serverUrl: string },
  ) => Promise<Session>;
  onComplete: (session: Session) => void;
}

type Step = 1 | 2 | 3;

interface Errors {
  email?: string;
  password?: string;
  confirm?: string;
  host?: string;
  port?: string;
  from?: string;
  mode?: string;
  general?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MODE_OPTIONS: Array<{
  value: RegistrationMode;
  title: string;
  description: string;
  icon: AdminIconName;
}> = [
  {
    value: 'open',
    title: '直接注册',
    description: '任何访问服务器的人都可以直接注册账号，无需邮箱验证或邀请码。',
    icon: 'users',
  },
  {
    value: 'email',
    title: '需要邮箱验证码',
    description: '新用户注册时需要输入邮箱验证码，需要配置下方 SMTP 邮件服务。',
    icon: 'mail',
  },
  {
    value: 'invite',
    title: '管理员邀请码',
    description: '新用户必须填写管理员在后台生成的邀请码才能注册，适合小团队。',
    icon: 'key',
  },
];

const STEP_META: Array<{ step: Step; label: string; hint: string }> = [
  { step: 1, label: '管理员账号', hint: '创建第一个管理员' },
  { step: 2, label: '基本配置', hint: '注册方式与邮件' },
  { step: 3, label: '完成', hint: '确认并进入后台' },
];

function validateStep1(email: string, password: string, confirm: string): Errors {
  const errors: Errors = {};
  const trimmed = email.trim();
  if (!trimmed) errors.email = '请输入管理员邮箱';
  else if (!EMAIL_PATTERN.test(trimmed)) errors.email = '请输入有效的邮箱地址';
  if (!password) errors.password = '请输入密码';
  else if (password.length < 8) errors.password = '密码至少需要 8 位';
  if (!confirm) errors.confirm = '请再次输入密码';
  else if (confirm !== password) errors.confirm = '两次输入的密码不一致';
  return errors;
}

function validateStep2(mode: RegistrationMode, smtp: SmtpConfig): Errors {
  const errors: Errors = {};
  const port = Number(smtp.port);
  if (!Number.isFinite(port) || port <= 0 || port > 65535 || !Number.isInteger(port)) {
    errors.port = '端口需为 1–65535 之间的整数';
  }
  if (mode === 'email') {
    if (!smtp.host.trim()) errors.host = '邮箱验证码模式需要填写 SMTP 主机';
    if (!smtp.from.trim()) errors.from = '邮箱验证码模式需要填写发件人地址';
  }
  const fromAddress = /<([^>]+)>/.exec(smtp.from.trim())?.[1]?.trim() ?? smtp.from.trim();
  if (fromAddress && !EMAIL_PATTERN.test(fromAddress)) {
    errors.from = '发件人地址格式不正确';
  }
  return errors;
}

export default function SetupWizard({ setupApi, login, onComplete }: SetupWizardProps) {
  const api = setupApi ?? defaultSetupApi();
  const loginFn = login ?? loginWithPassword;

  const [step, setStep] = useState<Step>(1);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [reveal, setReveal] = useState(false);
  const [mode, setMode] = useState<RegistrationMode>('open');
  const [smtp, setSmtp] = useState<SmtpConfig>({
    host: '',
    port: 587,
    username: '',
    password: '',
    from: '',
    secure: false,
  });
  const [testTo, setTestTo] = useState('');
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  function patchSmtp(patch: Partial<SmtpConfig>): void {
    setSmtp(prev => ({ ...prev, ...patch }));
  }

  function goNextFromStep1(): void {
    const nextErrors = validateStep1(email, password, confirm);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    setTestResult(null);
    setStep(2);
  }

  function goNextFromStep2(): void {
    const nextErrors = validateStep2(mode, smtp);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    setStep(3);
  }

  function back(): void {
    setErrors({});
    if (step === 2) setStep(1);
    else if (step === 3) setStep(2);
  }

  async function sendTestMail(): Promise<void> {
    if (testBusy) return;
    setTestResult(null);
    if (!EMAIL_PATTERN.test(testTo.trim())) {
      setTestResult({ ok: false, text: '请输入有效的测试收件邮箱' });
      return;
    }
    if (!smtp.host.trim() || !smtp.from.trim()) {
      setTestResult({ ok: false, text: '请先填写 SMTP 主机与发件人地址' });
      return;
    }
    setTestBusy(true);
    try {
      const result = await api.testSmtp(testTo.trim(), smtp);
      setTestResult({ ok: result.ok, text: result.message });
    } catch (cause) {
      setTestResult({ ok: false, text: adminErrorMessage(cause, '测试邮件发送失败') });
    } finally {
      setTestBusy(false);
    }
  }

  async function finish(): Promise<void> {
    if (busy) return;
    setErrors({});
    setBusy(true);
    try {
      await api.complete({ email: email.trim(), password, mode, smtp });
      let session: Session;
      try {
        session = await loginFn(email.trim(), password, { serverUrl: originOf() });
      } catch (cause) {
        throw Object.assign(
          new Error(`初始化已完成，但自动登录失败：${adminErrorMessage(cause, '请前往登录页登录')}`),
          { code: 'login_after_setup' },
        );
      }
      setDone(true);
      onComplete(session);
    } catch (cause) {
      const message = adminErrorMessage(cause, '初始化失败，请稍后重试');
      const alreadyDone =
        cause && typeof cause === 'object' && (cause as { code?: string }).code === 'login_after_setup';
      setErrors({
        general: alreadyDone
          ? `${message}`
          : message,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="setup-shell" data-testid="setup-wizard">
      <header className="setup-topbar">
        <div className="setup-brand">
          <BrandMark size={34} />
          <div>
            <div className="setup-brand-name">Z-Notes</div>
            <div className="setup-brand-tag">首次部署向导</div>
          </div>
        </div>
        <ThemeToggle />
      </header>

      <main className="setup-main">
        <div className="setup-intro">
          <p className="setup-eyebrow">欢迎使用 Z-Notes 自托管服务器</p>
          <h1 className="setup-title">初始化你的笔记服务器</h1>
          <p className="setup-subtitle">
            只需几步：创建管理员账号、选择注册方式与邮件服务，完成后即可在管理面板中管理系统。
          </p>
        </div>

        <ol className="setup-progress" aria-label="初始化步骤">
          {STEP_META.map((item, index) => {
            const state = step === item.step ? 'current' : step > item.step || done ? 'done' : 'todo';
            return (
              <li
                key={item.step}
                className={`setup-progress-item is-${state}`}
                aria-current={state === 'current' ? 'step' : undefined}
              >
                <span className="setup-progress-index">
                  {state === 'done' ? <Icon name="check" size={13} /> : item.step}
                </span>
                <span className="setup-progress-copy">
                  <span className="setup-progress-label">{item.label}</span>
                  <span className="setup-progress-hint">{item.hint}</span>
                </span>
                {index < STEP_META.length - 1 && (
                  <span className="setup-progress-line" aria-hidden="true" />
                )}
              </li>
            );
          })}
        </ol>

        <section className="setup-card" key={step}>
          {step === 1 && (
            <div className="setup-panel" data-step="1">
              <div className="setup-panel-head">
                <h2>创建管理员账号</h2>
                <p>管理员同时也是普通用户：可以登录网页端、桌面端，并拥有管理面板权限。</p>
              </div>
              <div className="setup-form">
                <Field label="管理员邮箱" required error={errors.email}>
                  <TextInput
                    type="email"
                    value={email}
                    autoComplete="username"
                    placeholder="admin@example.com"
                    disabled={busy}
                    ariaLabel="管理员邮箱"
                    onChange={value => {
                      setEmail(value);
                      if (errors.email) setErrors(prev => ({ ...prev, email: undefined }));
                    }}
                  />
                </Field>
                <div className="setup-form-grid">
                  <Field label="密码" required error={errors.password} hint="至少 8 位，建议包含字母与数字">
                    <TextInput
                      type={reveal ? 'text' : 'password'}
                      value={password}
                      autoComplete="new-password"
                      placeholder="至少 8 位"
                      disabled={busy}
                      ariaLabel="密码"
                      onChange={value => {
                        setPassword(value);
                        if (errors.password) setErrors(prev => ({ ...prev, password: undefined }));
                      }}
                    />
                  </Field>
                  <Field label="确认密码" required error={errors.confirm}>
                    <TextInput
                      type={reveal ? 'text' : 'password'}
                      value={confirm}
                      autoComplete="new-password"
                      placeholder="再次输入密码"
                      disabled={busy}
                      ariaLabel="确认密码"
                      onChange={value => {
                        setConfirm(value);
                        if (errors.confirm) setErrors(prev => ({ ...prev, confirm: undefined }));
                      }}
                    />
                  </Field>
                </div>
                <button
                  type="button"
                  className="setup-reveal"
                  aria-pressed={reveal}
                  onClick={() => setReveal(prev => !prev)}
                >
                  {reveal ? '隐藏密码' : '显示密码'}
                </button>
              </div>
              <div className="setup-actions">
                <span className="setup-step-hint">下一步：选择注册方式并配置邮件服务</span>
                <Button variant="primary" onClick={goNextFromStep1}>
                  下一步
                </Button>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="setup-panel" data-step="2">
              <div className="setup-panel-head">
                <h2>注册方式与邮件服务</h2>
                <p>决定谁可以创建账号；之后可以随时在管理面板调整。</p>
              </div>

              <div className="setup-mode-grid" role="radiogroup" aria-label="注册方式">
                {MODE_OPTIONS.map(option => (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={mode === option.value}
                    className={`setup-mode-card ${mode === option.value ? 'is-selected' : ''}`}
                    onClick={() => {
                      setMode(option.value);
                      setTestResult(null);
                    }}
                  >
                    <span className="setup-mode-icon" aria-hidden="true">
                      <Icon name={option.icon} size={18} />
                    </span>
                    <span className="setup-mode-copy">
                      <span className="setup-mode-title">
                        {option.title}
                        {mode === option.value && (
                          <span className="setup-mode-check" aria-hidden="true">
                            <Icon name="check" size={12} />
                          </span>
                        )}
                      </span>
                      <span className="setup-mode-desc">{option.description}</span>
                    </span>
                  </button>
                ))}
              </div>

              <div className="setup-smtp">
                <div className="setup-section-head">
                  <h3>
                    邮件服务（SMTP）
                    {mode === 'email' && <span className="setup-required-tag">必填</span>}
                  </h3>
                  <p>
                    {mode === 'email'
                      ? '用于发送注册邮箱验证码。'
                      : '可选，用于发送系统通知与测试邮件。'}
                  </p>
                </div>
                <div className="setup-form-grid">
                  <Field label="SMTP 主机" error={errors.host} required={mode === 'email'}>
                    <TextInput
                      value={smtp.host}
                      placeholder="smtp.example.com"
                      disabled={busy}
                      ariaLabel="SMTP 主机"
                      onChange={value => {
                        patchSmtp({ host: value });
                        if (errors.host) setErrors(prev => ({ ...prev, host: undefined }));
                      }}
                    />
                  </Field>
                  <Field label="端口" error={errors.port}>
                    <TextInput
                      value={String(smtp.port)}
                      type="number"
                      min={1}
                      max={65535}
                      placeholder="587"
                      disabled={busy}
                      ariaLabel="SMTP 端口"
                      onChange={value => {
                        patchSmtp({ port: Number(value) || 0 });
                        if (errors.port) setErrors(prev => ({ ...prev, port: undefined }));
                      }}
                    />
                  </Field>
                  <Field label="用户名">
                    <TextInput
                      value={smtp.username}
                      placeholder="noreply@example.com"
                      autoComplete="off"
                      disabled={busy}
                      ariaLabel="SMTP 用户名"
                      onChange={value => patchSmtp({ username: value })}
                    />
                  </Field>
                  <Field label="密码">
                    <TextInput
                      value={smtp.password}
                      type="password"
                      placeholder="SMTP 授权码或密码"
                      autoComplete="new-password"
                      disabled={busy}
                      ariaLabel="SMTP 密码"
                      onChange={value => patchSmtp({ password: value })}
                    />
                  </Field>
                  <Field label="发件人地址" error={errors.from} required={mode === 'email'}>
                    <TextInput
                      value={smtp.from}
                      placeholder="Z-Notes <noreply@example.com>"
                      disabled={busy}
                      ariaLabel="发件人地址"
                      onChange={value => {
                        patchSmtp({ from: value });
                        if (errors.from) setErrors(prev => ({ ...prev, from: undefined }));
                      }}
                    />
                  </Field>
                  <Field label="加密方式" hint={smtp.secure ? 'SSL/TLS，常用端口 465' : 'STARTTLS，常用端口 587'}>
                    <Segmented
                      ariaLabel="SMTP 加密方式"
                      value={smtp.secure ? 'ssl' : 'starttls'}
                      onChange={value => patchSmtp({ secure: value === 'ssl' })}
                      options={[
                        { value: 'starttls', label: 'STARTTLS' },
                        { value: 'ssl', label: 'SSL/TLS' },
                      ]}
                    />
                  </Field>
                </div>
                <div className="setup-test-row">
                  <div className="setup-test-input">
                    <TextInput
                      type="email"
                      value={testTo}
                      placeholder="测试收件邮箱，例如 you@example.com"
                      disabled={busy || testBusy}
                      ariaLabel="测试收件邮箱"
                      onChange={value => {
                        setTestTo(value);
                        setTestResult(null);
                      }}
                    />
                  </div>
                  <Button
                    variant="secondary"
                    icon="mail"
                    busy={testBusy}
                    disabled={busy || !testTo.trim()}
                    onClick={() => void sendTestMail()}
                  >
                    发送测试邮件
                  </Button>
                </div>
                {testResult && (
                  <p
                    className={`setup-test-result ${testResult.ok ? 'is-ok' : 'is-error'}`}
                    role={testResult.ok ? 'status' : 'alert'}
                  >
                    {testResult.text}
                  </p>
                )}
              </div>

              <div className="setup-actions">
                <Button variant="ghost" onClick={back} disabled={busy}>
                  上一步
                </Button>
                <Button variant="primary" onClick={goNextFromStep2}>
                  下一步
                </Button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="setup-panel" data-step="3">
              <div className="setup-panel-head">
                <h2>确认并完成</h2>
                <p>请核对以下初始化设置，完成后将创建管理员并进入管理面板。</p>
              </div>
              <dl className="setup-summary">
                <div>
                  <dt>管理员邮箱</dt>
                  <dd>{email.trim()}</dd>
                </div>
                <div>
                  <dt>注册方式</dt>
                  <dd>{REGISTRATION_MODE_LABELS[mode]}</dd>
                </div>
                <div>
                  <dt>邮件服务</dt>
                  <dd>
                    {smtp.host.trim()
                      ? `${smtp.host.trim()}:${smtp.port} · ${smtp.secure ? 'SSL/TLS' : 'STARTTLS'}${smtp.from.trim() ? ` · ${smtp.from.trim()}` : ''}`
                      : '未配置（之后可在管理面板配置）'}
                  </dd>
                </div>
              </dl>
              <p className="setup-note">
                <Icon name="shield" size={16} />
                <span>这些设置之后都可以在管理面板的「注册与邀请」中修改。</span>
              </p>
              {errors.general && (
                <p className="setup-error" role="alert">{errors.general}</p>
              )}
              <div className="setup-actions">
                <Button variant="ghost" onClick={back} disabled={busy}>
                  上一步
                </Button>
                <Button
                  variant="primary"
                  busy={busy}
                  onClick={() => void finish()}
                  data-testid="setup-finish"
                >
                  {busy ? '正在完成初始化…' : '完成设置并进入管理后台'}
                </Button>
              </div>
            </div>
          )}
        </section>

        <p className="setup-footnote">
          Z-Notes · 本地优先的笔记工作区 · 初始化完成后可使用同一账号登录网页端与桌面端
        </p>
      </main>
    </div>
  );
}
