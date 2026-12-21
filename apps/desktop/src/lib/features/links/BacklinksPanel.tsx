import { useEffect, useState } from 'react';
import type { UnlinkedMentionDto } from '../../ipc/bindings';
import {
  backlinkEntries,
  backlinkOpenTarget,
  countLabel,
  groupOutlinks,
  outgoingLinkCount,
  outlinkGroupOpenTarget,
  unresolvedTargets,
  type BacklinkEntry,
  type BacklinkOpenTarget,
  type GroupedOutlinks,
} from './linkLogic';
import { linksApi, type LinksApi } from './linksApi';
import NoteHoverPreview from './NoteHoverPreview';
import './links.css';

interface Props {
  dbPath: string;
  noteId?: number | null;
  api?: LinksApi;
  onopen?: (id: number, target?: BacklinkOpenTarget) => void;
}

const EMPTY_OUTLINKS: GroupedOutlinks = { resolved: [], unresolved: [] };

function openTargetForEntry(entry: BacklinkEntry): BacklinkOpenTarget {
  return backlinkOpenTarget(entry);
}

export default function BacklinksPanel({ dbPath, noteId, api = linksApi, onopen }: Props) {
  const [entries, setEntries] = useState<BacklinkEntry[]>([]);
  const [outlinks, setOutlinks] = useState<GroupedOutlinks>(EMPTY_OUTLINKS);
  const [missing, setMissing] = useState<string[]>([]);
  const [mentions, setMentions] = useState<UnlinkedMentionDto[]>([]);
  const [status, setStatus] = useState('');
  const [hover, setHover] = useState<string | null>(null);

  useEffect(() => {
    setEntries([]);
    setOutlinks(EMPTY_OUTLINKS);
    setMissing([]);
    setMentions([]);
    setHover(null);
    if (noteId == null) {
      setStatus('选择一条笔记查看链接。');
      return;
    }
    let cancelled = false;
    setStatus('加载链接…');
    const outRequest = api.listOutlinks
      ? api.listOutlinks(dbPath, noteId)
      : Promise.resolve([]);
    const mentionRequest = api.listUnlinkedMentions
      ? api.listUnlinkedMentions(dbPath, noteId)
      : Promise.resolve([]);
    void Promise.all([
      api.listBacklinks(dbPath, noteId),
      api.listUnresolvedLinks(dbPath, noteId),
      outRequest,
      mentionRequest,
    ])
      .then(([rows, unresolvedRows, outRows, mentionRows]) => {
        if (cancelled) return;
        setStatus('');
        setEntries(backlinkEntries(rows));
        const grouped = groupOutlinks(outRows);
        const unresolved = unresolvedTargets(unresolvedRows);
        const extra = grouped.unresolved.filter((target) => !unresolved.includes(target));
        setOutlinks(grouped);
        setMissing([...unresolved, ...extra]);
        setMentions(mentionRows);
      })
      .catch((error) => {
        if (!cancelled) setStatus(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, dbPath, noteId]);

  const outgoingTotal = outgoingLinkCount({ resolved: outlinks.resolved, unresolved: missing });

  const hoverAttrs = (key: string) => ({
    onMouseEnter: () => setHover(key),
    onMouseLeave: () => setHover(null),
    onFocus: () => setHover(key),
    onBlur: () => setHover(null),
  });

  return (
    <section className="backlinks" aria-label="反向链接">
      <header>
        <span>反向链接</span>
        <small className="backlinks-counts">
          入链 {countLabel(entries.length)} · 出链 {countLabel(outgoingTotal)}
        </small>
      </header>
      {status && <p role="status">{status}</p>}
      {!status && (
        <>
          <section className="backlinks-section" aria-label="入链">
            <h3>
              入链 <small>{countLabel(entries.length)}</small>
            </h3>
            {entries.length === 0 ? (
              <p className="backlinks-empty">还没有笔记链接到这里。</p>
            ) : (
              entries.map((entry, index) => {
                const key = `in:${index}`;
                return (
                  <div key={key} className="backlinks-row">
                    <button
                      type="button"
                      onClick={() => onopen?.(entry.noteId, openTargetForEntry(entry))}
                      {...hoverAttrs(key)}
                    >
                      <span className="backlinks-title-row">
                        <span className="backlinks-note-title">{entry.noteTitle}</span>
                        {entry.heading && (
                          <span
                            className="backlinks-heading-tag"
                            data-level={entry.headingLevel ?? undefined}
                            title={
                              entry.headingLevel
                                ? `标题 ${entry.headingLevel}`
                                : '标题'
                            }
                          >
                            #{entry.heading}
                          </span>
                        )}
                      </span>
                      <small className="backlinks-snippet">
                        {entry.snippet || entry.target}
                      </small>
                    </button>
                    {hover === key && (
                      <NoteHoverPreview dbPath={dbPath} noteId={entry.noteId} api={api} />
                    )}
                  </div>
                );
              })
            )}
          </section>

          <section className="backlinks-section" aria-label="出链">
            <h3>
              出链 <small>{countLabel(outgoingTotal)}</small>
            </h3>
            {outlinks.resolved.length === 0 ? (
              <p className="backlinks-empty">还没有引用其他笔记。</p>
            ) : (
              outlinks.resolved.map((group) => {
                const key = `out:${group.noteId}`;
                return (
                  <div key={key} className="backlinks-row">
                    <button
                      type="button"
                      onClick={() =>
                        onopen?.(group.noteId, outlinkGroupOpenTarget(group.targets))
                      }
                      {...hoverAttrs(key)}
                    >
                      {group.noteTitle}
                      <small>{group.targets.join(', ')}</small>
                    </button>
                    {hover === key && (
                      <NoteHoverPreview dbPath={dbPath} noteId={group.noteId} api={api} />
                    )}
                  </div>
                );
              })
            )}
          </section>

          <section className="backlinks-section" aria-label="未解析链接">
            <h3>
              未解析链接 <small>{countLabel(missing.length)}</small>
            </h3>
            {missing.length === 0 ? (
              <p className="backlinks-empty">没有未解析的链接。</p>
            ) : (
              <ul className="backlinks-unresolved">
                {missing.map((target) => (
                  <li key={target}>
                    <span
                      className="backlinks-unresolved-target"
                      title={`尚未创建笔记《${target}》`}
                    >
                      {target}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="backlinks-section" aria-label="未链接提及">
            <h3>
              未链接提及 <small>{countLabel(mentions.length)}</small>
            </h3>
            {mentions.length === 0 ? (
              <p className="backlinks-empty">没有未链接的提及。</p>
            ) : (
              mentions.map((mention) => {
                const key = `mention:${mention.note_id}`;
                return (
                  <div key={key} className="backlinks-row backlinks-mention">
                    <button
                      type="button"
                      onClick={() => onopen?.(mention.note_id)}
                      {...hoverAttrs(key)}
                    >
                      <span className="backlinks-mention-title">{mention.note_title}</span>
                      <small className="backlinks-mention-snippet">{mention.snippet}</small>
                    </button>
                    {hover === key && (
                      <NoteHoverPreview dbPath={dbPath} noteId={mention.note_id} api={api} />
                    )}
                  </div>
                );
              })
            )}
          </section>
        </>
      )}
    </section>
  );
}
