<script lang="ts">
  /**
   * Comment threads (N32).
   *
   * Shows anchored threads, their replies and resolved state. Editing actions
   * are gated on the session role: a read-only share renders no action buttons
   * at all (comments are readable only, with a short explanation), and the
   * handlers refuse even if a synthetic event arrives.
   *
   * Resolve and delete are offered only on the session's *own* comments (N89);
   * other people's comments only offer a reply. That check uses the display
   * name the server broadcast as `author` — the server itself is the hard gate.
   */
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

  let { threads, role, selfAuthor = '', onreply, onresolve, ondelete }: Props = $props();

  const writable = $derived(canWrite(role));
  const counts = $derived(threadCounts(threads));
  let composerFor = $state<string | null>(null);
  let draft = $state('');
  let error = $state<string | null>(null);

  function startReply(rootId: string): void {
    if (!writable) return;
    composerFor = rootId;
    draft = '';
    error = null;
  }

  function send(rootId: string): void {
    if (!writable) return;
    const problem = validateComment(draft);
    if (problem) {
      error = problem;
      return;
    }
    onreply?.(rootId, draft.trim());
    composerFor = null;
    draft = '';
    error = null;
  }

  function toggleResolved(rootId: string, resolved: boolean): void {
    if (!writable) return;
    onresolve?.(rootId, !resolved);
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
</script>

<section class="comment-threads" aria-label="评论">
  <header class="threads-head">
    <h3>评论</h3>
    <span class="counts">{counts.open} 条待解决 · {counts.resolved} 条已解决</span>
    {#if !writable}
      <span class="readonly-hint">只读分享不能评论或标记解决</span>
    {/if}
  </header>

  {#if threads.length === 0}
    <p class="empty">还没有评论。选中正文后可以添加一条。</p>
  {/if}

  <ul class="thread-list">
    {#each threads as thread (thread.root.id)}
      <li class:resolved={thread.root.resolved} class="thread">
        <article class="comment root">
          {#if thread.root.section}
            <p class="anchor-quote" title="评论锚定的正文位置">{thread.root.section}</p>
          {/if}
          <div class="meta">
            <strong class="author">{thread.root.author || '匿名'}</strong>
            <time class="time" datetime={new Date(thread.root.createdAtMs).toISOString()}>
              {formatTime(thread.root.createdAtMs)}
            </time>
            {#if thread.root.resolved}
              <span class="badge">已解决</span>
            {/if}
          </div>
          <p class="body">{thread.root.body}</p>
          {#if writable}
            <div class="actions">
              {#if isOwnComment(thread.root, selfAuthor)}
                <button type="button" class="action" onclick={() => toggleResolved(thread.root.id, thread.root.resolved)}>
                  {thread.root.resolved ? '重新打开' : '标记解决'}
                </button>
                <button type="button" class="action" onclick={() => ondelete?.(thread.root.id)}>
                  删除
                </button>
              {/if}
              <button type="button" class="action" onclick={() => startReply(thread.root.id)}>
                回复
              </button>
            </div>
          {/if}
        </article>

        {#if thread.replies.length > 0}
          <ul class="reply-list">
            {#each thread.replies as reply (reply.id)}
              <li class="comment reply">
                <div class="meta">
                  <strong class="author">{reply.author || '匿名'}</strong>
                  <time class="time" datetime={new Date(reply.createdAtMs).toISOString()}>
                    {formatTime(reply.createdAtMs)}
                  </time>
                </div>
                <p class="body">{reply.body}</p>
                {#if writable && isOwnComment(reply, selfAuthor)}
                  <div class="actions">
                    <button type="button" class="action" onclick={() => ondelete?.(reply.id)}>
                      删除
                    </button>
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}

        {#if composerFor === thread.root.id}
          <div class="composer">
            {#if error}<p class="error" role="alert">{error}</p>{/if}
            <textarea
              bind:value={draft}
              rows="2"
              placeholder="回复这条评论…"
              aria-label="回复内容"
              disabled={!writable}
            ></textarea>
            <div class="composer-actions">
              <button type="button" class="primary" disabled={!writable} onclick={() => send(thread.root.id)}>发送</button>
              <button type="button" class="action" onclick={() => (composerFor = null)}>取消</button>
            </div>
          </div>
        {/if}
      </li>
    {/each}
  </ul>
</section>

<style>
  .comment-threads {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    color: var(--color-text);
  }

  .threads-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--space-2);
  }

  .threads-head h3 {
    margin: 0;
    font-size: 0.875rem;
  }

  .counts,
  .time,
  .empty {
    font-size: 0.75rem;
    color: var(--color-text-muted);
  }

  .readonly-hint {
    font-size: 0.75rem;
    color: var(--color-warning, #b45309);
  }

  .thread-list,
  .reply-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .thread {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
  }

  .thread.resolved {
    opacity: 0.75;
  }

  .comment {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .meta {
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
  }

  .author {
    font-size: 0.8125rem;
  }

  .body {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-size: 0.8125rem;
  }

  .anchor-quote {
    margin: 0;
    padding-left: var(--space-2);
    border-left: 2px solid var(--color-border);
    color: var(--color-text-muted);
    font-size: 0.75rem;
    overflow-wrap: anywhere;
  }

  .badge {
    padding: 0 4px;
    border-radius: 999px;
    font-size: 0.6875rem;
    background: var(--color-success-soft, #dcfce7);
    color: var(--color-success, #166534);
  }

  .actions,
  .composer-actions {
    display: flex;
    gap: var(--space-2);
  }

  .action,
  .primary {
    min-height: 24px;
    padding: 0 var(--space-2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font: inherit;
    font-size: 0.75rem;
  }

  .primary {
    background: var(--color-accent, #2563eb);
    border-color: transparent;
    color: #fff;
  }

  .action:disabled,
  .primary:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .composer {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  textarea {
    resize: vertical;
    padding: var(--space-1);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font: inherit;
    font-size: 0.8125rem;
  }

  .error {
    margin: 0;
    font-size: 0.75rem;
    color: var(--color-danger, #b91c1c);
  }
</style>