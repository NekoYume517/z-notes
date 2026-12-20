/**
 * Shared whole-vault sync session state: first-login comparison, the merge /
 * overwrite dialog state, the live channel indicator and its self-heal poll.
 *
 * Used by both the settings "我的" page and the first-launch login gate, so
 * signing in from either surface runs the exact same flow: check the server,
 * auto-upload / auto-pull when the choice is unambiguous, or open
 * `VaultSyncDialog` and then start the live channel.
 */

import { useEffect, useRef, useState } from 'react';
import { showToast } from '../../components/toast';
import { listen } from '@tauri-apps/api/event';
import type {
  AccountInfoDto_Serialize,
  VaultLiveStatusDto,
  VaultSyncStateDto,
} from '../../ipc/bindings';
import {
  vaultSyncApi,
  describeVaultSyncError,
  type VaultSyncApi,
} from './vaultSync';
import {
  formatSyncedAt,
  formatVaultCounts,
  liveSyncStatusLabel,
  vaultNeedsFirstSync,
  vaultSyncDecision,
} from './vaultSyncModel';

export interface FirstSyncResult {
  outcome: 'done' | 'dialog' | 'error';
  message?: string;
}

export interface VaultSyncSessionOptions {
  /** Signed-in account snapshot; `null` while signed out. */
  account: Pick<AccountInfoDto_Serialize, 'signed_in' | 'server_url'> | null;
  accountRevision?: number;
  /** Injectable backend for tests. */
  vaultApi?: VaultSyncApi;
  /** Live channel status injected by the shell when already known. */
  liveStatus?: VaultLiveStatusDto | null;
  /** Called after a pull / dialog sync changed the local notes. */
  onvaultchanged?: (reason: string) => void;
  /** Extra busy flag from the caller (pauses the self-heal poll). */
  busy?: boolean;
}

export interface VaultSyncSession {
  syncState: VaultSyncStateDto | null;
  syncError: string;
  setSyncError: (message: string) => void;
  firstSyncBusy: string;
  dialogStatus: VaultSyncStateDto | null;
  dialogOpen: boolean;
  live: VaultLiveStatusDto | null;
  liveInfo: { label: string; tone: 'ok' | 'busy' | 'offline' | 'danger' };
  syncSummary: string;
  /** Run the first-login comparison/sync for `current`; resolves when the
   * automatic branch finished or the dialog was opened (`'dialog'`). */
  beginFirstSync: (current: Pick<AccountInfoDto_Serialize, 'signed_in' | 'server_url'>) => Promise<FirstSyncResult>;
  startLive: (serverUrl: string) => Promise<void>;
  openSyncDialog: () => Promise<void>;
  handleDialogDone: (toast: string) => void;
  closeDialog: (completed: boolean) => void;
  reset: () => void;
}

