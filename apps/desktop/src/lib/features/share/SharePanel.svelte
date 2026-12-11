<script lang="ts">
  /**
   * Share panel for one note (N38).
   *
   * Three jobs live here: connect to the default server with its account
   * identity, mint a read-only or editable link (copied right away, because the
   * plaintext token is only ever returned once), and manage this note's
   * existing links — change their permission or expiry in place, or revoke
   * them. Every change is enforced by the server on the next request; the
   * panel only reflects what the API confirms.
   *
   * `api` and `clipboard` are injectable so the component can be mounted in
   * tests or embedded by the shell with an IPC-backed transport.
   */
  import { onMount } from 'svelte';

  import { createShareApi, describeShareError, type ShareApi, type ShareUpdate } from './shareApi';
  import {
    NOTE_NOT_SYNCED_MESSAGE,
    SHARE_PERMISSIONS,
    SHARE_TTL_OPTIONS,
    buildSnapshotLink,
    formatCreatedAt,
    formatExpiry,
    maskToken,
    permissionHint,
    permissionLabel,
    shareStatus,
    statusLabel,
    type IssuedShare,
    type PublishNoteResult,
    type SharePermission,
    type ShareSummary,
  } from './shareModel';

  interface ClipboardLike {
    writeText(text: string): Promise<void>;
  }

  interface Props {
    /** Sync document id (`note-<id>`) this panel manages. */
    docId: string;
    noteTitle?: string;
    /** Management API; when omitted the panel asks for account identity. */
    api?: ShareApi;
    /** Prefilled address of the default server. */
    serverUrl?: string;
    /** Prefilled account access token. */
    accessToken?: string;
    /** Clock in Unix seconds (injectable for deterministic tests). */
    now?: () => number;
    clipboard?: ClipboardLike;
    /**
     * Ensure this note is on the sync server before a share is created (N94).
     *
     * Called with the `docId` right before `api.create`. When it resolves with
     * `outcome: 'not_synced'` (offline or a failed push) the panel shows a
     * plain-language message and a retry affordance instead of POSTing a share
     * the server would reject with `document not found`. Omitted in tests that
     * only exercise the API wiring.
     */
    ensurePublished?: (docId: string) => Promise<PublishNoteResult>;
    /** Nudge the sync session to reconnect before a retry (N94). */
    retrySync?: () => Promise<unknown>;
    onclose?: () => void;
  }

  let {
    docId,
    noteTitle = '',
    api,
    serverUrl = '',
    accessToken = '',
    now = () => Math.floor(Date.now() / 1_000),
    clipboard,
    ensurePublished,
    retrySync,
    onclose,
  }: Props = $props();

  let activeApi = $state<ShareApi | null>(null);
  let baseUrl = $state('');
  let connecting = $state(false);
  let connectError = $state<string | null>(null);

  let shares = $state<ShareSummary[]>([]);
  let loading = $state(false);
  let loadError = $state<string | null>(null);

  let permission = $state<SharePermission>('read');
  let ttlIndex = $state(1);
  let creating = $state(false);
  /** True while the note is being pushed to the server before sharing (N94). */
  let publishing = $state(false);
  /** Plain-language reason the note could not be synced; enables retry. */
  let publishBlocked = $state<string | null>(null);
  let createError = $state<string | null>(null);
  let created = $state<IssuedShare | null>(null);
  let copyNotice = $state<string | null>(null);

  let pendingRevoke = $state<string | null>(null);
  let rowBusy = $state<string | null>(null);
  let rowError = $state<string | null>(null);
  let clock = $state(0);

  const selectedTtl = $derived(SHARE_TTL_OPTIONS[ttlIndex]);
  const docShares = $derived(shares.filter((share) => share.doc_id === docId));
  const createdLink = $derived(created === null ? null : tryShareLink(baseUrl, created.token));

  function tryShareLink(url: string, token: string): string | null {
    try {
      return buildSnapshotLink(url, token);
    } catch {
      return null;
    }
  }

  function errorText(error: unknown): string {
    return describeShareError(error);
  }

  async function refresh(target: ShareApi | null = activeApi): Promise<void> {
    if (!target) return;
    loading = true;
    loadError = null;
    try {
      shares = await target.list();
      clock = now();
    } catch (error) {
      loadError = errorText(error);
    } finally {
      loading = false;
    }
  }

  async function connect(): Promise<void> {
    if (connecting) return;
    connecting = true;
    connectError = null;
    try {
      const next = createShareApi({ serverUrl: baseUrl, accessToken: () => accessToken });
      await refresh(next);
      activeApi = next;
      await generate();
    } catch (error) {
      connectError = errorText(error);
    } finally {
      connecting = false;
    }
  }

  async function generate(): Promise<void> {
    if (!activeApi || creating || publishing) return;
    if (tryShareLink(baseUrl, 'zs1.00000000000000000000000000000000.placeholder') === null) {
      createError = '服务器地址无效，请填写 ws:// 或 http:// 地址';
      return;
    }
    createError = null;
    copyNotice = null;
    publishBlocked = null;

    // N94: the server refuses a document it has never seen, so push this note's
    // full state first (waiting for delivery) and only then ask for a link.
    if (ensurePublished) {
      publishing = true;
      try {
        const result = await ensurePublished(docId);
        if (!result || result.outcome === 'not_synced') {
          publishBlocked =
            result && result.message.trim().length > 0
              ? result.message
              : NOTE_NOT_SYNCED_MESSAGE;
          return;
        }
      } catch (error) {
        publishBlocked = errorText(error) || NOTE_NOT_SYNCED_MESSAGE;
        return;
      } finally {
        publishing = false;
      }
    }

    creating = true;
    try {
      created = await activeApi.create({
        docId,
        permission,
        expiresInSecs: selectedTtl.seconds,
      });
      clock = now();
      await refresh();
    } catch (error) {
      createError = errorText(error);
    } finally {
      creating = false;
    }
  }

  /**
   * Retry a publishing failure: nudge the sync session to reconnect (when the
   * host wired one), then run the whole generate flow again. This is the
   * "retry entry" the offline hint points at.
   */
  async function retryPublish(): Promise<void> {
    if (publishing) return;
    if (retrySync) {
      try {
        await retrySync();
      } catch {
        // A failed nudge is not fatal; generate() reports the real state.
      }
    }
    await generate();
  }

  async function copyCreated(): Promise<void> {
    if (!created || createdLink === null) return;
    const board = clipboard ?? (globalThis.navigator?.clipboard as ClipboardLike | undefined);
    if (!board) {
      copyNotice = '当前环境不支持剪贴板，请手动选择链接复制';
      return;
    }
    try {
      await board.writeText(createdLink);
      copyNotice = '链接已复制';
    } catch (error) {
      copyNotice = `复制失败：${errorText(error)}`;
    }
  }

  async function applyUpdate(share: ShareSummary, update: ShareUpdate): Promise<boolean> {
    if (!activeApi) return false;
    rowBusy = share.share_id;
    rowError = null;
    try {
      const updated = await activeApi.update(share.share_id, update);
      shares = shares.map((row) => (row.share_id === updated.share_id ? updated : row));
      clock = now();
      return true;
    } catch (error) {
      rowError = errorText(error);
      return false;
    } finally {
      rowBusy = null;
    }
  }

  async function changePermission(share: ShareSummary, select: HTMLSelectElement): Promise<void> {
    const value = select.value;
    if (value !== 'read' && value !== 'write') return;
    if (value === share.permission) return;
    if (!(await applyUpdate(share, { permission: value }))) {
      select.value = share.permission;
    }
  }

  async function changeExpiry(share: ShareSummary, select: HTMLSelectElement): Promise<void> {
    const index = Number(select.value);
    select.value = '';
    if (!Number.isInteger(index) || index < 0 || index >= SHARE_TTL_OPTIONS.length) return;
    const option = SHARE_TTL_OPTIONS[index];
    await applyUpdate(
      share,
      option.seconds === null ? { neverExpires: true } : { expiresInSecs: option.seconds },
    );
  }

  async function revoke(share: ShareSummary): Promise<void> {
    if (!activeApi) return;
    rowBusy = share.share_id;
    rowError = null;
    try {
      await activeApi.revoke(share.share_id);
      pendingRevoke = null;
      await refresh();
    } catch (error) {
      rowError = errorText(error);
    } finally {
      rowBusy = null;
    }
  }

  onMount(() => {
    // Props seed the fields once; afterwards the panel owns its state.
    baseUrl = serverUrl;
    if (!api && accessToken) void connect();
    clock = now();
    if (api) {
      activeApi = api;
      void refresh(api);
    }
    const timer = setInterval(() => {
      clock = now();
    }, 30_000);
    return () => clearInterval(timer);
  });
