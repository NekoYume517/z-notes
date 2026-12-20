import { useEffect, useMemo, useState } from 'react';
import {
  adminErrorMessage,
  type AdminActivityEvent,
  type AdminApi,
  type RegistrationMode,
} from '../../lib/adminApi';
import {
  Badge,
  Button,
  Card,
  EmptyBlock,
  ErrorBlock,
  Field,
  IconButton,
  LoadingBlock,
  Segmented,
  Select,
  Spinner,
} from '../components';
import { Icon } from '../icons';
import { REGISTRATION_MODE_LABELS, formatDateTime, formatRelativeTime } from '../format';
import { useResource } from '../useResource';

type Category = 'all' | 'auth' | 'admin' | 'other';

const ACTION_LABELS: Record<string, string> = {
  login: '登录',
  login_failed: '登录失败',
  logout: '退出登录',
  register: '注册账号',
  note_write: '保存笔记',
  setup: '完成首次部署初始化',
  admin_settings_update: '更新注册与邮件设置',
  admin_user_update: '更新用户',
  admin_user_reset_password: '重置用户密码',
  admin_user_delete: '删除用户',
  admin_invite_create: '生成邀请码',
  admin_invite_revoke: '撤销邀请码',
  admin_attachment_cleanup: '清理未引用附件',
  admin_smtp_test: '发送测试邮件',
  admin_email_code: '发送注册验证码',
  admin_action: '管理操作',
  share_created: '创建分享链接',
  share_revoked: '撤销分享链接',
  temp_share_created: '创建临时分享',
  temp_share_revoked: '撤销临时分享',
};

const MODE_OPTIONS: Array<{ value: RegistrationMode; label: string }> = [
  { value: 'open', label: '直接注册' },
  { value: 'email', label: '需要邮箱验证码' },
  { value: 'invite', label: '管理员邀请码' },
];

function categoryOf(action: string): Exclude<Category, 'all'> {
  const value = action.toLowerCase();
  if (/(login|logout|register|refresh|device|token|password|auth|session)/.test(value)) return 'auth';
  if (/(admin|user|invite|cleanup|setting|smtp|registration|setup|role|delete|share|email_code)/.test(value)) {
    return 'admin';
  }
  return 'other';
}

function actionLabel(action: string): string {
  const key = action.toLowerCase();
  if (ACTION_LABELS[key]) return ACTION_LABELS[key];
  const humanized = action.replace(/[_.]+/g, ' ').trim();
  return humanized || '未知操作';
}

function levelTone(level: string): 'neutral' | 'warning' | 'danger' | 'success' {
  const value = level.toLowerCase();
  if (['error', 'fail', 'failed', 'critical'].includes(value)) return 'danger';
  if (['warn', 'warning'].includes(value)) return 'warning';
  if (['success', 'ok'].includes(value)) return 'success';
  return 'neutral';
}

