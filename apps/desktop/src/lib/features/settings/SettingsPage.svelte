<script lang="ts">
  /**
   * Settings page (N71): account, devices, storage, editing and about.
   */
  import { onMount } from 'svelte';

  import type {
    AccountInfoDto_Serialize,
    AppInfoDto_Serialize,
    AttachmentUsageDto,
    DeviceDto_Serialize,
  } from '../../ipc/bindings';
  import type { SettingsStore } from '../../stores/settings.svelte';
  import {
    AUTOSAVE_DELAY_MAX_MS,
    AUTOSAVE_DELAY_MIN_MS,
    AUTOSAVE_DELAY_STEP_MS,
    SNAPSHOT_MAX_MS,
    SNAPSHOT_MIN_MS,
    SNAPSHOT_STEP_MS,
  } from '../../stores/settings.svelte';
  import { formatSize } from '../attachments/manager';
  import { describeSettingsError, settingsApi, type SettingsApi } from './devicesApi';
  import {
    REVOKE_ALL_PROMPT,
    deviceListState,
    deviceSubtitle,
    formatBuildTime,
    formatDurationMs,
    formatRelativeTime,
    platformLabel,
    revokeConfirmPrompt,
  } from './settingsModel';

  interface Props {
    settings: SettingsStore;
    api?: SettingsApi;
    vaultPath?: string;
    dbPath?: string | null;
    syncServerUrl?: string | null;
    onclose?: () => void;
    onaccountchange?: (signedIn: boolean) => Promise<void>;
    accountRevision?: number;
  }

  let {
    settings,
    api = settingsApi,
    vaultPath = '',
    dbPath = null,
    syncServerUrl = null,
    onclose,
    onaccountchange,
    accountRevision = 0,
  }: Props = $props();

  let account = $state<AccountInfoDto_Serialize | null>(null);
  let accountError = $state<string | null>(null);
  let accountBusy = $state(false);

  let devices = $state<DeviceDto_Serialize[] | null>(null);
  let devicesError = $state<string | null>(null);
  let devicesLoading = $state(false);

  let usage = $state<AttachmentUsageDto | null>(null);
  let usageError = $state<string | null>(null);
  let usageLoading = $state(false);

  let info = $state<AppInfoDto_Serialize | null>(null);
  let infoError = $state<string | null>(null);

  let loginServer = $state('');
  let loginEmail = $state('');
  let loginPassword = $state('');
  let loginError = $state<string | null>(null);

  let confirm = $state<{ kind: 'device' | 'all'; device?: DeviceDto_Serialize } | null>(null);
  /** The confirmation dialog element, focused as soon as it opens. */
  let confirmDialog = $state<HTMLDivElement | null>(null);
  let actionError = $state<string | null>(null);
  let actionBusy = $state(false);
  let openedFolder = $state(false);

  const deviceState = $derived(
    deviceListState({
      loading: devicesLoading,
      account,
      error: devicesError,
      devices,
    }),
  );

  // Move keyboard focus into the confirmation dialog when it opens, so its
  // Escape handler receives the key even though the page kept focus before.
  $effect(() => {
    if (confirm && confirmDialog && !confirmDialog.contains(document.activeElement)) {
      confirmDialog.focus();
    }
  });

  $effect(() => {
    if (accountRevision > 0) void loadAccount();
  });

  // Prefill the server field from the connected sync session, without
  // overwriting something the user already typed.
  $effect(() => {
    if (syncServerUrl && !loginServer) loginServer = syncServerUrl;
  });

  function errorMessage(error: unknown): string {
    return describeSettingsError(error);
  }

  async function loadAccount(): Promise<void> {
    try {
      account = await api.accountInfo();
      accountError = null;
      if (account.server_url && !loginServer) loginServer = account.server_url;
      else if (syncServerUrl && !loginServer) loginServer = syncServerUrl;
    } catch (error) {
      accountError = errorMessage(error);
    }
  }

  async function loadDevices(): Promise<void> {
    if (!account || !account.signed_in) {
      devices = null;
      devicesError = null;
      return;
    }
    if (!account.server_url) {
      devices = null;
      devicesError = null;
      return;
    }
    devicesLoading = true;
    devicesError = null;
    try {
      devices = await api.listDevices();
    } catch (error) {
      devices = null;
      devicesError = errorMessage(error);
      // A definitive 401 (for example this device was kicked elsewhere) clears
      // the backend session. Re-read the local snapshot so the account section
      // shows the signed-out state instead of stale signed-in data; transient
      // failures leave the account as it was.
      try {
        account = await api.accountInfo();
        if (!account.signed_in) await onaccountchange?.(false);
      } catch {
        // Keep the previous snapshot; the device error is already shown.
      }
    } finally {
      devicesLoading = false;
    }
  }

  async function loadUsage(): Promise<void> {
    if (!dbPath) {
      usage = null;
      usageError = null;
      return;
    }
    usageLoading = true;
    usageError = null;
    try {
      usage = await api.attachmentUsage(dbPath);
    } catch (error) {
      usage = null;
      usageError = errorMessage(error);
    } finally {
      usageLoading = false;
    }
  }

  async function loadInfo(): Promise<void> {
    try {
      info = await api.appInfo();
      infoError = null;
    } catch (error) {
      infoError = errorMessage(error);
    }
  }

  async function refreshDevices(): Promise<void> {
    await loadDevices();
  }

  async function login(): Promise<void> {
    if (accountBusy) return;
    loginError = null;
    accountBusy = true;
    try {
      account = await api.login(loginServer.trim(), loginEmail.trim(), loginPassword);
      loginPassword = '';
      if (account.server_url) loginServer = account.server_url;
      await onaccountchange?.(true);
      await loadDevices();
    } catch (error) {
      loginError = errorMessage(error);
    } finally {
      accountBusy = false;
    }
  }

  async function logout(): Promise<void> {
    if (accountBusy) return;
    accountBusy = true;
    accountError = null;
    try {
      try {
        await onaccountchange?.(false);
      } finally {
        account = await api.logout();
      }
      devices = null;
      devicesError = null;
      loginPassword = '';
    } catch (error) {
      accountError = errorMessage(error);
    } finally {
      accountBusy = false;
    }
  }

  function askRevoke(device: DeviceDto_Serialize): void {
    actionError = null;
    confirm = { kind: 'device', device };
  }

  function askRevokeAll(): void {
    actionError = null;
    confirm = { kind: 'all' };
  }

  function closeConfirm(): void {
    confirm = null;
  }

  async function confirmAction(): Promise<void> {
    if (!confirm || actionBusy) return;
    actionBusy = true;
    actionError = null;
    try {
      if (confirm.kind === 'device' && confirm.device) {
        const target = confirm.device;
        await api.revokeDevice(target.device_id);
        // Reflect success immediately: the row disappears before any refresh.
        if (devices) {
          devices = devices.filter((row) => row.device_id !== target.device_id);
        }
        if (account && account.device_id === target.device_id) {
          account = await api.accountInfo();
          await onaccountchange?.(false);
          devices = null;
        }
        confirm = null;
      } else {
        const result = await api.revokeAllDevices();
        if (result.failed.length === 0) {
          devices = [];
          account = await api.accountInfo();
          if (!account.signed_in) await onaccountchange?.(false);
        } else {
          await loadDevices();
          actionError =
            '有 ' + result.failed.length + ' 台设备未能退出，请稍后重试。';
        }
        confirm = null;
      }
    } catch (error) {
      actionError = errorMessage(error);
      confirm = null;
    } finally {
      actionBusy = false;
    }
  }

  async function openFolder(): Promise<void> {
    openedFolder = false;
    actionError = null;
    try {
      await api.openVaultFolder(vaultPath);
      openedFolder = true;
    } catch (error) {
      actionError = errorMessage(error);
    }
  }

  onMount(() => {
    void (async () => {
      await loadAccount();
      await loadDevices();
      await loadUsage();
      await loadInfo();
    })();
  });
