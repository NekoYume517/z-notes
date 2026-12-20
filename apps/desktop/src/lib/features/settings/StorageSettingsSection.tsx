import { useEffect, useRef, useState } from 'react';
import Glyph from '../../design/Glyph';
import { showToast } from '../../components/toast';
import type { StorageUsageDto } from '../../ipc/bindings';
import { formatSize } from '../attachments/manager';
import { describeSettingsError, type SettingsApi } from './devicesApi';
import {
  buildStorageModel,
  donutSegments,
  formatPercent,
  normalizeVaultPath,
  percentValue,
  usageFromAttachmentUsage,
  type StorageFolderRow,
  type StorageModel,
} from './storageModel';
import './StorageSettingsSection.css';

export interface StorageSettingsSectionProps {
  api: SettingsApi;
  vaultPath?: string;
  dbPath?: string | null;
  /** True while the settings tab is visible; becoming active refetches so
   *  attachments or notes added in another tab are reflected immediately. */
  active?: boolean;
}

const DONUT_RADIUS = 44;
const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS;

function typeUnit(kind: string, count: number): string {
  return kind === 'text' ? `${count} 篇笔记` : `${count} 个附件`;
}

function folderTooltip(folder: StorageFolderRow, total: number): string {
  const parts = folder.byType
    .filter((slice) => slice.bytes > 0)
    .map((slice) => {
      const label = slice.kind === 'text' ? '文本' : slice.kind === 'image' ? '图片' : slice.kind === 'video' ? '视频' : '文件';
      return `${label} ${formatSize(slice.bytes)}`;
    });
  const breakdown = parts.length > 0 ? `（${parts.join(' · ')}）` : '';
  return `${folder.title}：${formatSize(folder.bytes)}，${formatPercent(folder.bytes, total)}${breakdown}；${folder.noteCount} 篇笔记、${folder.attachmentCount} 个附件`;
}

function donutLabel(model: StorageModel): string {
  const parts = model.types.map((row) => `${row.label} ${formatSize(row.bytes)}（${formatPercent(row.bytes, model.totalBytes)}）`);
  return `按类型占用：${parts.join('，')}`;
}