</script>

<section class="share-panel" aria-label={noteTitle ? `分享「${noteTitle}」` : '分享笔记'}>
  <header class="share-head">
    <div>
      <h2>{noteTitle ? `分享「${noteTitle}」` : '分享这篇笔记'}</h2>
      <p class="share-sub">拿到链接的人无需登录即可访问；权限和有效期由服务器强制校验。</p>
    </div>
    {#if onclose}
      <button type="button" class="share-icon" aria-label="关闭分享面板" onclick={onclose}>×</button>
    {/if}
  </header>

  {#if !activeApi}
    <p class="share-hint" role="status">{connecting ? '正在连接分享服务…' : connectError || '请先在设置中登录账号，再分享笔记。'}</p>
  {:else}
    <p class="share-server">服务器：<code>{baseUrl}</code></p>

    <div class="share-create" role="group" aria-label="生成分享链接">
      <fieldset class="share-permissions">
        <legend>权限</legend>
        {#each SHARE_PERMISSIONS as option}
          <label class="share-radio">
            <input
              type="radio"
              name="share-permission"
              value={option}
              checked={permission === option}
              onchange={() => (permission = option)}
            />
            {permissionLabel(option)}
          </label>
        {/each}
      </fieldset>
      <p class="share-hint">{permissionHint(permission)}</p>

      <label class="share-field share-field-inline">
        <span>有效期</span>
        <select
          value={ttlIndex}
          disabled={creating}
          onchange={(event) => (ttlIndex = Number(event.currentTarget.value))}
        >
          {#each SHARE_TTL_OPTIONS as option, index}
            <option value={index}>{option.label}</option>
          {/each}
        </select>
      </label>

      <button
        type="button"
        class="share-primary"
        disabled={creating || publishing}
        onclick={() => void generate()}
      >
        {publishing ? '正在同步笔记…' : creating ? '生成中…' : '生成链接'}
      </button>
      {#if publishBlocked}
        <div class="share-publish-blocked" role="alert">
          <p class="share-error">{publishBlocked}</p>
          <button type="button" disabled={publishing} onclick={() => void retryPublish()}>
            重试
          </button>
        </div>
      {/if}
      {#if createError}<p class="share-error" role="alert">{createError}</p>{/if}

      {#if created}
        <div class="share-created">
          <p class="share-created-title">链接已生成，只显示这一次，请立即复制</p>
          <input
            class="share-link"
            type="text"
            readonly
            value={createdLink ?? '服务器地址无效'}
            aria-label="分享链接"
            onfocus={(event) => event.currentTarget.select()}
          />
          <p class="share-hint">把链接发给别人，对方在 Z-Notes 或浏览器中打开就能查看这篇笔记。</p>
          <div class="share-created-actions">
            <button type="button" disabled={createdLink === null} onclick={() => void copyCreated()}>
              复制链接
            </button>
            <span class="share-token">{maskToken(created.token)}</span>
          </div>
          {#if copyNotice}<p class="share-notice" aria-live="polite">{copyNotice}</p>{/if}
        </div>
      {/if}
    </div>

    <div class="share-manage">
      <h3>这篇笔记的链接</h3>
      {#if loading}<p class="share-hint">加载中…</p>{/if}
      {#if loadError}<p class="share-error" role="alert">{loadError}</p>{/if}
      {#if !loading && !loadError && docShares.length === 0}
        <p class="share-hint">还没有分享链接。</p>
      {/if}
      <ul class="share-list">
        {#each docShares as share (share.share_id)}
          <li class="share-row">
            <div class="share-row-main">
              <span class="share-badge" data-status={shareStatus(share, clock)}>
                {statusLabel(shareStatus(share, clock))}
              </span>
              <span class="share-row-permission">{permissionLabel(share.permission)}</span>
              <span class="share-hint">{formatExpiry(share.expires_at, clock)}</span>
              <span class="share-hint">创建于 {formatCreatedAt(share.created_at)}</span>
            </div>
            {#if shareStatus(share, clock) === 'active'}
              <div class="share-row-actions">
                <select
                  aria-label="修改权限"
                  value={share.permission}
                  disabled={rowBusy === share.share_id}
                  onchange={(event) => void changePermission(share, event.currentTarget)}
                >
                  {#each SHARE_PERMISSIONS as option}
                    <option value={option}>{permissionLabel(option)}</option>
                  {/each}
                </select>
                <select
                  aria-label="修改有效期"
                  value=""
                  disabled={rowBusy === share.share_id}
                  onchange={(event) => void changeExpiry(share, event.currentTarget)}
                >
                  <option value="">修改有效期…</option>
                  {#each SHARE_TTL_OPTIONS as option, index}
                    <option value={index}>{option.label}</option>
                  {/each}
                </select>
                {#if pendingRevoke === share.share_id}
                  <button
                    type="button"
                    class="share-danger"
                    disabled={rowBusy === share.share_id}
                    onclick={() => void revoke(share)}
                  >
                    确认撤销
                  </button>
                  <button type="button" onclick={() => (pendingRevoke = null)}>取消</button>
                {:else}
                  <button
                    type="button"
                    disabled={rowBusy === share.share_id}
                    onclick={() => (pendingRevoke = share.share_id)}
                  >
                    撤销
                  </button>
                {/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
      {#if rowError}<p class="share-error" role="alert">{rowError}</p>{/if}
    </div>
  {/if}
</section>

<style>
  .share-panel {
    display: flex;
    flex-direction: column;
    gap: var(--space-5);
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    padding: var(--space-5);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-card);
    background: var(--color-surface-raised);
    color: var(--color-text);
    font-family: var(--font-sans);
  }

  .share-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
  }

  .share-head h2 {
    margin: 0;
    font-size: 1rem;
    font-weight: 600;
  }

  .share-sub {
    margin: var(--space-1) 0 0;
    color: var(--color-text-muted);
    font-size: 0.8125rem;
    line-height: 1.5;
  }

  .share-icon {
    flex: none;
    width: 28px;
    height: 28px;
    border: 1px solid transparent;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text-muted);
    font-size: 1.125rem;
    line-height: 1;
    cursor: pointer;
  }

  .share-icon:hover {
    background: var(--bg-card-hover);
    color: var(--color-text);
  }

  .share-create,
  .share-manage {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }

  .share-server {
    margin: 0;
    color: var(--color-text-muted);
    font-size: 0.8125rem;
  }

  .share-server code {
    font-family: var(--font-mono);
  }

  .share-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    font-size: 0.8125rem;
  }

  .share-field-inline {
    flex-direction: row;
    align-items: center;
    gap: var(--space-2);
  }

  .share-field select,
  .share-row-actions select {
    min-height: var(--control-height-md);
    padding: 0 var(--space-2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font: inherit;
  }

  .share-field select:focus-visible,
  .share-row-actions select:focus-visible,
  .share-panel button:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .share-permissions {
    display: flex;
    gap: var(--space-4);
    margin: 0;
    padding: 0;
    border: 0;
  }

  .share-permissions legend {
    margin-bottom: var(--space-1);
    padding: 0;
    color: var(--color-text-muted);
    font-size: 0.8125rem;
  }

  .share-radio {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-size: 0.875rem;
  }

  .share-hint {
    margin: 0;
    color: var(--color-text-muted);
    font-size: 0.8125rem;
  }

  .share-panel button {
    min-height: var(--control-height-md);
    padding: 0 var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font: inherit;
    cursor: pointer;
  }

  .share-panel button:hover:not(:disabled) {
    background: var(--bg-card-hover);
  }

  .share-panel button:disabled {
    cursor: not-allowed;
    opacity: 0.6;
  }

  .share-primary {
    align-self: flex-start;
    border-color: var(--color-accent) !important;
    background: var(--color-accent) !important;
    color: var(--color-accent-contrast) !important;
    font-weight: 600;
  }

  .share-created {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3);
    border: 1px solid var(--color-border-strong);
    border-radius: var(--radius-control);
    background: var(--color-surface-muted);
  }

  .share-created-title {
    margin: 0;
    font-size: 0.8125rem;
    font-weight: 600;
  }

  .share-link {
    width: 100%;
    box-sizing: border-box;
    padding: var(--space-2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-family: var(--font-mono);
    font-size: 0.75rem;
  }

  .share-created-actions {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    flex-wrap: wrap;
  }

  .share-token {
    color: var(--color-text-muted);
    font-family: var(--font-mono);
    font-size: 0.75rem;
  }

  .share-notice {
    margin: 0;
    color: var(--color-success);
    font-size: 0.8125rem;
  }

  .share-error {
    margin: 0;
    color: var(--color-danger);
    font-size: 0.8125rem;
    line-height: 1.5;
  }

  .share-publish-blocked {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    align-items: flex-start;
    padding: var(--space-3);
    border: 1px solid var(--color-danger);
    border-radius: var(--radius-control);
    background: var(--color-surface-muted);
  }

  .share-manage h3 {
    margin: 0;
    font-size: 0.875rem;
    font-weight: 600;
  }

  .share-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .share-row {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
  }

  .share-row-main,
  .share-row-actions {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex-wrap: wrap;
  }

  .share-row-permission {
    font-size: 0.8125rem;
    font-weight: 600;
  }

  .share-badge {
    padding: 0 var(--space-2);
    border-radius: var(--radius-pill);
    background: var(--color-accent-soft);
    color: var(--color-accent);
    font-size: 0.75rem;
    line-height: 1.6;
  }

  .share-badge[data-status='expired'],
  .share-badge[data-status='revoked'] {
    background: var(--color-surface-muted);
    color: var(--color-text-muted);
  }

  .share-danger {
    border-color: var(--color-danger) !important;
    color: var(--color-danger) !important;
  }
</style>