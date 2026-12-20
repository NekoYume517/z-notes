import { showToast } from '../../components/toast';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { AccountInfoDto_Serialize as Account, DeviceDto_Serialize as Device, VaultSyncStateDto, VaultLiveStatusDto } from '../../ipc/bindings';
import { describeSettingsError as message, type SettingsApi } from './devicesApi';
import { deviceListState, deviceSubtitle, formatRelativeTime, platformLabel, revokeConfirmPrompt, REVOKE_ALL_PROMPT } from './settingsModel';
import SyncSettings from '../sync/SyncSettings';
import VaultSyncDialog from '../sync/VaultSyncDialog';
import { vaultSyncApi, describeVaultSyncError, type VaultSyncApi } from '../sync/vaultSync';
import {
  formatSyncedAt,
  formatVaultCounts,
  liveSyncStatusLabel,
  vaultNeedsFirstSync,
  vaultSyncDecision,
} from '../sync/vaultSyncModel';

interface Props {
  section: string;
  api: SettingsApi;
  accountRevision?: number;
  accountSyncError?: string | null;
  syncServerUrl?: string | null;
  /** Injectable vault-sync backend for tests. */
  vaultApi?: VaultSyncApi;
  /** Live channel status injected by the shell when already known. */
  liveStatus?: VaultLiveStatusDto | null;
  /** Called after a vault sync changed the local notes. */
  onvaultchanged?: (reason: string) => void;
  onaccountchange?: (signedIn: boolean) => Promise<void>;
}

type FirstSyncNotice = { tone: 'success' | 'error' | 'info' } | null;