export default function ActivitySection({
  api,
  onNavigate,
}: {
  api: AdminApi;
  onNavigate?: (section: 'registration') => void;
}) {
  const activity = useResource(() => api.activity(80), [api]);
  const settings = useResource(() => api.settings(), [api]);

  const [category, setCategory] = useState<Category>('all');
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<RegistrationMode>('open');
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveNotice, setSaveNotice] = useState('');
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    if (settings.data) setMode(settings.data.mode);
  }, [settings.data]);

  const events = activity.data ?? [];
  const filteredEvents = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return events.filter(event => {
      if (category !== 'all' && categoryOf(event.action) !== category) return false;
      if (!needle) return true;
      return [event.actor, event.action, actionLabel(event.action), event.detail, event.target, event.ip]
        .join(' ')
        .toLowerCase()
        .includes(needle);
    });
  }, [events, category, query]);

  async function saveMode(): Promise<void> {
    if (saveBusy) return;
    setSaveBusy(true);
    setSaveNotice('');
    setSaveError('');
    try {
      await api.saveSettings({ mode });
      setSaveNotice('系统设置已保存');
      await settings.reload();
    } catch (cause) {
      setSaveError(adminErrorMessage(cause, '保存设置失败，请稍后重试'));
    } finally {
      setSaveBusy(false);
    }
  }

  const data = settings.data;
  const dirty = !!data && mode !== data.mode;

  return (
    <div className="admin-section-stack">
      <Card
        title="活动记录"
        subtitle={activity.data ? `最近 ${events.length} 条系统与管理操作` : '登录、管理与系统事件'}
        actions={
          <IconButton
            label="刷新活动记录"
            icon="refresh"
            spinning={activity.refreshing}
            onClick={() => void activity.reload()}
          />
        }
      >
        <div className="admin-inline-toolbar">
          <Segmented
            ariaLabel="活动类型"
            size="sm"
            value={category}
            onChange={setCategory}
            options={[
              { value: 'all', label: '全部' },
              { value: 'auth', label: '登录' },
              { value: 'admin', label: '管理' },
              { value: 'other', label: '其他' },
            ]}
          />
          <div className="admin-search">
            <Icon name="search" size={16} />
            <input
              className="admin-search-input"
              type="search"
              value={query}
              placeholder="搜索操作、用户或目标"
              aria-label="搜索活动记录"
              onChange={event => setQuery(event.target.value)}
            />
          </div>
        </div>

        {activity.loading && !activity.data ? (
          <LoadingBlock text="正在加载活动记录…" />
        ) : activity.error && !activity.data ? (
          <ErrorBlock message={activity.error} onRetry={() => void activity.reload()} />
        ) : filteredEvents.length === 0 ? (
          <EmptyBlock
            icon="activity"
            title={events.length === 0 ? '还没有活动记录' : '没有匹配的活动'}
            hint={events.length === 0 ? '用户登录、管理操作等事件会记录在这里' : '调整筛选条件或搜索关键词'}
          />
        ) : (
          <ul className="admin-activity-list">
            {filteredEvents.map(event => {
              const categoryName = categoryOf(event.action);
              const icon = categoryName === 'auth' ? 'lock' : categoryName === 'admin' ? 'shield' : 'activity';
              return (
                <li key={event.id} className="admin-activity-item">
                  <span className={`admin-activity-icon is-${categoryName}`} aria-hidden="true">
                    <Icon name={icon} size={15} />
                  </span>
                  <div className="admin-activity-main">
                    <div className="admin-activity-line">
                      <span className="admin-activity-action">{actionLabel(event.action)}</span>
                      {event.actor && <span className="admin-activity-actor">{event.actor}</span>}
                      {event.level && levelTone(event.level) !== 'neutral' && (
                        <span className={`admin-badge admin-badge-${levelTone(event.level)}`}>
                          {event.level}
                        </span>
                      )}
                    </div>
                    {event.detail && <p className="admin-activity-detail">{event.detail}</p>}
                    <div className="admin-activity-meta">
                      {event.target && <span>目标：{event.target}</span>}
                      {event.ip && <span className="admin-mono">{event.ip}</span>}
                      <span title={formatDateTime(event.createdAt)}>
                        {formatRelativeTime(event.createdAt)}
                      </span>
                    </div>
                  </div>
                  <time
                    className="admin-activity-time"
                    dateTime={event.createdAt ? new Date(event.createdAt).toISOString() : undefined}
                  >
                    {formatDateTime(event.createdAt)}
                  </time>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Card
        title="系统设置"
        subtitle="服务器的注册方式与邮件服务状态"
        actions={
          <IconButton
            label="刷新系统设置"
            icon="refresh"
            spinning={settings.refreshing}
            onClick={() => void settings.reload()}
          />
        }
      >
        {settings.loading && !data ? (
          <LoadingBlock text="正在加载系统设置…" />
        ) : settings.error && !data ? (
          <ErrorBlock message={settings.error} onRetry={() => void settings.reload()} />
        ) : data ? (
          <>
            <div className="admin-form-grid">
              <Field
                label="注册方式"
                hint="决定谁可以创建账号；SMTP 与邀请码在「注册与邀请」页管理"
              >
                <Select
                  ariaLabel="注册方式"
                  value={mode}
                  disabled={saveBusy}
                  onChange={value => {
                    setMode(value as RegistrationMode);
                    setSaveNotice('');
                    setSaveError('');
                  }}
                  options={MODE_OPTIONS.map(option => ({
                    value: option.value,
                    label: option.label,
                  }))}
                />
              </Field>
              <div className="admin-setting-row">
                <div className="admin-setting-copy">
                  <span className="admin-field-label">SMTP 邮件服务</span>
                  <span className="admin-field-hint">
                    {data.smtpConfigured && data.smtp.host
                      ? `${data.smtp.host}:${data.smtp.port}${data.smtp.from ? ` · ${data.smtp.from}` : ''}`
                      : data.smtpConfigured
                        ? '已配置'
                        : '未配置'}
                  </span>
                </div>
                <Badge tone={data.smtpConfigured ? 'success' : 'neutral'}>
                  {data.smtpConfigured ? '已配置' : '未配置'}
                </Badge>
              </div>
              <div className="admin-setting-row">
                <div className="admin-setting-copy">
                  <span className="admin-field-label">首次初始化</span>
                  <span className="admin-field-hint">
                    {data.setupCompleted ? '服务器已完成首次部署设置' : '服务器尚未完成首次部署设置'}
                  </span>
                </div>
                <Badge tone={data.setupCompleted ? 'success' : 'warning'}>
                  {data.setupCompleted ? '已完成' : '未完成'}
                </Badge>
              </div>
              <div className="admin-setting-row">
                <div className="admin-setting-copy">
                  <span className="admin-field-label">当前注册方式</span>
                  <span className="admin-field-hint">
                    {REGISTRATION_MODE_LABELS[data.mode] ?? data.mode}
                  </span>
                </div>
                {onNavigate && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onNavigate('registration')}
                  >
                    管理注册与邀请
                  </Button>
                )}
              </div>
            </div>
            {saveError && <p className="admin-form-error" role="alert">{saveError}</p>}
            {saveNotice && (
              <p className="admin-inline-success" role="status">
                <Icon name="check" size={15} />
                <span>{saveNotice}</span>
              </p>
            )}
            <div className="admin-form-actions">
              {saveBusy && <Spinner size={16} />}
              <Button
                variant="primary"
                busy={saveBusy}
                disabled={!dirty}
                onClick={() => void saveMode()}
              >
                保存设置
              </Button>
            </div>
          </>
        ) : null}
      </Card>
    </div>
  );
}
