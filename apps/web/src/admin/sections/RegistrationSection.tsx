import { useEffect, useState } from 'react';
import {
  adminErrorMessage,
  DEFAULT_SMTP,
  type AdminApi,
  type AdminInvite,
  type RegistrationMode,
  type SmtpConfig,
} from '../../lib/adminApi';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  CopyButton,
  EmptyBlock,
  ErrorBlock,
  Field,
  IconButton,
  LoadingBlock,
  Segmented,
  Select,
  TextInput,
  type BadgeTone,
} from '../components';
import { Icon } from '../icons';
import { formatDateTime } from '../format';
import { useResource } from '../useResource';

const MODE_CARDS: Array<{
  value: RegistrationMode;
  title: string;
  description: string;
  icon: 'users' | 'mail' | 'key';
}> = [
  {
    value: 'open',
    title: '直接注册',
    description: '任何访问服务器的人都可以直接注册账号，无需验证。',
    icon: 'users',
  },
  {
    value: 'email',
    title: '需要邮箱验证码',
    description: '注册时需要输入发送到邮箱的验证码，需要配置下方 SMTP 服务。',
    icon: 'mail',
  },
  {
    value: 'invite',
    title: '管理员邀请码',
    description: '新用户必须填写管理员生成的邀请码才能注册。',
    icon: 'key',
  },
];

const EXPIRES_OPTIONS = [
  { value: '86400', label: '1 天' },
  { value: '604800', label: '7 天' },
  { value: '2592000', label: '30 天' },
  { value: '', label: '永不过期' },
];

const USES_OPTIONS = [
  { value: '1', label: '1 次' },
  { value: '5', label: '5 次' },
  { value: '10', label: '10 次' },
  { value: '', label: '不限次数' },
];

function inviteState(invite: AdminInvite, now: number): { label: string; tone: BadgeTone } {
  if (invite.revoked) return { label: '已撤销', tone: 'danger' };
  if (invite.expiresAt && invite.expiresAt <= now) return { label: '已过期', tone: 'warning' };
  if (invite.maxUses !== null && invite.uses >= invite.maxUses) return { label: '已用完', tone: 'warning' };
  return { label: '有效', tone: 'success' };
}

