<script lang="ts">
  /**
   * Anonymous share view (N70).
   *
   * Opens directly from the shared link (`/share?token=…` or the existing
   * `/api/shared/doc?token=…` link), no account required. The server enforces
   * the link's permission: a read-only link offers no editor, an editable link
   * saves through the same token, and an expired or revoked link is refused
   * immediately with the server's reason.
   */
  import { onMount } from 'svelte';
  import { websocketOrigin } from './lib/auth';
  import { titleFromMarkdown } from './lib/offline';

  interface ShareData {
    doc_id: string;
    permission: 'read' | 'write';
    title: string;
    text: string;
    can_write: boolean;
  }

  let token = $state('');
  let data = $state<ShareData | null>(null);
  let error = $state('');
  let loading = $state(true);
  let html = $state('');
  let editing = $state(false);
  let draft = $state('');
  let editBase = $state('');
  let saving = $state(false);
  let notice = $state('');

  let editorHost = $state<any>(null);
  let editorDoc = $state<any>(null);
  let editorRef: any = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  let renderer: ((text: string) => string) | null = null;
  let socket: WebSocket | null = null;

  function tokenFromLocation(): string {
    const params = new URLSearchParams(location.search);
    return params.get('token') ?? '';
  }

  async function render(text: string): Promise<void> {
    if (!renderer) {
      const module = await import('markdown-it');
      const MarkdownIt = (module as unknown as { default: new (options?: unknown) => { render: (text: string) => string } }).default;
      const engine = new MarkdownIt({ html: false, linkify: true, breaks: false });
      renderer = (value: string) => engine.render(value);
    }
    html = renderer(text);
  }

  function describeStatus(status: number, body: unknown): string {
    const message =
      body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string'
        ? (body as { message: string }).message
        : '';
    if (status === 401) return message || '这个分享链接无效。';
    if (status === 410) return message || '这个分享链接已过期或被撤销。';
    if (status === 403) return message || '这个链接不允许当前操作。';
    return message || `无法打开分享（${status}）`;
  }

  async function load(): Promise<void> {
    loading = true;
    error = '';
    try {
      const response = await fetch(`/api/web/share?token=${encodeURIComponent(token)}`);
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        error = describeStatus(response.status, body);
        return;
      }
      await import('@desktop/app.css');
      editorHost = await import('@desktop/lib/features/editor/host');
      data = body as ShareData;
      editorDoc = editorHost.markdownToEditorDoc(data.text).doc;
      draft = data.text;
      await render(data.text);
      connect();
    } catch {
      error = '无法连接服务器，请稍后再试。';
    } finally {
      loading = false;
    }
  }

  function connect(): void {
    if (!data || typeof WebSocket === 'undefined') return;
    const origin = websocketOrigin(location.origin);
    socket = new WebSocket(
      `${origin}/api/web/sync?doc=${encodeURIComponent(data.doc_id)}&token=${encodeURIComponent(token)}`,
    );
    socket.addEventListener('message', (event) => {
      let payload: any;
      try {
        payload = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (payload?.type === 'error') {
        error = payload.code === 'share_revoked' ? '分享链接已被撤销。' : payload.code === 'share_expired' ? '分享链接已过期。' : (payload.message || '分享链接已失效。');
        data = null;
        editing = false;
        socket?.close();
        return;
      }
      if (payload?.type === 'permission' && data) {
        data = { ...data, permission: payload.permission, can_write: payload.permission === 'write' };
        if (!data.can_write) editing = false;
      }
      if ((payload?.type === 'snapshot' || payload?.type === 'update') && typeof payload.text === 'string') {
        if (!data) return;
        const hasLocalChanges = editing && draft !== data.text;
        if (payload.text === data.text) return;
        /* Apply the newest body before publishing it to the editor so "did I change it?" is judged against what it was, not what it became. */
        data = {
          ...data,
          text: payload.text,
          title: titleFromMarkdown(payload.text),
        };
        void render(payload.text);
        if (!hasLocalChanges) {
          draft = payload.text;
          editBase = payload.text;
          if (editing && editorHost) editorRef?.applyRemoteDocument(editorHost.markdownToEditorDoc(payload.text).doc);
        } else {
          notice = '其他人更新了笔记。取消编辑可查看最新内容。';
        }
      }
    });
    socket.addEventListener('close', () => {
      socket = null;
      if (!disposed && !error) reconnectTimer = setTimeout(() => void load(), 1000);
    });
  }

  async function save(): Promise<void> {
    if (!data || saving) return;
    saving = true;
    notice = '';
    const base = editBase;
    try {
      const response = await fetch(`/api/web/share/update?token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: draft, base_text: base }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 409) {
          if (body && typeof body.text === 'string') data = { ...data, text: body.text };
          notice = '这篇笔记刚被其他人修改。你的改动还在，可复制后取消编辑再粘贴。';
          return;
        }
        error = describeStatus(response.status, body);
        return;
      }
      data = { ...data, text: draft, title: titleFromMarkdown(draft) };
      await render(draft);
      notice = '已保存';
      editing = false;
    } catch {
      error = '保存失败：无法连接服务器。';
    } finally {
      saving = false;
    }
  }

  async function copyLink(): Promise<void> {
    try {
      await navigator.clipboard.writeText(location.href);
      notice = '链接已复制';
    } catch {
      notice = '请从地址栏复制链接';
    }
  }

  onMount(() => {
    token = tokenFromLocation();
    if (!token) {
      loading = false;
      error = '链接不完整：缺少分享令牌。';
      return;
    }
    void load();
    return () => { disposed = true; clearTimeout(reconnectTimer); socket?.close(); };
  });
</script>

<main class="share-page">
  <header class="share-bar">
    <span class="brand"><span class="mark" aria-hidden="true">Z</span> Z-Notes</span>
    <span class="mode">
      {#if data}
        {data.permission === 'write' ? '可编辑的分享' : '只读分享'}
      {/if}
    </span>
  </header>

  {#if loading}
    <p class="state">正在打开分享…</p>
  {:else if error}
    <section class="state error" role="alert">
      <h1>无法打开这篇笔记</h1>
      <p>{error}</p>
      <p class="hint">请联系分享者重新生成链接，或确认链接是否已过期。</p>
    </section>
  {:else if data}
    <article class="sheet">
      <div class="sheet-head">
        <h1>{data.title || '分享的笔记'}</h1>
        <div class="actions">
          <button type="button" class="ghost" onclick={() => void copyLink()}>复制链接</button>
          {#if data.can_write}
            {#if editing}
              <button type="button" class="ghost" onclick={() => { editing = false; draft = data.text; }}>
                取消
              </button>
              <button type="button" class="primary" disabled={saving} onclick={() => void save()}>
                {saving ? '保存中…' : '保存'}
              </button>
            {:else}
              <button type="button" class="primary" onclick={() => { editorDoc = editorHost.markdownToEditorDoc(data.text).doc; editBase = data.text; editing = true; notice = ''; }}>
                编辑
              </button>
            {/if}
          {/if}
        </div>
      </div>

      {#if notice}<p class="notice" role="status">{notice}</p>{/if}

      {#if editing}
        {#if editorHost && editorDoc}
          <editorHost.Editor initialDoc={editorDoc} ariaLabel="笔记正文" bind:this={editorRef}
            onchange={(doc: any) => { draft = editorHost.editorDocToMarkdown(doc).markdown; }} />
        {/if}
      {:else}
        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
        <div class="markdown">{@html html}</div>
      {/if}
    </article>
  {/if}
</main>

<style>
  .share-page {
    height: 100%;
    overflow-y: auto;
    max-width: var(--reading-width);
    margin: 0 auto;
    padding: 0 1rem 3rem;
    min-height: 100%;
  }

  .share-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.9rem 0;
    border-bottom: 1px solid var(--color-border);
    color: var(--color-text-muted);
    font-size: 0.85rem;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-weight: 600;
    color: var(--color-accent);
  }

  .mark {
    display: grid;
    place-items: center;
    width: 1.7rem;
    height: 1.7rem;
    border-radius: 8px;
    background: var(--color-accent);
    color: var(--color-accent-contrast);
    font-size: 0.9rem;
  }

  .state {
    padding: 4rem 0;
    text-align: center;
    color: var(--color-text-muted);
  }

  .state.error h1 {
    font-size: 1.15rem;
    color: var(--color-danger);
    margin-bottom: 0.5rem;
  }

  .hint {
    font-size: 0.85rem;
    color: var(--color-text-subtle);
  }

  .sheet {
    padding-top: 1.5rem;
  }

  .sheet-head {
    flex-wrap: wrap;
    display: flex;
    gap: 1rem;
    align-items: flex-start;
    justify-content: space-between;
    margin-bottom: 1rem;
  }

  .sheet-head h1 {
    margin: 0;
    font-size: 1.6rem;
    line-height: 1.3;
  }

  .actions {
    display: flex;
    gap: 0.5rem;
    flex-shrink: 0;
  }

  button {
    border-radius: 8px;
    font: inherit;
    cursor: pointer;
  }

  .primary {
    border: 0;
    padding: 0.45rem 0.9rem;
    background: var(--color-accent);
    color: var(--color-accent-contrast);
  }

  .primary:disabled {
    opacity: 0.6;
    cursor: progress;
  }

  .ghost {
    border: 1px solid var(--color-border-strong);
    padding: 0.45rem 0.9rem;
    background: var(--color-surface);
    color: var(--color-text);
  }

  .notice {
    margin: 0 0 0.75rem;
    color: var(--color-success);
    font-size: 0.85rem;
  }

  .markdown {
    overflow-wrap: anywhere;
    font-size: 1rem;
    line-height: 1.7;
    color: var(--color-text);
    overflow-wrap: anywhere;
  }

  .markdown :global(h1),
  .markdown :global(h2),
  .markdown :global(h3) {
    line-height: 1.3;
    margin: 1.4em 0 0.5em;
  }

  .markdown :global(pre) {
    background: var(--color-surface-muted);
    border-radius: 8px;
    padding: 0.9rem;
    overflow: auto;
  }

  .markdown :global(code) {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 0.9em;
  }

  .markdown :global(blockquote) {
    margin: 1em 0;
    padding-left: 0.9rem;
    border-left: 3px solid var(--color-border-strong);
    color: var(--color-text-muted);
  }

  .markdown :global(a) {
    color: var(--color-accent);
  }

  .markdown :global(table) {
    border-collapse: collapse;
  }

  .markdown :global(th),
  .markdown :global(td) {
    border: 1px solid var(--color-border);
    padding: 0.4rem 0.6rem;
  }
  .primary:hover:not(:disabled) { background: var(--color-accent-hover); }
  .markdown :global(ul) { list-style: disc; padding-left: var(--space-5); }
  .markdown :global(ol) { list-style: decimal; padding-left: var(--space-5); }
</style>