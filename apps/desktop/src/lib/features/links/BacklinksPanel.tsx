import { useEffect, useState } from 'react';
import { countLabel, groupBacklinks, unresolvedSummary } from './linkLogic';
import { linksApi, type LinksApi } from './linksApi';
import NoteHoverPreview from './NoteHoverPreview';
import './links.css';

interface Props {
  dbPath: string;
  noteId?: number | null;
  api?: LinksApi;
  onopen?: (id: number) => void;
}

export default function BacklinksPanel({ dbPath, noteId, api = linksApi, onopen }: Props) {
  const [groups, setGroups] = useState<ReturnType<typeof groupBacklinks>>([]);
  const [missing, setMissing] = useState<ReturnType<typeof unresolvedSummary>>();
  const [status, setStatus] = useState('');
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    setGroups([]);
    setHover(null);
    setMissing(undefined);
    if (noteId == null) {
      setStatus('选择一条笔记查看反向链接。');
      return;
    }
    let cancelled = false;
    setStatus('加载反向链接…');
    void Promise.all([api.listBacklinks(dbPath, noteId), api.listUnresolvedLinks(dbPath, noteId)])
      .then(([rows, unresolved]) => {
        if (cancelled) return;
        setStatus(rows.length ? '' : '还没有笔记链接到这里。');
        setGroups(groupBacklinks(rows));
        setMissing(unresolvedSummary(unresolved));
      }).catch(error => {
        if (!cancelled) setStatus(error instanceof Error ? error.message : String(error));
      });
    return () => { cancelled = true; };
  }, [api, dbPath, noteId]);

  return (
    <section className="backlinks" aria-label="反向链接">
      <header>反向链接 <small>{countLabel(groups.length)}</small></header>
      {status && <p role="status">{status}</p>}
      {groups.map(group => (
        <div key={group.noteId}>
          <button onClick={() => onopen?.(group.noteId)}
            onMouseEnter={() => setHover(group.noteId)} onMouseLeave={() => setHover(null)}
            onFocus={() => setHover(group.noteId)} onBlur={() => setHover(null)}>
            {group.noteTitle}<small>{group.targets.join(', ')}</small>
          </button>
          {hover === group.noteId && <NoteHoverPreview dbPath={dbPath} noteId={group.noteId} api={api} />}
        </div>
      ))}
      {missing && <p role="status">{missing}</p>}
    </section>
  );
}