export default function AccountSettings({
  section, api, accountRevision, accountSyncError, syncServerUrl, vaultApi = vaultSyncApi,
  liveStatus, onvaultchanged, onaccountchange,
}: Props) {
  const [account, setAccount] = useState<Account | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [deviceError, setDeviceError] = useState('');
  const [server, setServer] = useState<string>();
  const [target, setTarget] = useState<Device | 'all' | null>(null);
  // Whole-vault sync state for the signed-in account.
  const [syncState, setSyncState] = useState<VaultSyncStateDto | null>(null);
  const [syncError, setSyncError] = useState('');
  const [dialogStatus, setDialogStatus] = useState<VaultSyncStateDto | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [firstSyncBusy, setFirstSyncBusy] = useState('');
  const [live, setLive] = useState<VaultLiveStatusDto | null>(liveStatus ?? null);
  const generation = useRef(0);
  /** True while the login flow is comparing/syncing, so the background status refresh does not race it. */
  const firstSyncActive = useRef(false);
  /** Last time the poll asked the backend to restart a dead live worker (throttle). */
  const liveKick = useRef(0);
  const deviceState = deviceListState({ account, devices, loading, error: deviceError });

  async function refresh(current: Account, id: number) {
    setDeviceError('');
    if (!current?.signed_in || !current.server_url) {
      setDevices([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const rows = await api.listDevices();
      if (id === generation.current) setDevices(rows);
    } catch (reason) {
      if (id !== generation.current) return;
      setDeviceError(message(reason));
      try {
        const latest = await api.accountInfo();
        if (id !== generation.current) return;
        setAccount(latest);
        if (!latest.signed_in) await onaccountchange?.(false);
      } catch { /* Keep the original device error on transient failures. */ }
    } finally {
      if (id === generation.current) setLoading(false);
    }
  }

  /** Open the dialog again from the persistent settings entry. */
  async function beginFirstSync(current: Account, id: number): Promise<void> {
    const serverUrl = current.server_url;
    if (!serverUrl) return;
    firstSyncActive.current = true;
    setSyncError('');
    setLive(prev => prev ?? null);
    setFirstSyncBusy('正在检查服务器上的笔记…');
    try {
      let status: VaultSyncStateDto;
      try {
        status = await vaultApi.status(serverUrl);
      } catch (reason) {
        if (id !== generation.current) return;
        setSyncError('无法检查同步状态：' + describeVaultSyncError(reason));
        setFirstSyncBusy('');
        return;
      }
      if (id !== generation.current) return;
      setSyncState(status);
      if (!vaultNeedsFirstSync(status)) {
        setFirstSyncBusy('');
        // Returning account: reconnect the live channel right away.
        await startLive(serverUrl, id);
        return;
      }
      const decision = vaultSyncDecision(status);
      if (decision === 'upload_local') {
        setFirstSyncBusy('正在上传本地笔记…');
        try {
          const result = await vaultApi.upload(serverUrl);
          if (id !== generation.current) return;
          setFirstSyncBusy('');
          setSyncState(prev => prev ? { ...prev, already_synced: true, initialized: true, cloud_exists: true, cloud_version: result.version, cloud_counts: result.counts, last_synced_at: result.last_synced_at } : prev);
          showToast('已把本地笔记同步到服务器', 'success');
          await startLive(serverUrl, id);
        } catch (reason) {
          if (id !== generation.current) return;
          setFirstSyncBusy('');
          setSyncError('上传没有完成：' + describeVaultSyncError(reason) + '。你可以重试，或打开「同步设置…」重新选择。');
        }
        return;
      }
      if (decision === 'pull_cloud') {
        setFirstSyncBusy('正在下载服务器上的笔记…');
        try {
          const result = await vaultApi.pull(serverUrl);
          if (id !== generation.current) return;
          setFirstSyncBusy('');
          setSyncState(prev => prev ? { ...prev, already_synced: true, initialized: true, local_is_pristine: false, local_counts: result.counts, cloud_version: result.version, cloud_counts: result.counts, last_synced_at: result.last_synced_at } : prev);
          showToast('本地只有默认笔记，已用服务器上的笔记覆盖本地', 'success');
          onvaultchanged?.('pull');
          await startLive(serverUrl, id);
        } catch (reason) {
          if (id !== generation.current) return;
          setFirstSyncBusy('');
          setSyncError('下载没有完成：' + describeVaultSyncError(reason) + '。你可以重试，或打开「同步设置…」重新选择。');
        }
        return;
      }
      setFirstSyncBusy('');
      setDialogStatus(status);
      setDialogOpen(true);
    } finally {
      firstSyncActive.current = false;
      if (id === generation.current) setFirstSyncBusy('');
    }
  }

  /** Establish the live channel once the account is fully initialised. */
  async function startLive(serverUrl: string, _id?: number): Promise<void> {
    try {
      const status = await vaultApi.start(serverUrl);
      // Merge by phase rule: a late "connecting" reply never rolls back a
      // channel that already reported "connected" via the event stream.
      applyLive(status);
    } catch {
      /* The live channel reconnects on its own; the settings row shows offline. */
    }
  }

  useEffect(() => {
    const id = ++generation.current;
    void api.accountInfo().then(snapshot => {
      if (generation.current !== id) return;
      setAccount(snapshot);
      void refresh(snapshot, id);
    }).catch(reason => { if (generation.current === id) setError(message(reason)); });
    return () => { generation.current++; };
  }, [api, accountRevision]);

  // Refresh the vault-sync summary whenever the signed-in account changes.
  useEffect(() => {
    if (!account?.signed_in || !account.server_url) {
      setSyncState(null);
      setSyncError('');
      setDialogOpen(false);
      return;
    }
    const id = generation.current;
    let disposed = false;
    void vaultApi.status(account.server_url).then(status => {
      if (disposed || generation.current !== id || firstSyncActive.current) return;
      setSyncState(status);
    }).catch(reason => {
      if (disposed || generation.current !== id || firstSyncActive.current) return;
      setSyncError('无法检查同步状态：' + describeVaultSyncError(reason));
    });
    return () => { disposed = true; };
  }, [account?.signed_in, account?.server_url, accountRevision, vaultApi]);

  // Follow the live channel phase for the settings indicator.
  //
  // The phase reaches this component two ways: the shell's `liveStatus` prop
  // (driven by `vault:sync-status`) and a local `listen` + a light poll of
  // `vault_sync_live_status`. The merge rule protects against a late command
  // reply: `start()` answers with the phase captured when the command ran
  // ("connecting"), and that reply can resolve *after* the worker already
  // emitted "connected" — a stale "connecting" must never roll a connected
  // channel back. Any other real transition (connected → offline on stop /
  // disconnect) still applies.
  function applyLive(next: VaultLiveStatusDto | null | undefined): void {
    if (!next || typeof next.phase !== 'string') return;
    setLive(previous => {
      const sameServer = (previous?.server_url ?? next.server_url) === next.server_url
        || previous?.server_url == null
        || next.server_url == null;
      if (
        sameServer &&
        next.phase === 'connecting' &&
        (previous?.phase === 'connected' || previous?.phase === 'syncing')
      ) {
        return previous;
      }
      if (
        previous &&
        previous.phase === next.phase &&
        previous.connected === next.connected &&
        previous.last_error === next.last_error
      ) {
        return previous;
      }
      return next;
    });
  }
  useEffect(() => {
    if (liveStatus) applyLive(liveStatus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveStatus]);
  useEffect(() => {
    if (!account?.signed_in) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    void listen<VaultLiveStatusDto>('vault:sync-status', event => {
      if (disposed) return;
      applyLive(event.payload);
    }).then(unlisten => {
      if (disposed) unlisten();
      else stop = unlisten;
    }).catch(() => { /* no event bridge outside a Tauri webview */ });
    // Catch an event emitted before this listener existed (a fast connect right
    // after sign-in): poll the authoritative backend phase for a few moments.
    const poll = window.setInterval(() => {
      if (disposed) return;
      void vaultApi.liveStatus().then(status => {
        if (disposed) return;
        applyLive(status);
        // Self-heal a dead worker: a signed-in, already-synced account whose
        // live channel sits at `offline` (the worker exited or never started)
        // asks the backend to start it again, throttled so it cannot fight the
        // login / first-sync flow.
        const serverUrl = account?.server_url;
        const synced = !!syncState && (syncState.initialized || syncState.already_synced);
        if (
          status?.phase === 'offline' &&
          serverUrl &&
          synced &&
          !firstSyncActive.current &&
          !busy &&
          !dialogOpen &&
          Date.now() - liveKick.current >= 10_000
        ) {
          liveKick.current = Date.now();
          void startLive(serverUrl);
        }
      }).catch(() => { /* no backend outside a Tauri webview */ });
    }, 1500);
    return () => { disposed = true; window.clearInterval(poll); stop?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account?.signed_in, account?.server_url, syncState, busy, dialogOpen, vaultApi]);

  async function changeSession(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (busy) return;
    const id = ++generation.current;
    setBusy(true);
    setError('');
    setLoading(false);
    try {
      if (event) {
        const form = new FormData(event.currentTarget);
        const result = await api.login(String(form.get('server')).trim(), String(form.get('email')).trim(), String(form.get('password')));
        setAccount(result);
        setServer(result.server_url ?? undefined);
        await onaccountchange?.(true);
        if (generation.current === id) await refresh(result, id);
        // First-login sync: compare this vault with the account's cloud vault.
        if (generation.current === id) void beginFirstSync(result, id);
      } else {
        try { await onaccountchange?.(false); }
        finally {
          setAccount(await api.logout());
          setDevices([]);
          setSyncState(null);
          setDialogOpen(false);
          setSyncError('');
          void vaultApi.stop().catch(() => {});
        }
      }
    } catch (reason) {
      if (event) setError(message(reason));
      else showToast(message(reason), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!target || busy) return;
    const id = ++generation.current;
    setBusy(true);
    setError('');
    try {
      if (target === 'all') {
        const result = await api.revokeAllDevices();
        if (result.failed.length) showToast('有 ' + result.failed.length + ' 台设备未能退出，请稍后重试。', 'error');
      } else {
        await api.revokeDevice(target.device_id);
        setDevices(rows => rows.filter(row => row.device_id !== target.device_id));
        if (target.device_id !== account?.device_id) return;
      }
      const latest = await api.accountInfo();
      setAccount(latest);
      if (!latest.signed_in) await onaccountchange?.(false);
      if (id === generation.current) await refresh(latest, id);
    } catch (reason) {
      showToast(message(reason), 'error');
    } finally {
      setBusy(false);
      setTarget(null);
    }
  }

  /** Open the dialog again from the persistent settings entry. */
  async function openSyncDialog(): Promise<void> {
    const serverUrl = account?.server_url;
    if (!serverUrl) return;
    setSyncError('');
    try {
      const status = await vaultApi.status(serverUrl);
      setSyncState(status);
      setDialogStatus(status);
      setDialogOpen(true);
    } catch (reason) {
      setSyncError('无法检查同步状态：' + describeVaultSyncError(reason));
    }
  }

  function handleDialogDone(toast: string) {
    setDialogOpen(false);
    setDialogStatus(null);
    const serverUrl = account?.server_url;
    if (serverUrl) void startLive(serverUrl, generation.current);
    showToast(toast, 'success');
    onvaultchanged?.('dialog');
  }

  const liveLabel = live ?? (syncState ? { phase: syncState.live_phase, connected: syncState.live_connected } : null);
  const liveInfo = liveSyncStatusLabel(liveLabel);
  const syncSummary = syncState
    ? (syncState.initialized || syncState.already_synced
        ? `客户端与服务器已同步${syncState.last_synced_at ? '（上次同步 ' + (formatSyncedAt(syncState.last_synced_at) ?? '未知时间') + '）' : ''} · ${formatVaultCounts(syncState.local_counts)}`
        : `尚未完成首次同步 · 客户端 ${formatVaultCounts(syncState.local_counts)}${syncState.cloud_exists ? ' · 服务器 ' + formatVaultCounts(syncState.cloud_counts) : ''}`)
    : '读取中…';

  return <>
    {error && (section === 'account' || section === 'devices') && <p role="alert">{error}</p>}
    {syncError && section === 'account' && <p role="alert" data-testid="vault-sync-error">{syncError}</p>}
    {firstSyncBusy && section === 'account' && <p role="status" className="settings-sync-progress" data-testid="vault-sync-progress">{firstSyncBusy}</p>}
    <section hidden={section !== 'account'} aria-labelledby="settings-account">
      <h2 id="settings-account">账号与同步</h2>
      {accountSyncError && <p role="alert">{accountSyncError}</p>}
      {account?.signed_in ? <>
        <div className="settings-row">当前登录<strong data-testid="account-email">{account.email || '已登录'}</strong></div>
        <div className="settings-row">服务器<span>{account.server_url || '未设置'}</span></div>
        <div className="settings-row">本机设备<span>{account.device_name} · {platformLabel(account.platform)}</span></div>
        <div className="settings-row" data-testid="vault-sync-summary">
          <span>同步方式</span>
          <span>{syncSummary}</span>
        </div>
        <div className="settings-row" data-testid="vault-live-status" data-tone={liveInfo.tone}>
          <span>{liveInfo.label}</span>
          <button type="button" disabled={busy || firstSyncBusy !== '' || !account.server_url} onClick={() => void openSyncDialog()}>
            同步设置…
          </button>
        </div>
        {live?.last_error && (
          <small role="status" className="settings-live-error" data-testid="vault-live-error">{live.last_error}</small>
        )}
        <button className="settings-danger" disabled={busy || firstSyncBusy !== ''} onClick={() => void changeSession()}>退出登录</button>
      </> : <>
        <small>尚未登录。登录后可同步笔记和管理设备。</small>
        <form className="settings-form" onSubmit={changeSession}>
          <label>服务器地址<input name="server" type="url" autoComplete="off" placeholder="ws://127.0.0.1:8787"
            value={server ?? account?.server_url ?? syncServerUrl ?? ''} onChange={e => setServer(e.target.value)} disabled={busy} /></label>
          <label>邮箱<input name="email" type="email" required autoComplete="username" disabled={busy} /></label>
          <label>密码<input name="password" type="password" required autoComplete="current-password" disabled={busy} /></label>
          <button className="settings-primary" disabled={busy}>{busy ? '正在登录…' : '登录'}</button>
        </form>
      </>}
      {/* Legacy single-note `/sync` panel: only for the signed-out connect
          path. A signed-in account uses whole-vault sync above (the legacy
          commands are short-circuited once vault sync owns the account, so the
          old panel would always read "离线" and mislead the user). */}
      {section === 'account' && !account?.signed_in && (
        <SyncSettings accountName={null} compact />
      )}
    </section>
    <section hidden={section !== 'devices'} aria-labelledby="settings-devices">
      <div className="settings-row"><h2 id="settings-devices">设备</h2>
        <button disabled={busy || loading || !account?.signed_in} onClick={() => account && void refresh(account, ++generation.current)}>刷新</button>
      </div>
      {deviceState.kind === 'loading' && <small>正在读取设备列表…</small>}
      {deviceState.kind === 'signed-out' && <small>登录账号后，可在这里管理设备。</small>}
      {deviceState.kind === 'no-server' && <small>未设置服务器地址，无法读取设备列表。</small>}
      {deviceState.kind === 'error' && <>
        <p role="alert">{deviceState.message}</p>
        <button onClick={() => account && void refresh(account, ++generation.current)}>重试</button>
      </>}
      {deviceState.kind === 'ready' && (devices.length ? <>
        {devices.map(device => <div className="settings-row" key={device.device_id} data-testid="device-row" data-device-id={device.device_id}>
          <div><strong>{device.name || '未命名设备'}</strong>
            <small>{deviceSubtitle(device)} · 首次登录 {formatRelativeTime(device.created_at) ?? '未知'}</small>
          </div>
          {device.current ? <span>当前设备</span> :
            <button disabled={busy} onClick={() => setTarget(device)}>退出该设备</button>}
        </div>)}
        <button className="settings-danger" disabled={busy} onClick={() => setTarget('all')}>退出所有设备</button>
      </> : <small>暂无设备。</small>)}
    </section>
    {target && <dialog ref={node => { if (node && !node.open) node.showModal?.(); }}
      role="alertdialog" aria-labelledby="settings-confirm-title" onCancel={event => {
        if (busy) event.preventDefault();
        else setTarget(null);
      }}>
      <h2 id="settings-confirm-title">{target === 'all' ? '退出所有设备' : '让这台设备退出登录'}</h2>
      <p>{target === 'all' ? REVOKE_ALL_PROMPT : revokeConfirmPrompt(target)}</p>
      <div className="settings-actions">
        <button disabled={busy} onClick={() => setTarget(null)}>取消</button>
        <button className="settings-danger" disabled={busy} onClick={() => void revoke()}>确认退出</button>
      </div>
    </dialog>}
    {dialogOpen && dialogStatus && account?.server_url && (
      <VaultSyncDialog
        serverUrl={account.server_url}
        status={dialogStatus}
        api={vaultApi}
        ondone={handleDialogDone}
        onclose={(completed) => {
          setDialogOpen(false);
          setDialogStatus(null);
          if (!completed) {
            showToast('已取消首次同步，登录状态保持不变；之后可以在设置里重新同步。', 'info');
          }
        }}
      />
    )}
  </>;
}

export type { FirstSyncNotice };
