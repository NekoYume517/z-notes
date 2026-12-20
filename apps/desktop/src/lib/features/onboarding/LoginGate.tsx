/**
 * First-launch login gate (desktop).
 *
 * Covers the whole workspace for a brand-new vault: sign in through the
 * browser authorization flow on the default server or a self-hosted one, or
 * continue offline (remembered in localStorage). After a successful browser
 * approval it runs the same first-login vault sync as the settings page and
 * enters the workspace once that settles (or once the merge dialog closes).
 */

import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AccountInfoDto_Serialize } from '../../ipc/bindings';
import { settingsApi, describeSettingsError, type SettingsApi } from '../settings/devicesApi';
import VaultSyncDialog from '../sync/VaultSyncDialog';
import { vaultSyncApi, type VaultSyncApi } from '../sync/vaultSync';
import { useVaultSyncSession } from '../sync/useVaultSyncSession';
import AuthShell from './AuthShell';
import BrowserLoginPanel from './BrowserLoginPanel';
import { clearLoginGateOffline, writeLoginGateOffline } from './loginGateState';
import './LoginGate.css';

export interface LoginGateProps {
  api?: SettingsApi;
  vaultApi?: VaultSyncApi;
  onaccountchange?: (signedIn: boolean) => Promise<void>;
  onvaultchanged?: (reason: string) => void;
  /** Close the gate into the workspace. */
  onclose: () => void;
  /** Test override for the browser-login polling interval (ms). */
  pollIntervalMs?: number;
}

type GateStage = 'login' | 'syncing' | 'dialog' | 'error';

export default function LoginGate({
  api = settingsApi,
  vaultApi = vaultSyncApi,
  onaccountchange,
  onvaultchanged,
  onclose,
  pollIntervalMs,
}: LoginGateProps) {
  const [stage, setStage] = useState<GateStage>('login');
  const [account, setAccount] = useState<AccountInfoDto_Serialize | null>(null);
  const [pendingAccount, setPendingAccount] = useState<AccountInfoDto_Serialize | null>(null);
  const [syncErrorText, setSyncErrorText] = useState('');
  const finished = useRef(false);

  const sync = useVaultSyncSession({
    account,
    vaultApi,
    onvaultchanged,
  });

  function finish(): void {
    if (finished.current) return;
    finished.current = true;
    clearLoginGateOffline();
    onclose();
  }

  function handleOffline(): void {
    writeLoginGateOffline();
    onclose();
  }

  async function handleSuccess(result: AccountInfoDto_Serialize): Promise<void> {
    setPendingAccount(result);
    setAccount(result);
    setSyncErrorText('');
    setStage('syncing');
    // Invoke both flows synchronously before the first await: beginFirstSync
    // marks its guard immediately, so the account effect does not race a
    // second status request before the login flow's own check.
    const changePromise = onaccountchange ? onaccountchange(true) : Promise.resolve();
    const outcomePromise = sync.beginFirstSync(result);
    try {
      await changePromise;
    } catch (reason) {
      setSyncErrorText(describeSettingsError(reason));
      setStage('error');
      return;
    }
    const outcome = await outcomePromise;
    if (outcome.outcome === 'dialog') {
      setStage('dialog');
      return;
    }
    if (outcome.outcome === 'error') {
      setSyncErrorText(outcome.message ?? '同步没有完成，请稍后重试。');
      setStage('error');
      return;
    }
    finish();
  }

  function retrySync(): void {
    if (pendingAccount) void handleSuccess(pendingAccount);
  }

  const dialogVisible =
    stage === 'dialog' &&
    sync.dialogOpen &&
    sync.dialogStatus !== null &&
    !!pendingAccount?.server_url;

  return createPortal(
    <div className="login-gate" role="dialog" aria-modal="true" aria-label="登录 Z-Notes">
      <AuthShell>
        {stage === 'login' && (
          <BrowserLoginPanel
            api={api}
            headingLevel={1}
            eyebrow="你的笔记工作区"
            title="登录 Z-Notes"
            subtitle="在浏览器中完成登录并确认授权，完成后会自动回到这里。登录后笔记会在桌面端与浏览器之间实时同步；不登录也可以离线使用。"
            offlineLabel="不连接服务器，离线使用"
            onOffline={handleOffline}
            onSuccess={result => {
              void handleSuccess(result);
            }}
            pollIntervalMs={pollIntervalMs}
          />
        )}
        {stage === 'syncing' && (
          <div className="login-gate-progress" role="status">
            <span className="blp-spinner" aria-hidden="true" />
            <h1>正在准备你的笔记…</h1>
            <p>{sync.firstSyncBusy || '正在登录并同步…'}</p>
          </div>
        )}
        {stage === 'dialog' && (
          <div className="login-gate-progress">
            <h1>选择同步方式</h1>
            <p>这台电脑和服务器上都有笔记，请在对话框中选择如何处理。</p>
          </div>
        )}
        {stage === 'error' && (
          <div className="login-gate-progress login-gate-error">
            <h1>同步没有完成</h1>
            <p role="alert">{syncErrorText}</p>
            <div className="login-gate-actions">
              <button type="button" className="blp-primary" onClick={retrySync}>
                重试
              </button>
              <button type="button" className="blp-secondary" onClick={finish}>
                进入工作区
              </button>
            </div>
          </div>
        )}
      </AuthShell>
      {dialogVisible && (
        <VaultSyncDialog
          serverUrl={pendingAccount!.server_url!}
          status={sync.dialogStatus!}
          api={vaultApi}
          ondone={toast => {
            sync.handleDialogDone(toast);
            finish();
          }}
          onclose={completed => {
            sync.closeDialog(completed);
            finish();
          }}
        />
      )}
    </div>,
    document.body,
  );
}
