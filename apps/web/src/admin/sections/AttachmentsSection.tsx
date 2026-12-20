import { useEffect, useState } from 'react';
import {
  adminErrorMessage,
  type AdminApi,
  type CleanupResult,
} from '../../lib/adminApi';
import {
  Button,
  Card,
  ConfirmDialog,
  CopyButton,
  EmptyBlock,
  ErrorBlock,
  IconButton,
  LoadingBlock,
  StatCard,
} from '../components';
import { Icon } from '../icons';
import {
  formatBytes,
  formatCountdown,
  formatDateTime,
  formatNumber,
  formatRelativeTime,
} from '../format';
import { useResource } from '../useResource';

const REFRESH_INTERVAL_MS = 30_000;

export default function AttachmentsSection({ api }: { api: AdminApi }) {
  const report = useResource(() => api.attachments(), [api], REFRESH_INTERVAL_MS, true);
  const [now, setNow] = useState(() => Date.now());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<CleanupResult | null>(null);
  const [cleanupNotice, setCleanupNotice] = useState('');
  const [cleanupError, setCleanupError] = useState('');

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const data = report.data;
  const elapsedSeconds = data ? Math.max(0, Math.floor((now - data.fetchedAt) / 1000)) : 0;
  const nextRefreshIn = Math.max(0, Math.ceil(REFRESH_INTERVAL_MS / 1000) - elapsedSeconds);

  async function runCleanup(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setCleanupError('');
    setCleanupNotice('');
    setCleanupResult(null);
    try {
      const result = await api.cleanupAttachments(true);
      setCleanupResult(result);
      setCleanupNotice(
        `已清理 ${formatNumber(result.removedAttachments)} 个未引用附件、${formatNumber(result.removedBlobs)} 个冗余存储` +
          (result.freedBytes > 0 ? `，释放 ${formatBytes(result.freedBytes)}` : ''),
      );
      setConfirming(false);
      await report.reload();
    } catch (cause) {
      setCleanupError(adminErrorMessage(cause, '清理失败，请稍后重试'));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  const items = data?.items ?? [];

  return (
    <div className="admin-section-stack">
      <div className="admin-toolbar">
        <div className="admin-toolbar-left">
          <button type="button" className="admin-auto-toggle is-on" aria-pressed="true" disabled>
            <span className="admin-auto-dot" aria-hidden="true" />
            自动刷新 · {nextRefreshIn} 秒后刷新
          </button>
          {data && (
            <span className="admin-updated">更新于 {formatDateTime(data.fetchedAt)}</span>
          )}
        </div>
        <div className="admin-toolbar-right">
          <IconButton
            label="刷新附件列表"
            icon="refresh"
            spinning={report.refreshing}
            onClick={() => void report.reload()}
          />
        </div>
      </div>

      {cleanupNotice && (
        <div className="admin-inline-success" role="status">
          <Icon name="check" size={15} />
          <span>{cleanupNotice}</span>
        </div>
      )}
      {cleanupError && (
        <div className="admin-inline-error" role="alert">{cleanupError}</div>
      )}

      {report.error && !data ? (
        <ErrorBlock message={report.error} onRetry={() => void report.reload()} />
      ) : (
        <>
          {report.error && data && (
            <div className="admin-inline-error" role="alert">刷新失败：{report.error}</div>
          )}
          <div className="admin-stat-grid admin-stat-grid-compact">
            <StatCard
              label="附件总数"
              value={data ? formatNumber(data.totalCount) : '—'}
              hint={data ? `唯一内容 ${formatNumber(data.blobCount)} 个` : undefined}
              icon="paperclip"
              loading={report.loading && !data}
            />
            <StatCard
              label="占用空间"
              value={data ? formatBytes(data.totalBytes) : '—'}
              hint={data ? `去重后存储 ${formatBytes(data.blobBytes)}` : undefined}
              icon="folder"
              tone="info"
              loading={report.loading && !data}
            />
            <StatCard
              label="去重节省"
              value={data ? formatBytes(data.dedupeSavedBytes) : '—'}
              hint="相同内容全局只存一份"
              icon="sparkles"
              tone="success"
              loading={report.loading && !data}
            />
            <StatCard
              label="未引用附件"
              value={data ? formatNumber(data.unreferencedCount) : '—'}
              hint={data ? `共 ${formatBytes(data.unreferencedBytes)}` : undefined}
              icon="trash"
              tone={data && data.unreferencedCount > 0 ? 'warning' : 'default'}
              loading={report.loading && !data}
            />
            <StatCard
              label="保留期"
              value={data ? `${data.retentionDays} 天` : '—'}
              hint="未引用满保留期后自动清理"
              icon="clock"
              loading={report.loading && !data}
            />
          </div>

          <Card
            title="未引用的附件"
            subtitle={
              data
                ? `笔记或分享中不再引用的附件会在 ${data.retentionDays} 天后自动删除，期间重新引用可恢复。`
                : '等待清理的附件列表'
            }
            actions={
              <Button
                variant="danger"
                icon="trash"
                disabled={!data || items.length === 0 || busy}
                onClick={() => setConfirming(true)}
              >
                立即清理
              </Button>
            }
          >
            {report.loading && !data ? (
              <LoadingBlock text="正在加载附件…" />
            ) : items.length === 0 ? (
              <EmptyBlock
                icon="paperclip"
                title="没有等待清理的未引用附件"
                hint="所有附件都正在被笔记或分享引用"
              />
            ) : (
              <div className="admin-table-scroll">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>文件名</th>
                      <th>所属用户 / 笔记</th>
                      <th>大小</th>
                      <th>未引用时间</th>
                      <th>剩余保留时间</th>
                      <th className="admin-col-actions">附件 ID</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item, index) => {
                      const remaining = item.expiresAt
                        ? (item.expiresAt - now) / 1000
                        : Math.max(0, item.remainingSeconds - elapsedSeconds);
                      const urgent = remaining <= 86400;
                      return (
                        <tr key={`${item.id}-${index}`}>
                          <td>
                            <div className="admin-file-cell">
                              <span className="admin-file-icon" aria-hidden="true">
                                <Icon name="paperclip" size={15} />
                              </span>
                              <span className="admin-file-name" title={item.filename}>
                                {item.filename}
                              </span>
                            </div>
                          </td>
                          <td>
                            <div className="admin-stacked-cell">
                              <span>{item.userId || '—'}</span>
                              {item.noteUid && (
                                <span className="admin-muted admin-mono admin-small">{item.noteUid}</span>
                              )}
                            </div>
                          </td>
                          <td>{formatBytes(item.size)}</td>
                          <td
                            className="admin-cell-time"
                            title={formatDateTime(item.unreferencedSince)}
                          >
                            {item.unreferencedSince ? formatRelativeTime(item.unreferencedSince, now) : '—'}
                          </td>
                          <td>
                            <span className={`admin-countdown ${urgent ? 'is-urgent' : ''}`}>
                              <Icon name="clock" size={14} />
                              {formatCountdown(remaining)}
                            </span>
                            {item.expiresAt > 0 && (
                              <div className="admin-countdown-hint">
                                {formatDateTime(item.expiresAt)} 清理
                              </div>
                            )}
                          </td>
                          <td className="admin-col-actions">
                            <div className="admin-code-cell">
                              <code className="admin-mono admin-small admin-id-ellipsis" title={item.id}>
                                {item.id}
                              </code>
                              <CopyButton text={item.id} compact label="复制附件 ID" />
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

          {cleanupResult && (
            <div className="admin-inline-note">
              上次清理：删除 {cleanupResult.removedAttachments} 个附件引用、{cleanupResult.removedBlobs} 个冗余存储。
            </div>
          )}
        </>
      )}

      {confirming && (
        <ConfirmDialog
          title="立即清理未引用附件"
          message={
            <>
              将永久删除 <strong>{items.length}</strong> 个未被引用的附件（共{' '}
              {formatBytes(data?.unreferencedBytes ?? 0)}），此操作无法撤销，且不需要等到保留期结束。
            </>
          }
          confirmLabel="立即清理"
          danger
          busy={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void runCleanup()}
        />
      )}
    </div>
  );
}
