import { useState } from 'react';
import type { AdminApi, AdminRange } from '../../lib/adminApi';
import { BarChart, LineAreaChart } from '../charts';
import {
  Card,
  ErrorBlock,
  IconButton,
  Segmented,
  StatCard,
} from '../components';
import {
  formatBytes,
  formatCompactNumber,
  formatNumber,
  formatTime,
  percentText,
} from '../format';
import { useResource } from '../useResource';

export default function DashboardSection({ api }: { api: AdminApi }) {
  const [range, setRange] = useState<AdminRange>('24h');
  const [auto, setAuto] = useState(true);
  const overview = useResource(() => api.overview(range), [api, range], 5000, auto);
  const system = useResource(() => api.system(), [api], 5000, auto);
  const data = overview.data;
  const sys = system.data;
  const labels = data?.points.map(point => point.label) ?? [];
  const systemPoints = sys?.points ?? [];
  const systemLabels = systemPoints.map((point, index) => {
    if (systemPoints.length > 8) {
      const step = Math.ceil(systemPoints.length / 6);
      if (index % step !== 0 && index !== systemPoints.length - 1) return '';
    }
    return point.timestamp > 0 ? formatTime(point.timestamp).slice(0, 5) : `${index + 1}`;
  });

  const refreshing = overview.refreshing || system.refreshing;
  const updatedAt = Math.max(overview.updatedAt, system.updatedAt);

  return (
    <div className={`admin-dashboard ${refreshing ? 'is-refreshing' : ''}`}>
      <div className="admin-toolbar">
        <div className="admin-toolbar-left">
          <Segmented
            ariaLabel="统计范围"
            value={range}
            onChange={setRange}
            options={[
              { value: '24h', label: '近 24 小时' },
              { value: '7d', label: '近 7 天' },
            ]}
          />
          <button
            type="button"
            className={`admin-auto-toggle ${auto ? 'is-on' : ''}`}
            aria-pressed={auto}
            onClick={() => setAuto(value => !value)}
          >
            <span className="admin-auto-dot" aria-hidden="true" />
            {auto ? '自动刷新 · 5 秒' : '自动刷新已暂停'}
          </button>
        </div>
        <div className="admin-toolbar-right">
          {updatedAt > 0 && (
            <span className="admin-updated" role="status">
              更新于 {formatTime(updatedAt)}
            </span>
          )}
          <IconButton
            label="刷新数据"
            icon="refresh"
            spinning={refreshing}
            onClick={() => {
              void overview.reload();
              void system.reload();
            }}
          />
        </div>
      </div>

      {overview.error && !data ? (
        <ErrorBlock message={overview.error} onRetry={() => void overview.reload()} />
      ) : (
        <>
          {overview.error && data && (
            <div className="admin-inline-error" role="alert">
              刷新失败：{overview.error}
            </div>
          )}
          <div className="admin-stat-grid">
            <StatCard
              label="今日字数"
              value={data ? formatNumber(data.todayWords) : '—'}
              hint={data ? `累计 ${formatNumber(data.totalWords)} 字` : undefined}
              icon="activity"
              tone="accent"
              loading={overview.loading && !data}
            />
            <StatCard
              label="总笔记数"
              value={data ? formatNumber(data.totalNotes) : '—'}
              hint={data ? `用户 ${formatNumber(data.totalUsers)} 人` : undefined}
              icon="overview"
              loading={overview.loading && !data}
            />
            <StatCard
              label="同步次数"
              value={data ? formatNumber(data.syncCount) : '—'}
              hint={range === '24h' ? '近 24 小时' : '近 7 天'}
              icon="sync"
              tone="info"
              loading={overview.loading && !data}
            />
            <StatCard
              label="在线用户"
              value={data ? formatNumber(data.onlineUsers) : '—'}
              hint={data ? `在线设备 ${formatNumber(data.onlineDevices)} 台` : undefined}
              icon="users"
              tone="success"
              loading={overview.loading && !data}
            />
            <StatCard
              label="上传流量"
              value={data ? formatBytes(data.uploadBytes) : '—'}
              hint={range === '24h' ? '近 24 小时' : '近 7 天'}
              icon="upload"
              loading={overview.loading && !data}
            />
            <StatCard
              label="下载流量"
              value={data ? formatBytes(data.downloadBytes) : '—'}
              hint={range === '24h' ? '近 24 小时' : '近 7 天'}
              icon="download"
              loading={overview.loading && !data}
            />
            <StatCard
              label="附件数量"
              value={data ? formatNumber(data.attachmentCount) : '—'}
              hint={data ? `占用 ${formatBytes(data.attachmentBytes)}` : undefined}
              icon="paperclip"
              loading={overview.loading && !data}
            />
            <StatCard
              label="去重节省"
              value={data ? formatBytes(data.dedupeSavedBytes) : '—'}
              hint="全局附件去重"
              icon="sparkles"
              tone="success"
              loading={overview.loading && !data}
            />
            <StatCard
              label="AI 调用"
              value={data ? formatNumber(data.aiCalls) : '—'}
              hint={
                data
                  ? `用量 ${formatCompactNumber(data.aiTokens)} tokens`
                  : undefined
              }
              icon="sparkles"
              tone="accent"
              loading={overview.loading && !data}
            />
            <StatCard
              label="系统 CPU"
              value={sys ? percentText(sys.cpuPercent) : data ? percentText(data.cpuPercent) : '—'}
              hint={sys ? `进程内存 ${formatBytes(sys.processMemoryBytes)}` : '实时系统负载'}
              icon="cpu"
              tone="warning"
              loading={system.loading && !sys}
            />
          </div>

          <div className="admin-chart-grid">
            <Card
              className="admin-chart-card"
              title="流量趋势"
              subtitle="上传与下载流量"
            >
              <BarChart
                labels={labels}
                stacked
                formatValue={formatBytes}
                series={[
                  {
                    name: '上传',
                    color: 'var(--admin-chart-1)',
                    values: data?.points.map(point => point.uploadBytes) ?? [],
                  },
                  {
                    name: '下载',
                    color: 'var(--admin-chart-2)',
                    values: data?.points.map(point => point.downloadBytes) ?? [],
                  },
                ]}
              />
            </Card>

            <Card className="admin-chart-card" title="同步次数" subtitle="每次同步操作计数">
              <LineAreaChart
                labels={labels}
                formatValue={value => `${formatNumber(value)} 次`}
                series={[
                  {
                    name: '同步次数',
                    color: 'var(--admin-chart-3)',
                    values: data?.points.map(point => point.syncCount) ?? [],
                  },
                ]}
              />
            </Card>

            <Card className="admin-chart-card" title="字数增长" subtitle="每个时段新增字数">
              {(data?.points.some(point => point.words > 0) ?? false) ? (
                <BarChart
                  labels={labels}
                  formatValue={value => `${formatNumber(value)} 字`}
                  series={[
                    {
                      name: '新增字数',
                      color: 'var(--admin-chart-1)',
                      values: data?.points.map(point => point.words) ?? [],
                    },
                  ]}
                />
              ) : (
                <div className="admin-chart-fallback" style={{ height: 200 }}>
                  <div className="admin-mini-stat">
                    <span>今日新增字数</span>
                    <strong>{data ? formatNumber(data.todayWords) : '—'}</strong>
                  </div>
                  <div className="admin-mini-stat">
                    <span>今日更新笔记</span>
                    <strong>{data ? formatNumber(data.todayNotesUpdated) : '—'}</strong>
                  </div>
                </div>
              )}
            </Card>

            <Card className="admin-chart-card" title="笔记增长" subtitle="每个时段新增笔记">
              {(data?.points.some(point => point.notes > 0) ?? false) ? (
                <BarChart
                  labels={labels}
                  formatValue={value => `${formatNumber(value)} 篇`}
                  series={[
                    {
                      name: '新增笔记',
                      color: 'var(--admin-chart-4)',
                      values: data?.points.map(point => point.notes) ?? [],
                    },
                  ]}
                />
              ) : (
                <div className="admin-chart-fallback" style={{ height: 200 }}>
                  <div className="admin-mini-stat">
                    <span>累计笔记</span>
                    <strong>{data ? formatNumber(data.totalNotes) : '—'}</strong>
                  </div>
                  <div className="admin-mini-stat">
                    <span>累计字数</span>
                    <strong>{data ? formatNumber(data.totalWords) : '—'}</strong>
                  </div>
                </div>
              )}
            </Card>

            <Card className="admin-chart-card" title="CPU 使用率" subtitle="服务器实时 CPU 负载">
              <LineAreaChart
                labels={systemLabels}
                formatValue={value => percentText(value)}
                series={[
                  {
                    name: 'CPU',
                    color: 'var(--admin-chart-5)',
                    values: systemPoints.map(point => point.cpuPercent),
                  },
                ]}
              />
            </Card>

            <Card className="admin-chart-card" title="进程内存" subtitle="Z-Notes 服务进程内存占用">
              <LineAreaChart
                labels={systemLabels}
                formatValue={formatBytes}
                series={[
                  {
                    name: '进程内存',
                    color: 'var(--admin-chart-3)',
                    values: systemPoints.map(point => point.processMemoryBytes || point.memoryBytes),
                  },
                ]}
              />
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
