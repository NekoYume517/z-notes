import { showToast } from '../../components/toast';
import { useEffect, useRef, useState } from 'react';
import type {
  AccountInfoDto_Serialize as Account,
  DeviceDto_Serialize as Device,
  VaultLiveStatusDto,
} from '../../ipc/bindings';
import { describeSettingsError as message, type SettingsApi } from './devicesApi';
import { deviceListState, deviceSubtitle, formatRelativeTime, platformLabel, revokeConfirmPrompt, REVOKE_ALL_PROMPT } from './settingsModel';
import SyncSettings from '../sync/SyncSettings';
import VaultSyncDialog from '../sync/VaultSyncDialog';
import { vaultSyncApi, type VaultSyncApi } from '../sync/vaultSync';
import { useVaultSyncSession } from '../sync/useVaultSyncSession';
import BrowserLoginPanel from '../onboarding/BrowserLoginPanel';
import { clearLoginGateOffline } from '../onboarding/loginGateState';
import './AccountSettings.css';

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
  /** Export the whole vault (wired to the shell's existing export flow). */
  onexportlibrary?: () => void;
  /** Import into the default folder (wired to the shell's import flow). */
  onimportlibrary?: () => void;
  /** Test override for the browser-login polling interval (ms). */
  browserPollIntervalMs?: number;
}

type FirstSyncNotice = { tone: 'success' | 'error' | 'info' } | null;

