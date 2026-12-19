import { showToast } from '../../components/toast';
import { useEffect, useState } from 'react';
import type { NodeDto } from '../../ipc/bindings';
import Glyph from '../../design/Glyph';
import { usePrompt } from '../../components/usePrompt';
import {
  daysLeft,
  describeAge,
  filterEntries,
  parentPath,
  RETENTION_DAYS,
  trashSummary,
} from './trashLogic';
import type { TrashApi, TrashEntryDto } from './trashApi';
import './TrashPanel.css';

interface Props {
  dbPath: string;
  api: TrashApi;
  retentionDays?: number;
  onrestore?: (node: NodeDto) => void;
  /** True while the Trash tab is active; changing it refreshes entries without
      resetting the local filter query. */
  active?: boolean;
}

export default function TrashPanel({ dbPath, api, retentionDays = RETENTION_DAYS, onrestore, active = true }: Props) {
  const [entries, setEntries] = useState<TrashEntryDto[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('loading');
  const [revision, reload] = useState(0);
  const { askConfirmAt, dialog } = usePrompt();
  const summary = trashSummary(entries);
  const visible = filterEntries(entries, query);
  useEffect(() => {
    let mounted = true;
    setBusy('loading');
    setError('');
    // The 30-day retention sweep also runs at startup; sweeping again when the
    // trash tab is opened keeps the list current for long-running sessions.
    // Failures here are silent: the explicit list call below reports errors.
    void (async () => {
      if (active) {
        try { await api.purge(dbPath, retentionDays); } catch { /* keep listing */ }
      }
      if (!mounted) return;
      try {
        const rows = await api.list(dbPath);
        if (mounted) setEntries(rows);
      } catch (reason) {
        if (mounted) setError(String(reason));
      } finally {
        if (mounted) setBusy('');
      }
    })();
    return () => { mounted = false; };
  }, [dbPath, api, revision, active, retentionDays]);

  /**
   * Restore every entry in the trash (not just the rows matching the local
   * filter). Confirms first through the cursor-anchored popover, then works
   * through the snapshot one entry at a time so one failure does not stop the
   * rest; each restored row disappears as soon as its call succeeds.
   */
  async function restoreAll(point: { x: number; y: number }) {
    const targets = entries;
    if (!targets.length) return;
    const confirmed = await askConfirmAt('恢复回收站中的全部 ' + targets.length + ' 项？', {
      x: point.x,
      y: point.y,
      detail: '恢复后条目会回到原来的位置。',
      confirmLabel: '全部恢复',
      danger: false,
    });
    if (!confirmed) return;
    setBusy('restoring-all');
    const failed: string[] = [];
    let lastReason = '';
    for (const entry of targets) {
      try {
        const node = await api.restore(dbPath, entry.uid);
        setEntries(rows => rows.filter(row => row.uid !== entry.uid));
        onrestore?.(node);
      } catch (reason) {
        failed.push(entry.title || '未命名');
        lastReason = String(reason);
      }
    }
    if (failed.length) {
      showToast('有 ' + failed.length + ' 项未能恢复：' + failed.join('、') + (lastReason ? '（' + lastReason + '）' : ''), 'error');
    }
    setBusy('');
  }

  /**
   * Permanently delete every entry in the trash (not just the filtered rows).
   * Always asks first with a danger confirm; works through the snapshot entry
   * by entry and reports any partial failure while still removing the rows
   * that were deleted.
   */
  async function purgeAll(point: { x: number; y: number }) {
    const targets = entries;
    if (!targets.length) return;
    const confirmed = await askConfirmAt('永久删除回收站中的全部 ' + targets.length + ' 项？', {
      x: point.x,
      y: point.y,
      detail: '此操作不可撤销，将被永久删除。',
      confirmLabel: '全部永久删除',
    });
    if (!confirmed) return;
    setBusy('purging-all');
    const failed: string[] = [];
    let lastReason = '';
    for (const entry of targets) {
      try {
        await api.purgeEntry(dbPath, entry.uid);
        setEntries(rows => rows.filter(row => row.uid !== entry.uid));
      } catch (reason) {
        failed.push(entry.title || '未命名');
        lastReason = String(reason);
      }
    }
    if (failed.length) {
      showToast('有 ' + failed.length + ' 项未能永久删除：' + failed.join('、') + (lastReason ? '（' + lastReason + '）' : ''), 'error');
    }
    setBusy('');
  }

  /**
   * Permanently delete one entry (inside the retention window too). Opens the
   * same cursor-anchored confirm popover as explorer deletes; cancel keeps
   * the entry, confirm removes it and updates the summary.
   */
  async function purgeEntry(entry: TrashEntryDto, point: { x: number; y: number }) {
    const title = entry.title || '未命名';
    const label = entry.node_type === 'folder' ? '文件夹' : '笔记';
    const confirmed = await askConfirmAt(`永久删除${label}“${title}”？`, {
      x: point.x,
      y: point.y,
      detail: '此操作不可撤销，将被永久删除。',
      confirmLabel: '永久删除',
    });
    if (!confirmed) return;
    setBusy(entry.uid);
    try {
      await api.purgeEntry(dbPath, entry.uid);
      setEntries(rows => rows.filter(row => row.uid !== entry.uid));
    } catch (reason) {
      showToast(String(reason), 'error');
    } finally {
      setBusy('');
    }
  }

  async function restore(uid: string) {
    setBusy(uid);
    try {
      const node = await api.restore(dbPath, uid);
      setEntries(rows => rows.filter(entry => entry.uid !== uid));
      onrestore?.(node);
    } catch (reason) { showToast(String(reason), 'error'); }
    finally { setBusy(''); }
  }

  const trimmedQuery = query.trim();
  return <section className="trash-page">
    <div className="trash-shell">
      <header className="trash-head">
        <div className="trash-heading">
          <span className="trash-heading-icon" aria-hidden="true"><Glyph name="trash" size={20} /></span>
          <div className="trash-heading-text">
            <h1>回收站</h1>
            <p className="trash-summary">
              {summary.count
                ? summary.count + ' 项 · ' + summary.nodes + ' 个节点 · ' + summary.blocks + ' 个块'
                : '删除的笔记会在这里保留 ' + retentionDays + ' 天，恢复时保持原路径。'}
            </p>
          </div>
        </div>
        <span className="trash-retention">
          <Glyph name="clock" size={14} />
          <span>保留 {retentionDays} 天</span>
        </span>
      </header>
      <div className="trash-toolbar">
        <div className="trash-search">
          <Glyph name="search" size={16} />
          <input
            type="search"
            placeholder="筛选标题或原路径"
            aria-label="筛选回收站"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape' && query) {
                e.stopPropagation();
                setQuery('');
              }
            }}
          />
          {query && (
            <button type="button" className="trash-search-clear" aria-label="清空筛选" onClick={() => setQuery('')}>
              <Glyph name="close" size={14} />
            </button>
          )}
        </div>
        <button
          type="button"
          className="trash-restore-all"
          disabled={!!busy || !entries.length}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            void restoreAll({
              x: event.clientX || box.left + box.width / 2,
              y: event.clientY || box.bottom,
            });
          }}
        >
          {busy === 'restoring-all' ? '正在恢复…' : '全部恢复'}
        </button>
        <button
          type="button"
          className="danger"
          disabled={!!busy || !entries.length}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            void purgeAll({
              x: event.clientX || box.left + box.width / 2,
              y: event.clientY || box.bottom,
            });
          }}
        >
          {busy === 'purging-all' ? '正在删除…' : '全部永久删除'}
        </button>
      </div>
      {error && (
        <div className="trash-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => reload(n => n + 1)}>重试</button>
        </div>
      )}
      {busy === 'loading' ? (
        <div className="trash-state" role="status">
          <span className="trash-state-icon" aria-hidden="true"><Glyph name="clock" size={22} /></span>
          <strong>正在读取回收站…</strong>
        </div>
      ) : !visible.length && !error ? (
        <div className="trash-state">
          <span className="trash-state-icon" aria-hidden="true">
            <Glyph name={entries.length ? 'search' : 'trash'} size={22} />
          </span>
          <strong>{entries.length ? '没有匹配的回收站项' : '回收站为空'}</strong>
          <p>
            {entries.length
              ? '没有找到包含“' + trimmedQuery + '”的内容。'
              : '删除的笔记会在这里保留 ' + retentionDays + ' 天，恢复时保持原路径。'}
          </p>
          {entries.length > 0 && (
            <button type="button" className="trash-state-action" onClick={() => setQuery('')}>清空筛选</button>
          )}
        </div>
      ) : (
        <ul className="trash-list" aria-label="回收站列表">
          {visible.map(entry => {
            const title = entry.title || '未命名';
            const folder = entry.node_type === 'folder';
            const location = parentPath(entry);
            const left = daysLeft(entry.deleted_at, Date.now(), retentionDays);
            return <li className="trash-row" key={entry.uid}>
              <span className={'trash-row-icon' + (folder ? ' is-folder' : '')} aria-hidden="true">
                <Glyph name={folder ? 'folder' : 'file'} size={18} />
              </span>
              <div className="trash-row-main">
                <div className="trash-row-title">
                  <strong title={title}>{title}</strong>
                  {entry.node_count > 1 && (
                    <span className="trash-badge">{entry.node_count} 个节点</span>
                  )}
                </div>
                <div className="trash-row-meta">
                  <span className="trash-location" title={entry.original_path || location}>
                    <Glyph name="folder" size={13} />
                    <span>{location}</span>
                  </span>
                  <span className="trash-meta-sep" aria-hidden="true">·</span>
                  <span>{describeAge(entry.deleted_at)}</span>
                </div>
              </div>
              <div className="trash-row-side">
                <span className={'trash-expiry' + (left <= 3 ? ' urgent' : '')}>
                  {left === 0 ? '即将清理' : left + ' 天后清理'}
                </span>
                <button
                  type="button"
                  className="trash-restore"
                  disabled={!!busy}
                  aria-label={'恢复 ' + title}
                  onClick={() => restore(entry.uid)}
                >
                  <Glyph name="undo" size={15} />
                  <span>{busy === entry.uid ? '恢复中…' : '恢复'}</span>
                </button>
                <button
                  type="button"
                  className="trash-purge"
                  disabled={!!busy}
                  aria-label={'永久删除 ' + title}
                  onClick={(event) => {
                    const box = event.currentTarget.getBoundingClientRect();
                    void purgeEntry(entry, {
                      x: event.clientX || box.left + box.width / 2,
                      y: event.clientY || box.bottom,
                    });
                  }}
                >
                  <Glyph name="trash" size={15} />
                  <span>{busy === entry.uid ? '删除中…' : '永久删除'}</span>
                </button>
              </div>
            </li>;
          })}
        </ul>
      )}
    </div>
    {dialog}
  </section>;
}