/** Settings "存储" page: path card, summary tiles, type donut and folder bars. */
export default function StorageSettingsSection({ api, vaultPath, dbPath, active = true }: StorageSettingsSectionProps) {
  const [usage, setUsage] = useState<StorageUsageDto | null>(null);
  const [loading, setLoading] = useState(Boolean(dbPath));
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    setError('');
    if (!dbPath) {
      setUsage(null);
      setLoading(false);
      return () => { alive = false; };
    }
    // The settings tab stays mounted (hidden) while the user edits notes in
    // another tab; skip fetching until it is visible again, then refetch so
    // newly imported attachments show up without pressing 刷新.
    if (!active) {
      setLoading(false);
      return () => { alive = false; };
    }
    setLoading(true);
    const request = api.storageUsage
      ? api.storageUsage(dbPath)
      : api.attachmentUsage(dbPath).then((legacy) => usageFromAttachmentUsage(legacy, vaultPath));
    void request
      .then((value) => {
        if (!alive) return;
        setUsage(value);
        setLoading(false);
      })
      .catch((reason) => {
        if (!alive) return;
        setError(describeSettingsError(reason));
        setLoading(false);
      });
    return () => { alive = false; };
  }, [api, dbPath, vaultPath, reloadKey, active]);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  const model = buildStorageModel(usage, vaultPath);
  const displayPath = model.vaultPath || normalizeVaultPath(vaultPath);
  const rawOpenPath = vaultPath || usage?.vault_path || '';
  const canOpen = Boolean(rawOpenPath) && vaultPath !== 'z-notes-web';
  const segments = donutSegments(model);
  const hasUsage = usage !== null && !error;
  const showEmpty = model.isEmpty;

  async function copyPath() {
    if (!displayPath) return;
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(displayPath);
      setCopied(true);
      showToast('已复制存储路径', 'success');
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      showToast('复制失败，请手动选择路径复制', 'error');
    }
  }

  async function openFolder() {
    if (!canOpen) return;
    try {
      await api.openVaultFolder(rawOpenPath);
      showToast('已在文件管理器中打开。', 'success');
    } catch (reason) {
      showToast(describeSettingsError(reason), 'error');
    }
  }

  const detailRows = model.isEmpty
    ? []
    : [
        {
          key: 'note-text',
          label: '笔记正文',
          tone: 'text',
          bytes: model.noteBytes,
          meta: `${model.noteCount} 篇笔记`,
          percent: percentValue(model.noteBytes, model.totalBytes),
        },
        ...model.kinds.map((row) => ({
          key: `kind-${row.kind}`,
          label: row.label,
          tone: row.kind === 'image' ? 'image' : row.kind === 'video' ? 'video' : 'file',
          bytes: row.bytes,
          meta: `${row.count} 个附件`,
          percent: row.percent,
        })),
      ];

  return (
    <div className="storage-settings-section" data-testid="storage-settings">
      <div className="storage-heading">
        <div>
          <h2>存储</h2>
          <p className="storage-subtitle">查看笔记库的存储位置与占用空间分布。</p>
        </div>
        <button
          type="button"
          className="storage-refresh-button"
          data-testid="storage-refresh"
          disabled={!dbPath || loading}
          onClick={() => setReloadKey((value) => value + 1)}
        >
          <Glyph name="replace" size={14} />
          {loading ? '统计中…' : '刷新'}
        </button>
      </div>

      <div className="storage-location-card" data-testid="storage-location-card">
        <div className="storage-location-main">
          <span className="storage-location-label">存储目录</span>
          <div className="storage-path-row">
            <code className="storage-path" data-testid="storage-path" title={displayPath || undefined}>
              {displayPath || '尚未打开笔记库'}
            </code>
            <button
              type="button"
              className="storage-copy-button"
              data-testid="storage-copy-path"
              disabled={!displayPath}
              aria-label="复制存储路径"
              onClick={() => void copyPath()}
            >
              <Glyph name={copied ? 'check' : 'copy'} size={14} />
              {copied ? '已复制' : '复制'}
            </button>
          </div>
        </div>
        <button
          type="button"
          className="storage-open-button"
          data-testid="storage-open-folder"
          disabled={!canOpen}
          title={canOpen ? '在系统文件管理器中打开笔记库目录' : '当前环境无法打开本地文件夹'}
          onClick={() => void openFolder()}
        >
          <Glyph name="folder" size={15} />
          在文件夹中打开
        </button>
      </div>

      {!dbPath && !error && (
        <div className="storage-state-card" data-testid="storage-no-vault">
          <strong>尚未打开笔记库</strong>
          <span>打开笔记库后，这里会显示存储占用和分布图表。</span>
        </div>
      )}

      {loading && !usage && !error && (
        <div className="storage-state-card" role="status" data-testid="storage-loading">
          <strong>正在统计存储占用…</strong>
          <span>正在读取笔记与附件的体积分布。</span>
        </div>
      )}

      {error && (
        <div className="storage-state-card storage-state-error" role="alert" data-testid="storage-error">
          <div className="storage-state-main">
            <strong>无法读取存储占用</strong>
            <span>{error}</span>
          </div>
          <button
            type="button"
            className="storage-retry-button"
            onClick={() => setReloadKey((value) => value + 1)}
          >
            重试
          </button>
        </div>
      )}

      {hasUsage && (
        <>
          <div className="storage-summary-grid" data-testid="storage-summary">
            <div className="storage-summary-card" data-testid="storage-summary-total">
              <span>总占用</span>
              <strong>{formatSize(model.totalBytes)}</strong>
              <small>笔记正文 + 附件</small>
            </div>
            <div className="storage-summary-card" data-testid="storage-summary-notes">
              <span>笔记数</span>
              <strong>{model.noteCount}</strong>
              <small>篇笔记</small>
            </div>
            <div className="storage-summary-card" data-testid="storage-summary-attachments">
              <span>附件数</span>
              <strong>{model.attachmentCount}</strong>
              <small>{model.attachmentFileCount} 个文件</small>
            </div>
            <div className="storage-summary-card" data-testid="storage-summary-db">
              <span>数据库文件</span>
              <strong>{formatSize(model.dbBytes)}</strong>
              <small>索引与全文检索</small>
            </div>
          </div>

          <div className="storage-charts">
            <article className="storage-card storage-type-card" data-testid="storage-type-card">
              <header className="storage-card-head">
                <h3>按类型占用</h3>
                <span>文本 · 图片 · 视频 · 文件</span>
              </header>
              {showEmpty ? (
                <p className="storage-empty" data-testid="storage-type-empty">暂无占用数据</p>
              ) : (
                <div className="storage-donut-layout">
                  <div className="storage-donut" role="img" aria-label={donutLabel(model)} data-testid="storage-donut">
                    <svg viewBox="0 0 120 120" aria-hidden="true">
                      <circle className="storage-donut-track" cx="60" cy="60" r={DONUT_RADIUS} />
                      {segments.map((segment) => (
                        <circle
                          key={segment.kind}
                          className={`storage-donut-segment storage-tone-${segment.kind}`}
                          data-testid={`storage-donut-segment-${segment.kind}`}
                          cx="60"
                          cy="60"
                          r={DONUT_RADIUS}
                          strokeDasharray={`${segment.fraction * DONUT_CIRCUMFERENCE} ${DONUT_CIRCUMFERENCE}`}
                          strokeDashoffset={-segment.offset * DONUT_CIRCUMFERENCE}
                          transform="rotate(-90 60 60)"
                        />
                      ))}
                    </svg>
                    <div className="storage-donut-center">
                      <strong>{formatSize(model.totalBytes)}</strong>
                      <span>总占用</span>
                    </div>
                  </div>
                  <ul className="storage-legend" aria-label="按类型占用图例">
                    {model.types.map((row) => (
                      <li key={row.kind} data-testid={`storage-type-${row.kind}`}>
                        <span className={`storage-dot storage-tone-${row.kind}`} aria-hidden="true" />
                        <span className="storage-legend-label">{row.label}</span>
                        <span className="storage-legend-value">{formatSize(row.bytes)}</span>
                        <span className="storage-legend-percent">{formatPercent(row.bytes, model.totalBytes)}</span>
                        <small>{typeUnit(row.kind, row.count)}</small>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </article>

            <article className="storage-card storage-detail-card" data-testid="storage-detail-card">
              <header className="storage-card-head">
                <h3>占用明细</h3>
                <span>正文与附件类型</span>
              </header>
              {showEmpty ? (
                <p className="storage-empty" data-testid="storage-detail-empty">暂无内容</p>
              ) : (
                <>
                  <ul className="storage-detail-list">
                    {detailRows.map((row) => (
                      <li key={row.key} data-testid={`storage-detail-${row.key}`}>
                        <div className="storage-detail-row">
                          <span className="storage-detail-name">
                            <span className={`storage-dot storage-tone-${row.tone}`} aria-hidden="true" />
                            {row.label}
                          </span>
                          <span className="storage-detail-value">{formatSize(row.bytes)}</span>
                        </div>
                        <div className="storage-meter" aria-hidden="true">
                          <span
                            className={`storage-meter-fill storage-tone-${row.tone}`}
                            style={{ width: `${Math.max(0, Math.min(100, row.percent))}%` }}
                          />
                        </div>
                        <div className="storage-detail-meta">
                          <span>{row.meta}</span>
                          <span>{formatPercent(row.bytes, model.totalBytes)}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                  <p className="storage-detail-note">
                    数据库文件（索引与全文检索）：{formatSize(model.dbBytes)}
                  </p>
                </>
              )}
            </article>

            <article className="storage-card storage-folder-card" data-testid="storage-folder-card">
              <header className="storage-card-head">
                <h3>按文件夹占用</h3>
                <span>根目录文件夹（含子文件夹）</span>
              </header>
              {model.folders.length === 0 ? (
                <p className="storage-empty" data-testid="storage-folder-empty">还没有根目录文件夹的占用数据</p>
              ) : (
                <ul className="storage-folder-list">
                  {model.folders.map((folder, index) => (
                    <li key={`${folder.title}-${index}`} data-testid="storage-folder-row" data-folder={folder.title}>
                      <div className="storage-folder-head">
                        <span className="storage-folder-name" title={folder.title}>{folder.title}</span>
                        <span className="storage-folder-bytes">{formatSize(folder.bytes)}</span>
                        <span className="storage-folder-percent">{formatPercent(folder.bytes, model.totalBytes)}</span>
                      </div>
                      <div
                        className="storage-folder-track"
                        role="img"
                        aria-label={folderTooltip(folder, model.totalBytes)}
                        title={folderTooltip(folder, model.totalBytes)}
                      >
                        <div className="storage-folder-bar" style={{ width: `${folder.barWidth}%` }}>
                          {folder.byType
                            .filter((slice) => slice.bytes > 0)
                            .map((slice) => (
                              <span
                                key={slice.kind}
                                className={`storage-folder-seg storage-tone-${slice.kind}`}
                                style={{ width: `${slice.fraction * 100}%` }}
                              />
                            ))}
                        </div>
                      </div>
                      <div className="storage-folder-meta">
                        <span>{folder.noteCount} 篇笔记</span>
                        <span>{folder.attachmentCount} 个附件</span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </article>
          </div>
        </>
      )}
    </div>
  );
}
