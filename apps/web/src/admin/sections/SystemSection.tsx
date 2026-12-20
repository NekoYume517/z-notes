import { useState } from 'react';
import type { AdminApi } from '../../lib/adminApi';
import { LineAreaChart, Meter } from '../charts';
import {
  Card,
  ErrorBlock,
  IconButton,
  LoadingBlock,
  StatCard,
} from '../components';
import {
  clampPercent,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatNumber,
  formatTime,
  percentText,
} from '../format';
import { useResource } from '../useResource';

function memoryPercent(used: number, total: number): number {
  if (!total || total <= 0) return 0;
  return clampPercent((used / total) * 100);
}

function pointLabels(points: Array<{ timestamp: number }>): string[] {
  return points.map((point, index) => {
    if (points.length > 12 && index % Math.ceil(points.length / 8) !== 0) return '';
    if (point.timestamp > 0) {
      const date = new Date(point.timestamp);
      if (!Number.isNaN(date.getTime())) return formatTime(point.timestamp).slice(0, 5);
    }
    return `${index + 1}`;
  });
}

export default function SystemSection({ api }: { api: AdminApi }) {
  const [auto, setAuto] = useState(true);
  const system = useResource(() => api.system(), [api], 5000, auto);
  const data = system.data;
  const points = data?.points ?? [];
  const labels = pointLabels(points);
  const memPct = data ? memoryPercent(data.memoryUsedBytes, data.memoryTotalBytes) : 0;
  const diskPct =
    data && data.diskTotalBytes > 0
      ? clampPercent((1 - data.diskFreeBytes / data.diskTotalBytes) * 100)
      : 0;

  return (
    <div className="admin-section-stack">
      <div className="admin-toolbar">
        <div className="admin-toolbar-left">
          <button
            type="button"
            className={`admin-auto-toggle ${auto ? 'is-on' : ''}`}
            aria-pressed={auto}
            onClick={() => setAuto(value => !value)}
          >
            <span className="admin-auto-dot" aria-hidden="true" />
            {auto ? '自动刷新 · 5 秒' : '自动刷新已暂停'}
          </button>
          {system.updatedAt > 0 && (
            <span className="admin-updated">更新于 {formatTime(system.updatedAt)}</span>
          )}
        </div>
        <div className="admin-toolbar-right">
          <IconButton
            label="刷新系统信息"
            icon="refresh"
            spinning={system.refreshing}
            onClick={() => void system.reload()}
          />
        </div>
      </div>

      {system.error && !data ? (
        <ErrorBlock message={system.error} onRetry={() => void system.reload()} />
      ) : system.loading && !data ? (
        <LoadingBlock text="正在读取系统监控…" />
      ) : data ? (
        <>
          {system.error && (
            <div className="admin-inline-error" role="alert">刷新失败：{system.error}</div>
          )}
          <div className="admin-stat-grid admin-stat-grid-compact">
            <StatCard
              label="CPU 使用率"
              value={percentText(data.cpuPercent)}
              hint={
                <span className="admin-meter-inline">
                  <Meter
                    percent={data.cpuPercent}
                    tone={data.cpuPercent >= 85 ? 'danger' : data.cpuPercent >= 60 ? 'warning' : 'accent'}
                    label="CPU 使用率"
                  />
                </span>
              }
              icon="cpu"
              tone={data.cpuPercent >= 85 ? 'danger' : 'default'}
            />
            <StatCard
              label="进程内存"
              value={formatBytes(data.processMemoryBytes)}
              hint="Z-Notes 服务进程占用"
              icon="memory"
              tone="info"
            />
            <StatCard
              label="系统内存"
              value={
                data.memoryTotalBytes > 0
                  ? `${formatBytes(data.memoryUsedBytes)} / ${formatBytes(data.memoryTotalBytes)}`
                  : formatBytes(data.memoryUsedBytes)
              }
              hint={
                data.memoryTotalBytes > 0 ? (
                  <span className="admin-meter-inline">
                    <Meter
                      percent={memPct}
                      tone={memPct >= 85 ? 'danger' : memPct >= 60 ? 'warning' : 'accent'}
                      label="系统内存使用率"
                    />
                  </span>
                ) : (
                  '服务器内存使用'
                )
              }
              icon="memory"
            />
            <StatCard
              label="运行时长"
              value={formatDuration(data.uptimeSeconds)}
              hint="服务已连续运行"
              icon="clock"
            />
            <StatCard
              label="数据库大小"
              value={formatBytes(data.dbSizeBytes)}
              hint="SQLite 数据库文件"
              icon="folder"
            />
            {data.diskTotalBytes > 0 ? (
              <StatCard
                label="磁盘空间"
                value={formatBytes(data.diskFreeBytes)}
                hint={
                  <span className="admin-meter-inline">
                    <Meter
                      percent={diskPct}
                      tone={diskPct >= 90 ? 'danger' : diskPct >= 75 ? 'warning' : 'accent'}
                      label="磁盘使用率"
                    />
                    <span>共 {formatBytes(data.diskTotalBytes)} · 已用 {percentText(diskPct)}</span>
                  </span>
                }
                icon="folder"
              />
            ) : (
              <StatCard
                label="CPU 核心"
                value={data.cpuCores > 0 ? `${formatNumber(data.cpuCores)} 核` : '—'}
                hint={data.os || '服务器运行平台'}
                icon="cpu"
              />
            )}
            <StatCard
              label="主机名"
              value={data.hostname || data.os || '—'}
              hint={[data.os, data.version].filter(Boolean).join(' · ') || '自托管同步服务器'}
              icon="shield"
              tone="success"
            />
          </div>

          <div className="admin-chart-grid">
            <Card className="admin-chart-card" title="CPU 使用率" subtitle="服务器 CPU 负载趋势（%）">
              <LineAreaChart
                labels={labels}
                formatValue={value => percentText(value)}
                series={[
                  {
                    name: 'CPU 使用率',
                    color: 'var(--admin-chart-5)',
                    values: points.map(point => point.cpuPercent),
                  },
                ]}
              />
            </Card>
            <Card className="admin-chart-card" title="内存占用" subtitle="系统内存与进程内存">
              <LineAreaChart
                labels={labels}
                formatValue={formatBytes}
                series={[
                  {
                    name: '进程内存',
                    color: 'var(--admin-chart-3)',
                    values: points.map(point => point.processMemoryBytes),
                  },
                  {
                    name: '系统已用内存',
                    color: 'var(--admin-chart-2)',
                    values: points.map(point => point.memoryBytes),
                  },
                ]}
              />
            </Card>
          </div>

          <Card title="系统详情" subtitle="服务器运行信息">
            <dl className="admin-detail-grid">
              <div>
                <dt>版本</dt>
                <dd>{data.version || '—'}</dd>
              </div>
              <div>
                <dt>主机名</dt>
                <dd>{data.hostname || '—'}</dd>
              </div>
              <div>
                <dt>操作系统</dt>
                <dd>{data.os || '—'}</dd>
              </div>
              <div>
                <dt>CPU 核心</dt>
                <dd>{data.cpuCores > 0 ? `${data.cpuCores} 核` : '—'}</dd>
              </div>
              <div>
                <dt>活动连接</dt>
                <dd>{data.activeConnections > 0 ? formatNumber(data.activeConnections) : '—'}</dd>
              </div>
              <div>
                <dt>数据库大小</dt>
                <dd>{formatBytes(data.dbSizeBytes)}</dd>
              </div>
              <div>
                <dt>采样时间</dt>
                <dd>{formatDateTime(data.fetchedAt)}</dd>
              </div>
            </dl>
          </Card>
        </>
      ) : null}
    </div>
  );
}