export default function RegistrationSection({ api }: { api: AdminApi }) {
  const registration = useResource(() => api.registration(), [api]);
  const invites = useResource(() => api.invites(), [api]);

  const [mode, setMode] = useState<RegistrationMode>('open');
  const [smtp, setSmtp] = useState<SmtpConfig>(DEFAULT_SMTP);
  const [reveal, setReveal] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveNotice, setSaveNotice] = useState('');
  const [saveError, setSaveError] = useState('');
  const [fieldError, setFieldError] = useState('');

  const [testTo, setTestTo] = useState('');
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const [expires, setExpires] = useState('604800');
  const [maxUses, setMaxUses] = useState('1');
  const [note, setNote] = useState('');
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState('');
  const [created, setCreated] = useState<AdminInvite | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<AdminInvite | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [inviteNotice, setInviteNotice] = useState('');
  const [inviteError, setInviteError] = useState('');

  useEffect(() => {
    if (!registration.data) return;
    setMode(registration.data.mode);
    setSmtp(registration.data.smtp);
  }, [registration.data]);

  function patchSmtp(patch: Partial<SmtpConfig>): void {
    setSmtp(prev => ({ ...prev, ...patch }));
    setSaveNotice('');
  }

  async function save(): Promise<void> {
    if (saveBusy) return;
    setSaveError('');
    setSaveNotice('');
    setFieldError('');
    if (mode === 'email') {
      if (!smtp.host.trim()) {
        setFieldError('邮箱验证码模式需要填写 SMTP 主机');
        return;
      }
      if (!smtp.from.trim()) {
        setFieldError('邮箱验证码模式需要填写发件人地址');
        return;
      }
    }
    const port = Number(smtp.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      setFieldError('端口需为 1–65535 之间的整数');
      return;
    }
    setSaveBusy(true);
    try {
      const saved = await api.saveRegistration({ mode, smtp });
      setMode(saved.mode);
      setSmtp(saved.smtp);
      setSaveNotice('注册与邮件设置已保存');
      await registration.reload();
    } catch (cause) {
      setSaveError(adminErrorMessage(cause, '保存失败，请稍后重试'));
    } finally {
      setSaveBusy(false);
    }
  }

  async function sendTest(): Promise<void> {
    if (testBusy) return;
    setTestResult(null);
    const target = testTo.trim();
    if (!target) {
      setTestResult({ ok: false, text: '请输入测试收件邮箱' });
      return;
    }
    setTestBusy(true);
    try {
      const result = await api.testSmtp(target, smtp);
      setTestResult({ ok: result.ok, text: result.message });
    } catch (cause) {
      setTestResult({ ok: false, text: adminErrorMessage(cause, '测试邮件发送失败') });
    } finally {
      setTestBusy(false);
    }
  }

  async function createInvite(): Promise<void> {
    if (createBusy) return;
    setCreateError('');
    setInviteNotice('');
    setCreateBusy(true);
    try {
      const invite = await api.createInvite({
        expiresInSeconds: expires ? Number(expires) : null,
        maxUses: maxUses ? Number(maxUses) : null,
        note: note.trim() || undefined,
      });
      setCreated(invite);
      setNote('');
      await invites.reload();
    } catch (cause) {
      setCreateError(adminErrorMessage(cause, '生成邀请码失败，请稍后重试'));
    } finally {
      setCreateBusy(false);
    }
  }

  async function revoke(): Promise<void> {
    if (!revokeTarget || revokeBusy) return;
    setRevokeBusy(true);
    setInviteError('');
    try {
      await api.revokeInvite(revokeTarget.code);
      setInviteNotice(`已撤销邀请码 ${revokeTarget.code}`);
      setRevokeTarget(null);
      await invites.reload();
    } catch (cause) {
      setInviteError(adminErrorMessage(cause, '撤销失败，请稍后重试'));
      setRevokeTarget(null);
    } finally {
      setRevokeBusy(false);
    }
  }

  const now = Date.now();
  const inviteList = invites.data ?? [];

  return (
    <div className="admin-section-stack">
      <Card
        title="注册方式"
        subtitle="控制谁可以创建 Z-Notes 账号"
        actions={
          <IconButton
            label="刷新注册设置"
            icon="refresh"
            spinning={registration.refreshing}
            onClick={() => void registration.reload()}
          />
        }
      >
        {registration.loading && !registration.data ? (
          <LoadingBlock text="正在加载注册设置…" />
        ) : registration.error && !registration.data ? (
          <ErrorBlock message={registration.error} onRetry={() => void registration.reload()} />
        ) : (
          <>
            <div className="admin-mode-grid" role="radiogroup" aria-label="注册方式">
              {MODE_CARDS.map(option => (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={mode === option.value}
                  className={`admin-mode-card ${mode === option.value ? 'is-selected' : ''}`}
                  onClick={() => {
                    setMode(option.value);
                    setSaveNotice('');
                  }}
                >
                  <span className="admin-mode-icon" aria-hidden="true">
                    <Icon name={option.icon} size={18} />
                  </span>
                  <span className="admin-mode-copy">
                    <span className="admin-mode-title">
                      {option.title}
                      {mode === option.value && (
                        <span className="admin-mode-radio" aria-hidden="true">
                          <span />
                        </span>
                      )}
                    </span>
                    <span className="admin-mode-desc">{option.description}</span>
                  </span>
                </button>
              ))}
            </div>

            <div className="admin-subsection">
              <div className="admin-subsection-head">
                <h3>SMTP 邮件服务</h3>
                <p>用于发送注册邮箱验证码与系统通知。</p>
              </div>
              <div className="admin-form-grid">
                <Field label="SMTP 主机" required={mode === 'email'}>
                  <TextInput
                    value={smtp.host}
                    placeholder="smtp.example.com"
                    ariaLabel="SMTP 主机"
                    disabled={saveBusy}
                    onChange={value => patchSmtp({ host: value })}
                  />
                </Field>
                <Field label="端口">
                  <TextInput
                    type="number"
                    value={String(smtp.port)}
                    min={1}
                    max={65535}
                    ariaLabel="SMTP 端口"
                    disabled={saveBusy}
                    onChange={value => patchSmtp({ port: Number(value) || 0 })}
                  />
                </Field>
                <Field label="用户名">
                  <TextInput
                    value={smtp.username}
                    placeholder="noreply@example.com"
                    ariaLabel="SMTP 用户名"
                    autoComplete="off"
                    disabled={saveBusy}
                    onChange={value => patchSmtp({ username: value })}
                  />
                </Field>
                <Field label="密码" hint="留空表示保持原有密码不变">
                  <div className="admin-input-with-action">
                    <TextInput
                      type={reveal ? 'text' : 'password'}
                      value={smtp.password}
                      placeholder="SMTP 授权码或密码"
                      ariaLabel="SMTP 密码"
                      autoComplete="new-password"
                      disabled={saveBusy}
                      onChange={value => patchSmtp({ password: value })}
                    />
                    <button
                      type="button"
                      className="admin-input-action"
                      aria-pressed={reveal}
                      onClick={() => setReveal(prev => !prev)}
                    >
                      {reveal ? '隐藏' : '显示'}
                    </button>
                  </div>
                </Field>
                <Field label="发件人地址" required={mode === 'email'}>
                  <TextInput
                    value={smtp.from}
                    placeholder="Z-Notes <noreply@example.com>"
                    ariaLabel="发件人地址"
                    disabled={saveBusy}
                    onChange={value => patchSmtp({ from: value })}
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

              <div className="admin-smtp-test">
                <div className="admin-input-with-action admin-smtp-test-input">
                  <TextInput
                    type="email"
                    value={testTo}
                    placeholder="测试收件邮箱"
                    ariaLabel="测试收件邮箱"
                    disabled={testBusy}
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
                  disabled={!testTo.trim()}
                  onClick={() => void sendTest()}
                >
                  发送测试邮件
                </Button>
              </div>
              {testResult && (
                <p
                  className={`admin-inline-${testResult.ok ? 'success' : 'error'} admin-test-result`}
                  role={testResult.ok ? 'status' : 'alert'}
                >
                  {testResult.text}
                </p>
              )}

              {fieldError && (
                <p className="admin-form-error" role="alert">{fieldError}</p>
              )}
              {saveError && <p className="admin-form-error" role="alert">{saveError}</p>}
              {saveNotice && (
                <p className="admin-inline-success" role="status">
                  <Icon name="check" size={15} />
                  <span>{saveNotice}</span>
                </p>
              )}
              <div className="admin-form-actions">
                <Button variant="primary" busy={saveBusy} onClick={() => void save()}>
                  保存设置
                </Button>
              </div>
            </div>
          </>
        )}
      </Card>

      <Card
        title="邀请码"
        subtitle="为「管理员邀请码」注册方式生成和管理邀请码"
        actions={
          <IconButton
            label="刷新邀请码"
            icon="refresh"
            spinning={invites.refreshing}
            onClick={() => void invites.reload()}
          />
        }
      >
        <div className="admin-invite-create">
          <Field label="有效期">
            <Select
              ariaLabel="邀请码有效期"
              value={expires}
              onChange={setExpires}
              options={EXPIRES_OPTIONS}
            />
          </Field>
          <Field label="可使用次数">
            <Select
              ariaLabel="邀请码可使用次数"
              value={maxUses}
              onChange={setMaxUses}
              options={USES_OPTIONS}
            />
          </Field>
          <Field label="备注（可选）">
            <TextInput
              value={note}
              placeholder="例如：给设计团队"
              ariaLabel="邀请码备注"
              disabled={createBusy}
              onChange={setNote}
            />
          </Field>
          <Button
            variant="primary"
            icon="plus"
            busy={createBusy}
            onClick={() => void createInvite()}
          >
            生成邀请码
          </Button>
        </div>

        {createError && (
          <p className="admin-form-error" role="alert">{createError}</p>
        )}
        {created && (
          <div className="admin-created-invite" role="status">
            <div className="admin-created-invite-copy">
              <span className="admin-created-invite-label">新邀请码已生成</span>
              <code className="admin-created-invite-code">{created.code}</code>
              <span className="admin-muted">
                {created.expiresAt ? `有效期至 ${formatDateTime(created.expiresAt)}` : '永不过期'}
                {' · '}
                {created.maxUses !== null ? `可使用 ${created.maxUses} 次` : '不限次数'}
              </span>
            </div>
            <CopyButton text={created.code} label="复制邀请码" />
          </div>
        )}

        {inviteNotice && (
          <div className="admin-inline-success" role="status">
            <Icon name="check" size={15} />
            <span>{inviteNotice}</span>
          </div>
        )}
        {inviteError && (
          <div className="admin-inline-error" role="alert">{inviteError}</div>
        )}

        {invites.loading && !invites.data ? (
          <LoadingBlock text="正在加载邀请码…" />
        ) : invites.error && !invites.data ? (
          <ErrorBlock message={invites.error} onRetry={() => void invites.reload()} />
        ) : inviteList.length === 0 ? (
          <EmptyBlock
            icon="key"
            title="还没有邀请码"
            hint="选择有效期和使用次数后点击「生成邀请码」"
          />
        ) : (
          <div className="admin-table-scroll">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>邀请码</th>
                  <th>状态</th>
                  <th>使用次数</th>
                  <th>有效期至</th>
                  <th>备注</th>
                  <th>创建时间</th>
                  <th className="admin-col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {inviteList.map(invite => {
                  const state = inviteState(invite, now);
                  return (
                    <tr key={invite.code}>
                      <td>
                        <div className="admin-code-cell">
                          <code className="admin-mono">{invite.code}</code>
                          <CopyButton text={invite.code} compact label="复制邀请码" />
                        </div>
                      </td>
                      <td>
                        <Badge tone={state.tone}>{state.label}</Badge>
                      </td>
                      <td>
                        {invite.uses} / {invite.maxUses !== null ? invite.maxUses : '不限'}
                      </td>
                      <td className="admin-cell-time">
                        {invite.expiresAt ? formatDateTime(invite.expiresAt) : '永不过期'}
                      </td>
                      <td>{invite.note || <span className="admin-muted">—</span>}</td>
                      <td className="admin-cell-time">{formatDateTime(invite.createdAt)}</td>
                      <td className="admin-col-actions">
                        <div className="admin-row-actions">
                          <Button
                            size="sm"
                            variant="danger-ghost"
                            disabled={invite.revoked}
                            onClick={() => setRevokeTarget(invite)}
                          >
                            撤销
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {revokeTarget && (
        <ConfirmDialog
          title="撤销邀请码"
          message={
            <>
              确定要撤销邀请码 <strong className="admin-mono">{revokeTarget.code}</strong> 吗？撤销后该邀请码将无法再用于注册。
            </>
          }
          confirmLabel="撤销邀请码"
          danger
          busy={revokeBusy}
          onCancel={() => setRevokeTarget(null)}
          onConfirm={() => void revoke()}
        />
      )}
    </div>
  );
}
