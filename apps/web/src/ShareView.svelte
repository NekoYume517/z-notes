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
  let saving = $state(false);
  let notice = $state('');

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
      data = body as ShareData;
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
      if ((payload?.type === 'snapshot' || payload?.type === 'update') && typeof payload.text === 'string') {
        if (!data) return;
        if (payload.text === data.text) return;
        data = {
          ...data,
          text: payload.text,
          title: titleFromMarkdown(payload.text),
        };
        void render(payload.text);
        if (!editing) draft = payload.text;
      }
    });
    socket.addEventListener('close', () => {
      socket = null;
    });
  }

  async function save(): Promise<void> {
    if (!data || saving) return;
    saving = true;
    notice = '';
    try {
      const response = await fetch(`/api/web/share/update?token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: draft }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        error = describeStatus(response.status, body);
        return;
      }
      data = { ...data, text: draft, title: titleFromMarkdown(draft) };
      await render(draft);
      notice = '已保存，其他人会立即看到更新。';
      socket?.send(JSON.stringify({ type: 'update', text: draft }));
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
    return () => socket?.close();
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
              <button type="button" class="primary" onclick={() => { editing = true; notice = ''; }}>
                编辑
              </button>
            {/if}
          {/if}
        </div>
      </div>

      {#if notice}<p class="notice" role="status">{notice}</p>{/if}

      {#if editing}
        <textarea
          class="editor"
          aria-label="笔记正文"
          bind:value={draft}
          spellcheck="false"
        ></textarea>
      {:else}
        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
        <div class="markdown">{@html html}</div>
      {/if}
    </article>
  {/if}
</main>

<style>
  .share-page {
    max-width: 52rem;
    margin: 0 auto;
    padding: 0 1rem 3rem;
    min-height: 100%;
  }

  .share-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.9rem 0;
    border-bottom: 1px solid #e5e7eb;
    color: #6b7280;
    font-size: 0.85rem;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-weight: 600;
    color: #111827;
  }

  .mark {
    display: grid;
    place-items: center;
    width: 1.7rem;
    height: 1.7rem;
    border-radius: 8px;
    background: #111827;
    color: #fff;
    font-size: 0.9rem;
  }

  .state {
    padding: 4rem 0;
    text-align: center;
    color: #6b7280;
  }

  .state.error h1 {
    font-size: 1.15rem;
    color: #b3261e;
    margin-bottom: 0.5rem;
  }

  .hint {
    font-size: 0.85rem;
    color: #9ca3af;
  }

  .sheet {
    padding-top: 1.5rem;
  }

  .sheet-head {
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
    background: #111827;
    color: #fff;
  }

  .primary:disabled {
    opacity: 0.6;
    cursor: progress;
  }

  .ghost {
    border: 1px solid #d1d5db;
    padding: 0.45rem 0.9rem;
    background: #fff;
    color: #374151;
  }

  .notice {
    margin: 0 0 0.75rem;
    color: #047857;
    font-size: 0.85rem;
  }

  .editor {
    width: 100%;
    min-height: 60vh;
    border: 1px solid #d1d5db;
    border-radius: 10px;
    padding: 1rem;
    font: inherit;
    font-size: 0.95rem;
    line-height: 1.65;
    resize: vertical;
    box-sizing: border-box;
  }

  .markdown {
    font-size: 1rem;
    line-height: 1.7;
    color: #1f2328;
    overflow-wrap: anywhere;
  }

  .markdown :global(h1),
  .markdown :global(h2),
  .markdown :global(h3) {
    line-height: 1.3;
    margin: 1.4em 0 0.5em;
  }

  .markdown :global(pre) {
    background: #f3f4f6;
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
    border-left: 3px solid #d1d5db;
    color: #4b5563;
  }

  .markdown :global(a) {
    color: #4f46e5;
  }

  .markdown :global(table) {
    border-collapse: collapse;
  }

  .markdown :global(th),
  .markdown :global(td) {
    border: 1px solid #e5e7eb;
    padding: 0.4rem 0.6rem;
  }
</style>