</script>

<div class="settings-page" data-testid="settings-page">
  <header class="settings-heading">
    <div>
      <h1>设置</h1>
      <p>账号、设备与编辑偏好都保存在本机，账号数据由服务器提供。</p>
    </div>
    {#if onclose}
      <button type="button" class="settings-secondary" onclick={onclose}>返回笔记</button>
    {/if}
  </header>

  {#if actionError}
    <p class="settings-alert" role="alert">{actionError}</p>
  {/if}

  <section class="settings-section" aria-labelledby="settings-account">
    <h2 id="settings-account">账号</h2>
    {#if accountError}
      <p class="settings-alert" role="alert">{accountError}</p>
    {/if}
    {#if account?.signed_in}
      <div class="settings-rows">
        <div class="settings-row">
          <span class="settings-label">当前登录</span>
          <span class="settings-value" data-testid="account-email">
            {account.email ?? '已登录（邮箱未知）'}
          </span>
        </div>
        <div class="settings-row">
          <span class="settings-label">服务器</span>
          <span class="settings-value">{account.server_url ?? '未设置'}</span>
        </div>
        <div class="settings-row">
          <span class="settings-label">本机设备</span>
          <span class="settings-value">
            {account.device_name} · {platformLabel(account.platform)}
          </span>
        </div>
      </div>
      <button
        type="button"
        class="settings-danger"
        disabled={accountBusy}
        onclick={() => void logout()}
      >
        {accountBusy ? '正在退出…' : '退出登录'}
      </button>
    {:else}
      <p class="settings-hint">尚未登录。登录后可查看邮箱并管理已登录设备。</p>
      <div class="settings-form">
        <label class="settings-field">
          <span>服务器地址</span>
          <input
            type="url"
            bind:value={loginServer}
            placeholder="ws://127.0.0.1:8787"
            autocomplete="off"
            spellcheck="false"
            disabled={accountBusy}
          />
        </label>
        <label class="settings-field">
          <span>邮箱</span>
          <input
            type="email"
            bind:value={loginEmail}
            autocomplete="username"
            spellcheck="false"
            disabled={accountBusy}
          />
        </label>
        <label class="settings-field">
          <span>密码</span>
          <input
            type="password"
            bind:value={loginPassword}
            autocomplete="current-password"
            disabled={accountBusy}
          />
        </label>
        {#if loginError}
          <p class="settings-alert" role="alert">{loginError}</p>
        {/if}
        <button
          type="button"
          class="settings-primary"
          disabled={accountBusy}
          onclick={() => void login()}
        >
          {accountBusy ? '正在登录…' : '登录'}
        </button>
      </div>
    {/if}
  </section>

  <section class="settings-section" aria-labelledby="settings-devices">
    <div class="settings-section-head">
      <h2 id="settings-devices">设备</h2>
      <button
        type="button"
        class="settings-secondary"
        disabled={devicesLoading || !account?.signed_in}
        onclick={() => void refreshDevices()}
      >
        {devicesLoading ? '刷新中…' : '刷新'}
      </button>
    </div>

    {#if deviceState.kind === 'loading'}
      <p class="settings-hint" role="status">正在读取设备列表…</p>
    {:else if deviceState.kind === 'signed-out'}
      <p class="settings-hint">登录账号后，这里会显示该账号登录过的设备。</p>
    {:else if deviceState.kind === 'no-server'}
      <p class="settings-hint">已登录账号，但还没有服务器地址，无法读取设备列表。</p>
    {:else if deviceState.kind === 'error'}
      <p class="settings-alert" role="alert">无法连接服务器：{deviceState.message}</p>
      <button type="button" class="settings-secondary" onclick={() => void refreshDevices()}>
        重试
      </button>
    {:else if deviceState.devices.length === 0}
      <p class="settings-hint">服务器返回的设备列表为空。</p>
    {:else}
      <ul class="device-list">
        {#each deviceState.devices as device (device.device_id)}
          <li class="device-row" data-testid="device-row" data-device-id={device.device_id}>
            <div class="device-main">
              <div class="device-name">
                {device.name || '未命名设备'}
                {#if device.current}
                  <span class="device-badge">当前设备</span>
                {/if}
              </div>
              <div class="device-meta">{deviceSubtitle(device)}</div>
              <div class="device-meta">
                首次登录 {formatRelativeTime(device.created_at) ?? '未知'}
              </div>
            </div>
            {#if !device.current}
              <button
                type="button"
                class="settings-secondary"
                disabled={actionBusy}
                onclick={() => askRevoke(device)}
              >
                退出该设备
              </button>
            {/if}
          </li>
        {/each}
      </ul>
      <button
        type="button"
        class="settings-danger"
        disabled={actionBusy}
        onclick={askRevokeAll}
      >
        退出所有设备
      </button>
    {/if}
  </section>

  <section class="settings-section" aria-labelledby="settings-storage">
    <h2 id="settings-storage">存储</h2>
    <div class="settings-rows">
      <div class="settings-row">
        <span class="settings-label">笔记库位置</span>
        <span class="settings-value settings-path">{vaultPath || '尚未打开笔记库'}</span>
      </div>
      <div class="settings-row">
        <span class="settings-label">附件占用</span>
        <span class="settings-value" data-testid="attachment-usage">
          {#if usageLoading}
            读取中…
          {:else if usageError}
            无法读取：{usageError}
          {:else if usage}
            {formatSize(usage.total_bytes)} · {usage.total_count} 个附件
          {:else}
            暂无数据
          {/if}
        </span>
      </div>
    </div>
    <div class="settings-actions">
      <button
        type="button"
        class="settings-secondary"
        disabled={!vaultPath}
        onclick={() => void openFolder()}
      >
        打开库文件夹
      </button>
      {#if openedFolder}
        <span class="settings-hint" role="status">已交给系统打开。</span>
      {/if}
    </div>
  </section>

  <section class="settings-section" aria-labelledby="settings-editing">
    <h2 id="settings-editing">编辑</h2>
    <label class="settings-slider">
      <span class="settings-slider-head">
        <span>自动保存延迟</span>
        <span class="settings-value">{formatDurationMs(settings.autosaveDelayMs)}</span>
      </span>
      <input
        type="range"
        min={AUTOSAVE_DELAY_MIN_MS}
        max={AUTOSAVE_DELAY_MAX_MS}
        step={AUTOSAVE_DELAY_STEP_MS}
        value={settings.autosaveDelayMs}
        oninput={(event) => settings.setAutosaveDelay(Number(event.currentTarget.value))}
        aria-label="自动保存延迟"
      />
      <span class="settings-hint">
        停止输入后多久保存一次，范围 200–5000 毫秒，默认 500。
      </span>
    </label>
    <label class="settings-slider">
      <span class="settings-slider-head">
        <span>崩溃快照间隔</span>
        <span class="settings-value">{formatDurationMs(settings.snapshotIntervalMs)}</span>
      </span>
      <input
        type="range"
        min={SNAPSHOT_MIN_MS}
        max={SNAPSHOT_MAX_MS}
        step={SNAPSHOT_STEP_MS}
        value={settings.snapshotIntervalMs}
        oninput={(event) => settings.setSnapshotInterval(Number(event.currentTarget.value))}
        aria-label="崩溃快照间隔"
      />
      <span class="settings-hint">
        编辑未保存时写保护快照的间隔，范围 1–60 秒，默认 5 秒。
      </span>
    </label>
    <p class="settings-hint">修改立即生效，并保存在本机，重启后保留。</p>
  </section>

  <section class="settings-section" aria-labelledby="settings-about">
    <h2 id="settings-about">关于</h2>
    {#if infoError}
      <p class="settings-alert" role="alert">{infoError}</p>
    {/if}
    <div class="settings-rows">
      <div class="settings-row">
        <span class="settings-label">版本</span>
        <span class="settings-value" data-testid="app-version">{info?.version ?? '—'}</span>
      </div>
      <div class="settings-row">
        <span class="settings-label">构建时间</span>
        <span class="settings-value" data-testid="build-time">
          {formatBuildTime(info?.build_time)}
        </span>
      </div>
    </div>
  </section>
</div>

{#if confirm}
  <div class="settings-dialog-layer" role="presentation">
    <div class="settings-dialog-scrim" aria-hidden="true"></div>
    <div
      class="settings-dialog"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="settings-confirm-title"
      tabindex="-1"
      bind:this={confirmDialog}
      onkeydown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          closeConfirm();
        }
      }}
    >
      <h2 id="settings-confirm-title">
        {confirm.kind === 'all' ? '退出所有设备' : '让这台设备退出登录'}
      </h2>
      <p>
        {confirm.kind === 'all' || !confirm.device
          ? REVOKE_ALL_PROMPT
          : revokeConfirmPrompt(confirm.device)}
      </p>
      <div class="settings-dialog-actions">
        <button
          type="button"
          class="settings-danger"
          disabled={actionBusy}
          onclick={() => void confirmAction()}
        >
          {actionBusy ? '正在退出…' : '确认退出'}
        </button>
        <button type="button" class="settings-secondary" onclick={closeConfirm}>取消</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .settings-page {
    height: 100%;
    overflow: auto;
    padding: var(--space-5) var(--writing-gutter);
    display: flex;
    flex-direction: column;
    gap: var(--space-5);
    color: var(--text);
    background: var(--bg);
  }

  .settings-heading {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
  }

  .settings-heading h1 {
    margin: 0 0 var(--space-1);
    font-size: var(--text-xl);
  }

  .settings-heading p,
  .settings-hint {
    margin: 0;
    color: var(--text-muted);
    font-size: var(--text-sm);
    line-height: 1.5;
  }

  .settings-section {
    width: min(100%, 800px);
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: var(--space-4);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }

  .settings-section h2 {
    margin: 0;
    font-size: var(--text-lg);
  }

  .settings-section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .settings-rows {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .settings-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-3);
    padding-bottom: var(--space-2);
    border-bottom: 1px solid var(--border);
  }

  .settings-row:last-child {
    border-bottom: 0;
    padding-bottom: 0;
  }

  .settings-label {
    color: var(--text-muted);
    font-size: var(--text-sm);
    flex: none;
  }

  .settings-value {
    color: var(--text);
    font-size: var(--text-md);
    text-align: right;
    overflow-wrap: anywhere;
  }

  .settings-path {
    font-family: var(--font-mono, monospace);
    font-size: var(--text-sm);
  }

  .settings-form {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    max-width: 420px;
  }

  .settings-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    font-size: var(--text-sm);
    color: var(--text-muted);
  }

  .settings-field input {
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    padding: var(--space-2);
    font: inherit;
  }

  .settings-field input:focus-visible {
    outline: 2px solid var(--color-focus-ring);
    outline-offset: 1px;
  }

  .settings-primary,
  .settings-secondary,
  .settings-danger {
    font: inherit;
    font-size: var(--text-sm);
    border-radius: 6px;
    padding: var(--space-2) var(--space-3);
    cursor: pointer;
    border: 1px solid var(--border-strong);
    background: var(--bg-card-hover);
    color: var(--text);
  }

  .settings-primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #ffffff;
  }

  .settings-danger {
    color: var(--color-danger);
    border-color: var(--color-danger);
    align-self: flex-start;
  }

  .settings-primary:disabled,
  .settings-secondary:disabled,
  .settings-danger:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .settings-alert {
    margin: 0;
    color: var(--color-danger);
    font-size: var(--text-sm);
    line-height: 1.5;
  }

  .settings-actions {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }

  .device-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .device-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg);
  }

  .device-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .device-name {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-md);
    font-weight: 600;
  }

  .device-badge {
    font-size: var(--text-xs);
    font-weight: 500;
    padding: 1px 6px;
    border-radius: 999px;
    color: var(--accent);
    background: var(--accent-soft);
  }

  .device-meta {
    color: var(--text-muted);
    font-size: var(--text-sm);
  }

  .settings-slider {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .settings-slider-head {
    display: flex;
    justify-content: space-between;
    gap: var(--space-3);
    font-size: var(--text-md);
  }

  .settings-slider input[type='range'] {
    width: 100%;
    accent-color: var(--accent);
  }

  .settings-dialog-layer {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: grid;
    place-items: center;
  }

  .settings-dialog-scrim {
    position: absolute;
    inset: 0;
    background: rgb(0 0 0 / 45%);
  }

  .settings-dialog {
    position: relative;
    width: min(420px, calc(100vw - 48px));
    background: var(--bg-card);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-card);
    padding: var(--space-4);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    box-shadow: var(--shadow-lg, 0 18px 48px rgb(0 0 0 / 35%));
  }

  .settings-dialog h2 {
    margin: 0;
    font-size: var(--text-lg);
  }

  .settings-dialog p {
    margin: 0;
    color: var(--text-muted);
    font-size: var(--text-sm);
    line-height: 1.5;
  }

  .settings-dialog-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-2);
  }
</style>

