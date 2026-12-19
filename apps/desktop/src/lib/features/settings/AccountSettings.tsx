import { showToast } from '../../components/toast';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AccountInfoDto_Serialize as Account, DeviceDto_Serialize as Device } from '../../ipc/bindings';
import { describeSettingsError as message, type SettingsApi } from './devicesApi';
import { deviceListState, deviceSubtitle, formatRelativeTime, platformLabel, revokeConfirmPrompt, REVOKE_ALL_PROMPT } from './settingsModel';
import SyncSettings from '../sync/SyncSettings';

interface Props {
  section: string;
  api: SettingsApi;
  accountRevision?: number;
  accountSyncError?: string | null;
  syncServerUrl?: string | null;
  onaccountchange?: (signedIn: boolean) => Promise<void>;
}

export default function AccountSettings({ section, api, accountRevision, accountSyncError, syncServerUrl, onaccountchange }: Props) {
  const [account, setAccount] = useState<Account | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [deviceError, setDeviceError] = useState('');
  const [server, setServer] = useState<string>();
  const [target, setTarget] = useState<Device | 'all' | null>(null);
  const generation = useRef(0);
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

  useEffect(() => {
    const id = ++generation.current;
    void api.accountInfo().then(snapshot => {
      if (generation.current !== id) return;
      setAccount(snapshot);
      void refresh(snapshot, id);
    }).catch(reason => { if (generation.current === id) setError(message(reason)); });
    return () => { generation.current++; };
  }, [api, accountRevision]);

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
      } else {
        try { await onaccountchange?.(false); }
        finally {
          setAccount(await api.logout());
          setDevices([]);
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

  return <>
    {error && (section === 'account' || section === 'devices') && <p role="alert">{error}</p>}
    <section hidden={section !== 'account'} aria-labelledby="settings-account">
      <h2 id="settings-account">账号与同步</h2>
      {accountSyncError && <p role="alert">{accountSyncError}</p>}
      {account?.signed_in ? <>
        <div className="settings-row">当前登录<strong data-testid="account-email">{account.email || '已登录'}</strong></div>
        <div className="settings-row">服务器<span>{account.server_url || '未设置'}</span></div>
        <div className="settings-row">本机设备<span>{account.device_name} · {platformLabel(account.platform)}</span></div>
        <button className="settings-danger" disabled={busy} onClick={() => void changeSession()}>退出登录</button>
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
      {section === 'account' && <SyncSettings accountName={account?.signed_in ? account.email || '已登录' : null} compact />}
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
  </>;
}
