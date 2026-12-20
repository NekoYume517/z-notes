import { useMemo, useState } from 'react';
import {
  adminErrorMessage,
  type AdminApi,
  type AdminUser,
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
  Modal,
  TextInput,
} from '../components';
import { Icon } from '../icons';
import { formatDateTime, formatRelativeTime } from '../format';
import { useResource } from '../useResource';

const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

function generatePassword(length = 14): string {
  let out = '';
  try {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    for (let index = 0; index < length; index += 1) {
      out += PASSWORD_ALPHABET[bytes[index] % PASSWORD_ALPHABET.length];
    }
  } catch {
    for (let index = 0; index < length; index += 1) {
      out += PASSWORD_ALPHABET[Math.floor(Math.random() * PASSWORD_ALPHABET.length)];
    }
  }
  return out;
}

export default function UsersSection({
  api,
  currentUserId,
}: {
  api: AdminApi;
  currentUserId?: string;
}) {
  const users = useResource(() => api.users(), [api]);
  const [query, setQuery] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState('');
  const [resetResult, setResetResult] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminUser | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const list = users.data ?? [];
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return list;
    return list.filter(
      user =>
        user.email.toLowerCase().includes(needle) ||
        user.id.toLowerCase().includes(needle),
    );
  }, [list, query]);

  async function mutate(user: AdminUser, patch: { role?: 'admin' | 'user'; disabled?: boolean }): Promise<void> {
    if (busyId) return;
    setBusyId(user.id);
    setNotice('');
    setActionError('');
    try {
      await api.updateUser(user.id, patch);
      if (patch.role) {
        setNotice(patch.role === 'admin' ? `已将 ${user.email} 设为管理员` : `已取消 ${user.email} 的管理员权限`);
      } else if (patch.disabled !== undefined) {
        setNotice(patch.disabled ? `已停用 ${user.email}` : `已启用 ${user.email}`);
      }
      await users.reload();
    } catch (cause) {
      setActionError(adminErrorMessage(cause, '操作失败，请稍后重试'));
    } finally {
      setBusyId(null);
    }
  }

  function openReset(user: AdminUser): void {
    setResetTarget(user);
    setResetPassword(generatePassword());
    setResetError('');
    setResetResult(null);
  }

  async function confirmReset(): Promise<void> {
    if (!resetTarget || resetBusy) return;
    const next = resetPassword.trim();
    if (next.length < 8) {
      setResetError('新密码至少需要 8 位');
      return;
    }
    setResetBusy(true);
    setResetError('');
    try {
      const result = await api.resetUserPassword(resetTarget.id, next);
      setResetResult(result.password || next);
      setNotice(`已重置 ${resetTarget.email} 的密码`);
    } catch (cause) {
      setResetError(adminErrorMessage(cause, '重置密码失败，请稍后重试'));
    } finally {
      setResetBusy(false);
    }
  }

  async function confirmDelete(): Promise<void> {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setActionError('');
    try {
      await api.deleteUser(deleteTarget.id);
      setNotice(`已删除用户 ${deleteTarget.email}`);
      setDeleteTarget(null);
      await users.reload();
    } catch (cause) {
      setActionError(adminErrorMessage(cause, '删除失败，请稍后重试'));
      setDeleteTarget(null);
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div className="admin-section-stack">
      <Card
        title="用户管理"
        subtitle={users.data ? `共 ${list.length} 位用户` : '管理系统账号、角色与状态'}
        actions={
          <IconButton
            label="刷新用户列表"
            icon="refresh"
            spinning={users.refreshing}
            onClick={() => void users.reload()}
          />
        }
      >
        <div className="admin-inline-toolbar">
          <div className="admin-search">
            <Icon name="search" size={16} />
            <input
              className="admin-search-input"
              type="search"
              value={query}
              placeholder="搜索邮箱或用户 ID"
              aria-label="搜索用户"
              onChange={event => setQuery(event.target.value)}
            />
          </div>
          {query && <span className="admin-muted">找到 {filtered.length} 位用户</span>}
        </div>

        {notice && (
          <div className="admin-inline-success" role="status">
            <Icon name="check" size={15} />
            <span>{notice}</span>
          </div>
        )}
        {actionError && (
          <div className="admin-inline-error" role="alert">{actionError}</div>
        )}

        {users.loading && !users.data ? (
          <LoadingBlock text="正在加载用户…" />
        ) : users.error && !users.data ? (
          <ErrorBlock message={users.error} onRetry={() => void users.reload()} />
        ) : filtered.length === 0 ? (
          <EmptyBlock
            icon="users"
            title={query ? '没有匹配的用户' : '还没有用户'}
            hint={query ? '换一个关键词试试' : '新用户注册后会出现在这里'}
          />
        ) : (
          <div className="admin-table-scroll">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>用户</th>
                  <th>角色</th>
                  <th>状态</th>
                  <th>会话 / 设备</th>
                  <th>创建时间</th>
                  <th>最近活跃</th>
                  <th className="admin-col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(user => {
                  const self = !!currentUserId && user.id === currentUserId;
                  const busy = busyId === user.id;
                  return (
                    <tr key={user.id} className={user.disabled ? 'is-disabled' : undefined}>
                      <td>
                        <div className="admin-user-cell">
                          <span className={`admin-avatar ${user.isAdmin ? 'is-admin' : ''}`} aria-hidden="true">
                            {user.email.slice(0, 1).toUpperCase()}
                          </span>
                          <div className="admin-user-copy">
                            <div className="admin-user-email">
                              <span>{user.email}</span>
                              {self && <Badge tone="accent">当前账号</Badge>}
                            </div>
                            <div className="admin-user-id">
                              <span className="admin-mono">{user.id}</span>
                              <CopyButton text={user.id} compact label="复制用户 ID" />
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <Badge tone={user.isAdmin ? 'accent' : 'neutral'}>
                          {user.isAdmin ? '管理员' : '普通用户'}
                        </Badge>
                      </td>
                      <td>
                        <Badge tone={user.disabled ? 'danger' : 'success'}>
                          {user.disabled ? '已停用' : '正常'}
                        </Badge>
                      </td>
                      <td>
                        <span className="admin-cell-count">
                          {user.sessionCount} 个会话 · {user.deviceCount} 台设备
                        </span>
                      </td>
                      <td className="admin-cell-time" title={formatDateTime(user.createdAt)}>
                        {formatDateTime(user.createdAt)}
                      </td>
                      <td className="admin-cell-time" title={formatDateTime(user.lastActiveAt)}>
                        {formatRelativeTime(user.lastActiveAt)}
                      </td>
                      <td className="admin-col-actions">
                        <div className="admin-row-actions">
                          <Button
                            size="sm"
                            variant="secondary"
                            busy={busy}
                            disabled={self || !!busyId}
                            title={self ? '不能修改自己的角色' : undefined}
                            onClick={() =>
                              void mutate(user, { role: user.isAdmin ? 'user' : 'admin' })
                            }
                          >
                            {user.isAdmin ? '取消管理员' : '设为管理员'}
                          </Button>
                          <Button
                            size="sm"
                            variant={user.disabled ? 'secondary' : 'ghost'}
                            disabled={self || !!busyId}
                            title={self ? '不能停用自己的账号' : undefined}
                            onClick={() => void mutate(user, { disabled: !user.disabled })}
                          >
                            {user.disabled ? '启用' : '停用'}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon="key"
                            disabled={!!busyId}
                            onClick={() => openReset(user)}
                          >
                            重置密码
                          </Button>
                          <Button
                            size="sm"
                            variant="danger-ghost"
                            icon="trash"
                            disabled={self || !!busyId}
                            title={self ? '不能删除自己的账号' : undefined}
                            onClick={() => setDeleteTarget(user)}
                          >
                            删除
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

      {resetTarget && (
        <Modal
          title={resetResult !== null ? '密码已重置' : '重置密码'}
          subtitle={resetTarget.email}
          onClose={() => {
            if (!resetBusy) setResetTarget(null);
          }}
          footer={
            resetResult !== null ? (
              <Button variant="primary" onClick={() => setResetTarget(null)}>
                完成
              </Button>
            ) : (
              <>
                <Button variant="secondary" disabled={resetBusy} onClick={() => setResetTarget(null)}>
                  取消
                </Button>
                <Button variant="primary" busy={resetBusy} onClick={() => void confirmReset()}>
                  确认重置
                </Button>
              </>
            )
          }
        >
          {resetResult !== null ? (
            <div className="admin-reset-result">
              {resetResult ? (
                <>
                  <p>请保存以下新密码并告知用户，关闭后将不再显示：</p>
                  <div className="admin-secret-box">
                    <code>{resetResult}</code>
                    <CopyButton text={resetResult} label="复制密码" />
                  </div>
                  <p className="admin-muted">用户的现有登录会话将失效，需要使用新密码重新登录。</p>
                </>
              ) : (
                <p>已为该用户重置密码，新密码已生成，请通知用户使用新密码登录。</p>
              )}
            </div>
          ) : (
            <div className="admin-form-stack">
              <p className="admin-modal-text">
                重置后该用户的所有登录会话将失效。已为你生成一个随机密码，可以直接使用或改成其他至少 8 位的密码。
              </p>
              <Field label="新密码" hint="至少 8 位；请保存后告知用户">
                <div className="admin-input-with-action">
                  <TextInput
                    type="text"
                    value={resetPassword}
                    placeholder="至少 8 位"
                    autoComplete="new-password"
                    ariaLabel="新密码"
                    disabled={resetBusy}
                    onChange={value => {
                      setResetPassword(value);
                      if (resetError) setResetError('');
                    }}
                  />
                  <button
                    type="button"
                    className="admin-input-action"
                    disabled={resetBusy}
                    onClick={() => {
                      setResetPassword(generatePassword());
                      if (resetError) setResetError('');
                    }}
                  >
                    随机生成
                  </button>
                </div>
              </Field>
              {resetError && (
                <p className="admin-form-error" role="alert">{resetError}</p>
              )}
            </div>
          )}
        </Modal>
      )}

      {deleteTarget && (
        <ConfirmDialog
          title="删除用户"
          message={
            <>
              确定要永久删除 <strong>{deleteTarget.email}</strong> 吗？该用户的笔记库、设备和登录会话都会被移除，此操作无法撤销。
            </>
          }
          confirmLabel="删除用户"
          danger
          busy={deleteBusy}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => void confirmDelete()}
        />
      )}
    </div>
  );
}
