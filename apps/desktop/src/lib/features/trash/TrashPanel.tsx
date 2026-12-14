import { useEffect, useState } from 'react';
import type { NodeDto } from '../../ipc/bindings';
import { usePrompt } from '../../components/usePrompt';
import { daysLeft, describeAge, filterEntries, RETENTION_DAYS, trashSummary } from './trashLogic';
import type { TrashApi, TrashEntryDto } from './trashApi';
import './TrashPanel.css';

interface Props {
  dbPath: string;
  api: TrashApi;
  retentionDays?: number;
  onrestore?: (node: NodeDto) => void;
}

export default function TrashPanel({ dbPath, api, retentionDays = RETENTION_DAYS, onrestore }: Props) {
  const [entries, setEntries] = useState<TrashEntryDto[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('loading');
  const [revision, reload] = useState(0);
  const { askConfirm, dialog } = usePrompt();
  const summary = trashSummary(entries);
  const visible = filterEntries(entries, query);
  useEffect(() => {
    let mounted = true;
    setBusy('loading');
    setError('');
    void api.list(dbPath).then(rows => {
      if (mounted) setEntries(rows);
    }).catch(reason => {
      if (mounted) setError(String(reason));
    }).finally(() => { if (mounted) setBusy(''); });
    return () => { mounted = false; };
  }, [dbPath, api, revision]);

  async function purge() {
    if (!await askConfirm('清理 ' + retentionDays + ' 天前的回收站内容？此操作不可撤销。', '永久清理')) return;
    setBusy('purging');
    try {
      await api.purge(dbPath, retentionDays);
      reload(n => n + 1);
    } catch (reason) {
      setError(String(reason));
      setBusy('');
    }
  }

  async function restore(uid: string) {
    setBusy(uid);
    setError('');
    try {
      const node = await api.restore(dbPath, uid);
      setEntries(rows => rows.filter(entry => entry.uid !== uid));
      onrestore?.(node);
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(''); }
  }

  return <section className="trash-page">
    <h1>回收站</h1>
    <p>{summary.count ? summary.count + ' 项 · ' + summary.nodes + ' 个节点 · ' + summary.blocks + ' 个块'
      : '删除的笔记会在这里保留 ' + retentionDays + ' 天，恢复时保持原路径。'}</p>
    <header>
      <input type="search" placeholder="筛选标题或原路径" aria-label="筛选回收站" value={query} onChange={e => setQuery(e.target.value)} />
      <button className="danger" disabled={!!busy || !entries.length} onClick={purge}>{busy === 'purging' ? '正在清理…' : '清理过期内容'}</button>
    </header>
    {error && <p role="alert">{error} <button onClick={() => reload(n => n + 1)}>重试</button></p>}
    {busy === 'loading' ? <p role="status">正在读取回收站…</p> : !visible.length && !error ?
      <p>{entries.length ? '没有匹配的回收站项' : '回收站为空'}</p> :
      <ul aria-label="回收站列表">{visible.map(entry => <li key={entry.uid}>
        <div><strong>{entry.title}</strong>
          <small>{entry.original_path || entry.node_type}</small>
          <small>{describeAge(entry.deleted_at)} · {daysLeft(entry.deleted_at, Date.now(), retentionDays)} 天后清理
            {entry.node_count > 1 && ' · ' + entry.node_count + ' 个节点'}</small>
        </div>
        <button disabled={!!busy} aria-label={'恢复 ' + entry.title} onClick={() => restore(entry.uid)}>
          {busy === entry.uid ? '恢复中…' : '恢复'}
        </button>
      </li>)}</ul>}
    {dialog}
  </section>;
}
