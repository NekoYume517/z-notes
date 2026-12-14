import { useState } from 'react';
import './CommentThreads.css';
import type { CommentThread, CollabRole } from './collabModel';
import { canWrite, isOwnComment, threadCounts, validateComment } from './collabModel';

interface Props {
  threads: readonly CommentThread[];
  role: CollabRole;
  /** This session's own comment name; empty hides every edit entry. */
  selfAuthor?: string;
  onreply?: (rootId: string, body: string) => void;
  onresolve?: (rootId: string, resolved: boolean) => void;
  ondelete?: (commentId: string) => void;
}
function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  return new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function Meta({ item }: { item: CommentThread['root'] }) {
  const time = item.createdAtMs;
  return (
    <div className="meta">
      <strong className="author">{item.author || '匿名'}</strong>
      <time
        className="time"
        dateTime={Number.isFinite(new Date(time).getTime()) ? new Date(time).toISOString() : undefined}
      >
        {formatTime(time)}
      </time>
      {item.resolved && <span className="badge">已解决</span>}
    </div>
  );
}

export default function CommentThreads({
  threads,
  role,
  selfAuthor = '',
  onreply,
  onresolve,
  ondelete,
}: Props) {
  const writable = canWrite(role);
  const counts = threadCounts(threads);
  const [composer, setComposer] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  function compose(id: string | null) {
    setComposer(id);
    setDraft('');
    setError(null);
  }
  function send(id: string) {
    if (!writable) return;
    const problem = validateComment(draft);
    if (problem) {
      setError(problem);
      return;
    }
    onreply?.(id, draft.trim());
    compose(null);
  }
  return (
    <section className="comment-threads" aria-label="评论">
      <header className="threads-head">
        <h3>评论</h3>
        <span className="counts">
          {counts.open} 条待解决 · {counts.resolved} 条已解决
        </span>
        {!writable && <span className="readonly-hint">只读分享不能评论或标记解决</span>}
      </header>
      {!threads.length && (
        <p className="empty">{writable ? '还没有评论。选中正文后可以添加一条。' : '还没有评论。'}</p>
      )}
      <ul className="thread-list">
        {threads.map((thread) => {
          const { root, replies } = thread;
          return (
            <li key={root.id} className={'thread' + (root.resolved ? ' resolved' : '')}>
              <article className="comment root">
                {root.section && (
                  <p className="anchor-quote" title="评论锚定的正文位置">
                    {root.section}
                  </p>
                )}
                <Meta item={root} />
                <p className="body">{root.body}</p>
                {writable && (
                  <div className="actions">
                    {isOwnComment(thread.root, selfAuthor) && (
                      <>
                        <button className="action" onClick={() => onresolve?.(root.id, !root.resolved)}>
                          {root.resolved ? '重新打开' : '标记解决'}
                        </button>
                        <button className="action danger" onClick={() => ondelete?.(thread.root.id)}>
                          删除
                        </button>
                      </>
                    )}
                    <button className="action" onClick={() => compose(root.id)}>
                      回复
                    </button>
                  </div>
                )}
              </article>
              {!!replies.length && (
                <ul className="reply-list">
                  {replies.map((reply) => (
                    <li key={reply.id} className="comment reply">
                      <Meta item={reply} />
                      <p className="body">{reply.body}</p>
                      {writable && isOwnComment(reply, selfAuthor) && (
                        <div className="actions">
                          <button className="action danger" onClick={() => ondelete?.(reply.id)}>
                            删除
                          </button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {composer === root.id && (
                <div className="composer">
                  {error && (
                    <p className="error" role="alert">
                      {error}
                    </p>
                  )}
                  <textarea
                    autoFocus
                    rows={2}
                    value={draft}
                    onInput={(e) => setDraft(e.currentTarget.value)}
                    placeholder="回复这条评论…"
                    aria-label="回复内容"
                    disabled={!writable}
                  />
                  <div className="composer-actions">
                    <button className="primary" disabled={!writable} onClick={() => send(root.id)}>
                      发送
                    </button>
                    <button className="action" onClick={() => compose(null)}>
                      取消
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