export default function AccountSettings({
  section, api, accountRevision, accountSyncError, vaultApi = vaultSyncApi,
  liveStatus, onvaultchanged, onaccountchange, onexportlibrary, onimportlibrary,
  browserPollIntervalMs,
}: Props) {
  const [account, setAccount] = useState<Account | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [deviceError, setDeviceError] = useState('');
  const [target, setTarget] = useState<Device | 'all' | null>(null);
  const generation = useRef(0);
  const deviceState = deviceListState({ account, devices, loading, error: deviceError });
  const sync = useVaultSyncSession({
    account,
    accountRevision,
    vaultApi,
    liveStatus,
    onvaultchanged,
    busy,
  });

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

  useEffect(() => {
    const id = ++generation.current;
    void api.accountInfo().then(snapshot => {
      if (generation.current !== id) return;
      setAccount(snapshot);
      void refresh(snapshot, id);
    }).catch(reason => { if (generation.current === id) setError(message(reason)); });
    return () => { generation.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, accountRevision]);

  /** Browser authorization approved: mirror the settings login flow. */
  async function handleBrowserLogin(result: Account) {
    const id = ++generation.current;
    setAccount(result);
    setError('');
    clearLoginGateOffline();
    // Start both synchronously so the first-sync guard is set before the
    // account effect could fire a second status request.
    const changePromise = onaccountchange ? onaccountchange(true) : Promise.resolve();
    const outcomePromise = sync.beginFirstSync(result);
    try {
      await changePromise;
    } catch (reason) {
      setError(message(reason));
    }
    if (generation.current !== id) return;
    await refresh(result, id);
    void outcomePromise;
  }

  async function signOut() {
    if (busy) return;
    ++generation.current;
    setBusy(true);
    setError('');
    setLoading(false);
    try {
      try {
        await onaccountchange?.(false);
      } finally {
        setAccount(await api.logout());
        setDevices([]);
        sync.reset();
        void vaultApi.stop().catch(() => {});
      }
    } catch (reason) {
      showToast(message(reason), 'error');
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
      if (!latest.signed_in) {
        sync.reset();
        void vaultApi.stop().catch(() => {});
        await onaccountchange?.(false);
      }
      if (id === generation.current) await refresh(latest, id);
    } catch (reason) {
      showToast(message(reason), 'error');
    } finally {
      setBusy(false);
      setTarget(null);
    }
  }

  const live = sync.live;
  const liveInfo = sync.liveInfo;
  const syncSummary = sync.syncSummary;
  const firstSyncBusy = sync.firstSyncBusy;
  const avatarLetter = (account?.email ?? '').trim().charAt(0).toUpperCase() || 'Z';
  const platform = platformLabel(account?.platform);

  return <>
    {error && (section === 'account' || section === 'devices') && <p role="alert">{error}</p>}
    {sync.syncError && section === 'account' && <p role="alert" data-testid="vault-sync-error">{sync.syncError}</p>}
    {firstSyncBusy && section === 'account' && <p role="status" className="settings-sync-progress" data-testid="vault-sync-progress">{firstSyncBusy}</p>}
    <section hidden={section !== 'account'} aria-labelledby="settings-account" className="account-settings">
      <div className="account-heading">
        <h2 id="settings-account">我的</h2>
        <p className="account-subtitle">管理个人资料与工作区数据。</p>
      </div>
      {accountSyncError && <p role="alert">{accountSyncError}</p>}
      {account?.signed_in ? <>
        <div className="account-profile-card">
          <div className="account-avatar" aria-hidden="true">{avatarLetter}</div>
          <div className="account-profile-main">
            <strong className="account-email" data-testid="account-email">{account.email || '已登录'}</strong>
            <span className="account-status">
              已登录{account.device_name ? ' · ' + account.device_name : ''}{platform ? ' · ' + platform : ''}
            </span>
            <span className="account-server">
              <span className="account-server-tag">同步服务器</span>
              {account.server_url || '未设置'}
            </span>
          </div>
          <button
            type="button"
            className="account-card-button"
            disabled={busy || firstSyncBusy !== '' || !account.server_url}
            onClick={() => void sync.openSyncDialog()}
          >
            同步设置…
          </button>
        </div>

        <div className="account-card">
          <h3>数据与连接</h3>
          <p className="account-card-desc">
            当前连接：{account.server_url || '未设置'}。笔记会在本机与服务器之间实时同步；退出账号后仍可离线使用。
          </p>
          <div className="account-rows">
            <div className="account-row">
              <div className="account-row-main">
                <strong>同步方式</strong>
                <span data-testid="vault-sync-summary">{syncSummary}</span>
                <small>查看服务器与本机的笔记差异，选择合并或覆盖同步。</small>
              </div>
              <button
                type="button"
                className="account-row-button"
                disabled={busy || firstSyncBusy !== '' || !account.server_url}
                onClick={() => void sync.openSyncDialog()}
              >
                同步设置…
              </button>
            </div>
            <div className="account-row" data-testid="vault-live-status" data-tone={liveInfo.tone}>
              <div className="account-row-main">
                <strong>实时同步</strong>
                <span>{liveInfo.label}</span>
                {live?.last_error && (
                  <small role="status" className="settings-live-error" data-testid="vault-live-error">{live.last_error}</small>
                )}
              </div>
            </div>
            <div className="account-row">
              <div className="account-row-main">
                <strong>离线使用</strong>
                <small>退出账号后笔记只保存在这台电脑，不再与服务器同步；本地笔记不会删除。</small>
              </div>
              <button
                type="button"
                className="account-row-button account-danger"
                disabled={busy || firstSyncBusy !== ''}
                onClick={() => void signOut()}
              >
                退出登录
              </button>
            </div>
            <div className="account-row">
              <div className="account-row-main">
                <strong>导出与导入数据包</strong>
                <small>导出整个笔记库为文件夹或 Markdown，或用备份恢复。</small>
              </div>
              <div className="account-row-actions">
                <button
                  type="button"
                  className="account-row-button"
                  data-testid="account-export"
                  disabled={!onexportlibrary}
                  onClick={() => onexportlibrary?.()}
                >
                  导出
                </button>
                <button
                  type="button"
                  className="account-row-button"
                  data-testid="account-import"
                  disabled={!onimportlibrary}
                  onClick={() => onimportlibrary?.()}
                >
                  导入
                </button>
              </div>
            </div>
          </div>
        </div>
      </> : <>
        <p className="account-signed-out-note">尚未登录。登录后可同步笔记、管理设备；也可以继续离线使用。</p>
        <div className="account-login-card">
          <BrowserLoginPanel
            api={api}
            headingLevel={2}
            eyebrow="你的笔记工作区"
            title="登录 Z-Notes"
            subtitle="在浏览器中完成登录并确认授权，完成后会自动回到这里。登录后笔记会在桌面端与浏览器之间实时同步。"
            onSuccess={result => {
              void handleBrowserLogin(result);
            }}
            pollIntervalMs={browserPollIntervalMs}
          />
        </div>
        {/* Legacy single-note `/sync` panel: only for the signed-out connect
            path. A signed-in account uses whole-vault sync above (the legacy
            commands are short-circuited once vault sync owns the account, so the
            old panel would always read "离线" and mislead the user). */}
        {section === 'account' && (
          <SyncSettings accountName={null} compact />
        )}
      </>}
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
    {sync.dialogOpen && sync.dialogStatus && account?.server_url && (
      <VaultSyncDialog
        serverUrl={account.server_url}
        status={sync.dialogStatus}
        api={vaultApi}
        ondone={sync.handleDialogDone}
        onclose={sync.closeDialog}
      />
    )}
  </>;
}

export type { FirstSyncNotice };