export function useVaultSyncSession(
  options: VaultSyncSessionOptions,
): VaultSyncSession {
  const api = options.vaultApi ?? vaultSyncApi;
  const signedIn = !!options.account?.signed_in;
  const serverUrl = options.account?.server_url ?? null;
  const accountRevision = options.accountRevision;
  const busy = options.busy ?? false;
  const onvaultchangedRef = useRef(options.onvaultchanged);
  onvaultchangedRef.current = options.onvaultchanged;

  const [syncState, setSyncState] = useState<VaultSyncStateDto | null>(null);
  const [syncError, setSyncError] = useState('');
  const [dialogStatus, setDialogStatus] = useState<VaultSyncStateDto | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [firstSyncBusy, setFirstSyncBusy] = useState('');
  const [live, setLive] = useState<VaultLiveStatusDto | null>(options.liveStatus ?? null);
  const generation = useRef(0);
  /** True while the login flow is comparing/syncing, so the background status
   * refresh does not race it. */
  const firstSyncActive = useRef(false);
  /** Last time the poll asked the backend to restart a dead live worker. */
  const liveKick = useRef(0);

  // Follow the live channel phase for the indicator.
  //
  // The phase reaches us two ways: the shell's `liveStatus` prop (driven by
  // `vault:sync-status`) and a local `listen` + a light poll of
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

  /** Establish the live channel once the account is fully initialised. */
  async function startLive(targetServerUrl: string): Promise<void> {
    try {
      const status = await api.start(targetServerUrl);
      applyLive(status);
    } catch {
      /* The live channel reconnects on its own; the settings row shows offline. */
    }
  }

  // Refresh the vault-sync summary whenever the signed-in account changes.
  useEffect(() => {
    if (!signedIn || !serverUrl) {
      setSyncState(null);
      setSyncError('');
      setDialogOpen(false);
      setDialogStatus(null);
      return;
    }
    if (firstSyncActive.current) return;
    const id = generation.current;
    let disposed = false;
    void api.status(serverUrl).then(status => {
      if (disposed || generation.current !== id || firstSyncActive.current) return;
      setSyncState(status);
    }).catch(reason => {
      if (disposed || generation.current !== id || firstSyncActive.current) return;
      setSyncError('无法检查同步状态：' + describeVaultSyncError(reason));
    });
    return () => { disposed = true; };
  }, [signedIn, serverUrl, accountRevision, api]);

  useEffect(() => {
    if (options.liveStatus) applyLive(options.liveStatus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.liveStatus]);

  useEffect(() => {
    if (!signedIn) return;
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
      void api.liveStatus().then(status => {
        if (disposed) return;
        applyLive(status);
        // Self-heal a dead worker: a signed-in, already-synced account whose
        // live channel sits at `offline` (the worker exited or never started)
        // asks the backend to start it again, throttled so it cannot fight the
        // login / first-sync flow.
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
  }, [signedIn, serverUrl, syncState, busy, dialogOpen, api]);

  /** Compare this vault with the account's cloud vault and run the first-login
   * decision (upload / pull / dialog). */
  async function beginFirstSync(
    current: Pick<AccountInfoDto_Serialize, 'signed_in' | 'server_url'>,
  ): Promise<FirstSyncResult> {
    const target = current.server_url;
    if (!target) return { outcome: 'done' };
    const id = ++generation.current;
    firstSyncActive.current = true;
    setSyncError('');
    setFirstSyncBusy('正在检查服务器上的笔记…');
    try {
      let status: VaultSyncStateDto;
      try {
        status = await api.status(target);
      } catch (reason) {
        if (id !== generation.current) return { outcome: 'error' };
        const message = '无法检查同步状态：' + describeVaultSyncError(reason);
        setSyncError(message);
        setFirstSyncBusy('');
        return { outcome: 'error', message };
      }
      if (id !== generation.current) return { outcome: 'error' };
      setSyncState(status);
      if (!vaultNeedsFirstSync(status)) {
        setFirstSyncBusy('');
        // Returning account: reconnect the live channel right away.
        await startLive(target);
        return { outcome: 'done' };
      }
      const decision = vaultSyncDecision(status);
      if (decision === 'upload_local') {
        setFirstSyncBusy('正在上传本地笔记…');
        try {
          const result = await api.upload(target);
          if (id !== generation.current) return { outcome: 'error' };
          setFirstSyncBusy('');
          setSyncState(prev => prev ? { ...prev, already_synced: true, initialized: true, cloud_exists: true, cloud_version: result.version, cloud_counts: result.counts, last_synced_at: result.last_synced_at } : prev);
          showToast('已把本地笔记同步到服务器', 'success');
          await startLive(target);
          return { outcome: 'done' };
        } catch (reason) {
          if (id !== generation.current) return { outcome: 'error' };
          const message = '上传没有完成：' + describeVaultSyncError(reason) + '。你可以重试，或打开「同步设置…」重新选择。';
          setFirstSyncBusy('');
          setSyncError(message);
          return { outcome: 'error', message };
        }
      }
      if (decision === 'pull_cloud') {
        setFirstSyncBusy('正在下载服务器上的笔记…');
        try {
          const result = await api.pull(target);
          if (id !== generation.current) return { outcome: 'error' };
          setFirstSyncBusy('');
          setSyncState(prev => prev ? { ...prev, already_synced: true, initialized: true, local_is_pristine: false, local_counts: result.counts, cloud_version: result.version, cloud_counts: result.counts, last_synced_at: result.last_synced_at } : prev);
          showToast('本地只有默认笔记，已用服务器上的笔记覆盖本地', 'success');
          onvaultchangedRef.current?.('pull');
          await startLive(target);
          return { outcome: 'done' };
        } catch (reason) {
          if (id !== generation.current) return { outcome: 'error' };
          const message = '下载没有完成：' + describeVaultSyncError(reason) + '。你可以重试，或打开「同步设置…」重新选择。';
          setFirstSyncBusy('');
          setSyncError(message);
          return { outcome: 'error', message };
        }
      }
      setFirstSyncBusy('');
      setDialogStatus(status);
      setDialogOpen(true);
      return { outcome: 'dialog' };
    } finally {
      firstSyncActive.current = false;
      if (id === generation.current) setFirstSyncBusy('');
    }
  }

  /** Open the dialog again from the persistent settings entry. */
  async function openSyncDialog(): Promise<void> {
    if (!serverUrl) return;
    setSyncError('');
    try {
      const status = await api.status(serverUrl);
      setSyncState(status);
      setDialogStatus(status);
      setDialogOpen(true);
    } catch (reason) {
      setSyncError('无法检查同步状态：' + describeVaultSyncError(reason));
    }
  }

  function handleDialogDone(toast: string): void {
    setDialogOpen(false);
    setDialogStatus(null);
    if (serverUrl) void startLive(serverUrl);
    showToast(toast, 'success');
    onvaultchangedRef.current?.('dialog');
  }

  function closeDialog(completed: boolean): void {
    setDialogOpen(false);
    setDialogStatus(null);
    if (!completed) {
      showToast('已取消首次同步，登录状态保持不变；之后可以在设置里重新同步。', 'info');
    }
  }

  function reset(): void {
    generation.current += 1;
    firstSyncActive.current = false;
    setSyncState(null);
    setSyncError('');
    setDialogOpen(false);
    setDialogStatus(null);
    setFirstSyncBusy('');
  }

  const liveLabel = live ?? (syncState ? { phase: syncState.live_phase, connected: syncState.live_connected } : null);
  const liveInfo = liveSyncStatusLabel(liveLabel);
  const syncSummary = syncState
    ? (syncState.initialized || syncState.already_synced
        ? `客户端与服务器已同步${syncState.last_synced_at ? '（上次同步 ' + (formatSyncedAt(syncState.last_synced_at) ?? '未知时间') + '）' : ''} · ${formatVaultCounts(syncState.local_counts)}`
        : `尚未完成首次同步 · 客户端 ${formatVaultCounts(syncState.local_counts)}${syncState.cloud_exists ? ' · 服务器 ' + formatVaultCounts(syncState.cloud_counts) : ''}`)
    : '读取中…';

  return {
    syncState,
    syncError,
    setSyncError,
    firstSyncBusy,
    dialogStatus,
    dialogOpen,
    live,
    liveInfo,
    syncSummary,
    beginFirstSync,
    startLive,
    openSyncDialog,
    handleDialogDone,
    closeDialog,
    reset,
  };
}
