import { showToast } from '../../components/toast';
import { useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { SyncStatusDto } from '../../ipc/bindings';
import { syncApi, type SyncApi } from './syncApi';
import { normalizeConnectInput, validateConnectInput } from './syncConnect';
import { describeSync, formatSyncTooltip, initialSyncStatus, isSpinning } from './syncStatus';

/**
 * Legacy single-note `/sync` connect/status panel.
 *
 * Kept for the signed-out connect (token) path and for tests; signed-in
 * accounts use whole-vault sync in `AccountSettings` (where the legacy
 * commands are short-circuited once vault sync is initialized, so this panel
 * would otherwise read "离线" next to a connected live channel) — the account
 * page no longer renders it while signed in.
 */
interface Props {
  api?: Pick<SyncApi, 'status' | 'now' | 'connect' | 'disconnect'>;
  live?: boolean;
  compact?: boolean;
  accountName: string | null;
}

const paths = {
  check: 'M4 12l5 5L20 6',
  spinner: 'M12 3a9 9 0 1 0 9 9',
  arrows: 'M4 11a8 8 0 0 1 14-5l2 2m0-5v5h-5M20 13a8 8 0 0 1-14 5l-2-2m0 5v-5h5',
  'cloud-off': 'M3 3l18 18M6 8a5 5 0 0 0 0 10h8M10 5a6 6 0 0 1 8 5 4 4 0 0 1 2 7',
  alert: 'M12 3L2 21h20ZM12 9v5m0 3v.2',
};

export default function SyncSettings({ api = syncApi, live = true, accountName, compact }: Props) {
  const [status, setStatus] = useState(initialSyncStatus);
  const [clock, setClock] = useState(Date.now);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [server, setServer] = useState<string>();
  const [token, setToken] = useState('');
  const version = useRef(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const display = describeSync(status);
  const configured = !!status.server_url;
  const anonymous = !accountName && !configured;
  const label = anonymous ? '未登录' : status.phase === 'connecting' ? '重连中' : display.label;
  const address = server ?? status.server_url ?? '';

  useEffect(() => {
    const request = ++version.current;
    let disposed = false;
    let stop: (() => void) | undefined;
    void api.status().then(value => {
      if (request === version.current) setStatus(value);
    }).catch(reason => {
      if (request === version.current) setError(String(reason));
    });
    if (live) void listen<SyncStatusDto>('sync:status', event => {
      if (disposed) return;
      version.current++;
      setStatus(event.payload);
    }).then(unlisten => {
      if (disposed) unlisten();
      else stop = unlisten;
    }).catch(reason => { if (!disposed) setError(String(reason)); });
    const interval = window.setInterval(() => setClock(Date.now()), 30000);
    return () => {
      disposed = true;
      version.current++;
      stop?.();
      window.clearInterval(interval);
    };
  }, [api, live, accountName]);

  function collapse() {
    setToken('');
    setServer(undefined);
    setError('');
    setExpanded(false);
    trigger.current?.focus();
  }

  async function run(action: 'retry' | 'connect' | 'disconnect') {
    if (busy) return;
    if (action === 'connect') {
      const issue = validateConnectInput(address, token);
      if (issue) return setError(issue);
    }
    const request = ++version.current;
    setBusy(true);
    setError('');
    try {
      const input = normalizeConnectInput(address, token);
      const next = await (action === 'retry' ? api.now() : action === 'disconnect'
        ? api.disconnect() : api.connect(input.serverUrl, input.token));
      if (version.current === request) setStatus(next);
      if (action !== 'retry') collapse();
    } catch (reason) {
      showToast(reason instanceof Error ? reason.message : String(reason), 'error');
    } finally {
      setBusy(false);
    }
  }

  return <div className="sync-settings">
    {(!compact || !anonymous || status.pending_ops > 0) && <div className="settings-row">
      <span className="sync-state" role="status" data-tone={display.tone} title={formatSyncTooltip(status, clock)}>
        <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={isSpinning(status) ? 'turn' : ''}>
          <path d={paths[display.icon]} />
        </svg>
        {!compact && accountName && <span>{accountName}</span>}
        {!accountName && configured && <span>令牌连接 · </span>}
        {label}{status.pending_ops > 0 && ' · 待传 ' + status.pending_ops + ' 条'}
      </span>
      {!anonymous && display.retryable && <button disabled={busy} onClick={() => void run('retry')}>重试同步</button>}
    </div>}
    {!anonymous && display.hint && <small>{display.hint}</small>}
    {status.last_error && <small role="alert">{status.last_error}</small>}
    <button className="advanced-toggle" ref={trigger} aria-expanded={expanded} disabled={busy}
      onClick={() => expanded ? collapse() : setExpanded(true)}>
      高级连接 <span aria-hidden="true">›</span>
    </button>
    {expanded && <form className="settings-form" onSubmit={event => {
      event.preventDefault();
      void run('connect');
    }} onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && !busy) {
        event.stopPropagation();
        collapse();
      }
    }}>
      <label>同步服务器地址<input type="url" autoComplete="off" spellCheck={false} disabled={busy}
        placeholder="ws://127.0.0.1:8787" value={address} onChange={e => setServer(e.target.value)} /></label>
      <label>访问令牌<input type="password" autoComplete="off" disabled={busy}
        value={token} onChange={e => setToken(e.target.value)} /></label>
      <div className="settings-actions">
        <button className="settings-primary" disabled={busy}>{busy ? '处理中…' : configured ? '重新连接' : '连接'}</button>
        {configured && <button type="button" disabled={busy} onClick={() => void run('disconnect')}>断开连接</button>}
        <button type="button" disabled={busy} onClick={collapse}>取消</button>
      </div>
    </form>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
