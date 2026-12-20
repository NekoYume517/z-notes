import { showToast } from '../../components/toast';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createShareApi, describeShareError, type ShareApi, type ShareUpdate } from './shareApi';
import {
  SHARE_PERMISSIONS, SHARE_TTL_OPTIONS, NOTE_NOT_SYNCED_MESSAGE, buildSnapshotLink,
  maskToken, permissionHint, permissionLabel, shareStatus, statusLabel, formatExpiry, formatCreatedAt,
  type SharePermission, type ShareSummary, type IssuedShare, type PublishNoteResult,
} from './shareModel';
import {
  TEMP_SHARE_TTL_OPTIONS,
  describeTempShareError,
  tempShareMappingActive,
  tempShareRemaining,
  tempShareHttpBase,
  type TempShareCreateInput,
  type TempShareMapping,
} from './tempShare';
import { DEFAULT_SERVER_URL } from '../onboarding/defaultServer';
import './SharePanel.css';

/** Props for the signed-out temporary single-note share flow. */
export interface TempSharePanelProps {
  noteId: number;
  mapping: TempShareMapping | null;
  /** Current local body of this note (read at creation time). */
  getMarkdown: () => string;
  onCreate: (input: TempShareCreateInput) => Promise<TempShareMapping>;
  onRevoke: (mapping: TempShareMapping) => Promise<void>;
  onForget?: (mapping: TempShareMapping) => Promise<void> | void;
  defaultServerUrl?: string;
}

interface Props {
  docId: string;
  noteTitle?: string;
  api?: ShareApi;
  serverUrl?: string;
  accessToken?: string;
  now?: () => number;
  clipboard?: Pick<Clipboard, 'writeText'>;
  ensurePublished?: (id: string) => Promise<PublishNoteResult>;
  retrySync?: () => Promise<unknown>;
  onclose?: () => void;
  /** `account` = signed-in share API; `temp` = anonymous single-note share. */
  mode?: 'account' | 'temp';
  tempShare?: TempSharePanelProps;
}

const time = () => Math.floor(Date.now() / 1000);
const options = SHARE_TTL_OPTIONS.map(({ label }, i) => <option key={i} value={i}>{label}</option>);
const tempOptions = TEMP_SHARE_TTL_OPTIONS.map(({ label }, i) => <option key={i} value={i}>{label}</option>);

function TempSharePanel({
  noteId, mapping, getMarkdown, onCreate, onRevoke, onForget, defaultServerUrl, noteTitle, serverUrl, now, clipboard, onclose,
}: TempSharePanelProps & Pick<Props, 'noteTitle' | 'serverUrl' | 'now' | 'clipboard' | 'onclose'>) {
  const clockFn = now ?? time;
  const [serverInput, setServerInput] = useState(() => (serverUrl || defaultServerUrl || DEFAULT_SERVER_URL).trim());
  const [permission, choose] = useState<SharePermission>('read');
  const [ttl, setTtl] = useState(1);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [created, setCreated] = useState<TempShareMapping | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [clock, setClock] = useState(clockFn);
  const active = (mapping && mapping.doc_id !== dismissed ? mapping : null) ?? created;

  useEffect(() => {
    const timer = window.setInterval(() => setClock(clockFn()), 30000);
    return () => window.clearInterval(timer);
  }, [clockFn]);

  useEffect(() => {
    if (mapping === null) setCreated(null);
  }, [mapping]);

  const expired = active !== null && !tempShareMappingActive(active, clock);

  async function generate() {
    if (busy) return;
    setError('');
    setConfirming(false);
    let base = '';
    try {
      base = tempShareHttpBase(serverInput);
    } catch (reason) {
      setError(describeTempShareError(reason));
      return;
    }
    setBusy('上传中…');
    try {
      const markdown = getMarkdown();
      const title = noteTitle || '';
      const next = await onCreate({
        noteId,
        serverUrl: base,
        permission,
        expiresInSecs: TEMP_SHARE_TTL_OPTIONS[ttl]?.seconds ?? TEMP_SHARE_TTL_OPTIONS[1].seconds,
        title,
        markdown,
      });
      setCreated(next);
      setDismissed(null);
      setClock(clockFn());
      showToast('临时分享链接已生成', 'success');
    } catch (reason) {
      const message = describeTempShareError(reason);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function revoke(target: TempShareMapping) {
    if (busy) return;
    setBusy('撤销中…');
    setError('');
    try {
      await onRevoke(target);
      setCreated(null);
      setDismissed(target.doc_id);
      setConfirming(false);
      showToast('临时分享已撤销，服务器上的临时内容已删除', 'success');
    } catch (reason) {
      const message = describeTempShareError(reason);
      setError(message);
      showToast(message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function forget(target: TempShareMapping) {
    if (busy) return;
    try {
      await onForget?.(target);
      setCreated(null);
      setDismissed(target.doc_id);
    } catch (reason) {
      setError(describeTempShareError(reason));
    }
  }

  async function copy(link: string) {
    try {
      const board = clipboard ?? navigator.clipboard;
      if (!board) return showToast('当前环境不支持剪贴板，请手动复制', 'warning');
      await board.writeText(link);
      showToast('链接已复制', 'success');
    } catch (reason) {
      showToast('复制失败：' + describeTempShareError(reason), 'error');
    }
  }

  return <section className="share-panel share-panel-temp" data-mode="temp">
    <header><h2>{noteTitle ? '分享「' + noteTitle + '」' : '分享这篇笔记'}</h2>
      {onclose && <button aria-label="关闭分享" onClick={onclose}>×</button>}</header>
    <small>未登录也可以分享：只把这一篇笔记临时上传到你的服务器，其他笔记不会上传。链接过期或撤销后，服务器会立即删除这篇临时内容。</small>
    <small>目前只同步笔记正文，图片和附件不会随临时分享上传。</small>
    {active && !expired ? <>
      <strong>临时分享链接</strong>
      <input className="share-link" aria-label="临时分享链接" readOnly value={active.share_url} onFocus={e => e.target.select()} />
      <small>{permissionLabel(active.permission)} · {tempShareRemaining(active.expires_at, clock)} · {active.server_url}</small>
      <small>分享页上的修改会实时保存在服务器，并在本机在线时同步回这篇笔记。</small>
      <div>
        <button onClick={() => void copy(active.share_url)}>复制链接</button>
        {confirming ? <>
          <button className="danger" disabled={!!busy} onClick={() => void revoke(active)}>确认撤销</button>
          <button onClick={() => setConfirming(false)}>取消</button>
        </> : <button className="danger" disabled={!!busy} onClick={() => setConfirming(true)}>撤销分享</button>}
      </div>
      {busy && <small role="status">{busy}</small>}
    </> : active && expired ? <>
      <p role="alert">临时分享已过期，服务器上的临时内容已删除。</p>
      <button disabled={!!busy} onClick={() => void forget(active)}>清除记录</button>
    </> : <>
      <label>分享服务器
        <input aria-label="分享服务器地址" value={serverInput} disabled={!!busy}
          placeholder="ws://127.0.0.1:8787"
          onChange={e => setServerInput(e.target.value)} />
      </label>
      <fieldset disabled={!!busy}>
        <legend>链接权限</legend>
        {SHARE_PERMISSIONS.map(value => <label key={value}>
          <input type="radio" checked={permission === value} onChange={() => choose(value)} name="temp-share-permission" />
          {permissionLabel(value)}</label>)}
      </fieldset>
      <small>{permissionHint(permission)}</small>
      <div><label>有效期 <select aria-label="临时分享有效期" value={ttl} disabled={!!busy} onChange={e => setTtl(Number(e.target.value))}>{tempOptions}</select></label>
        <button className="issue-link" disabled={!!busy} onClick={() => void generate()}>{busy || '生成临时链接'}</button></div>
      {error && <p role="alert">{error}</p>}
    </>}
    {error && active && !expired && <p role="alert">{error}</p>}
  </section>;
}

export default function SharePanel({ docId, noteTitle, api, serverUrl = '', accessToken, now = time,
  clipboard, ensurePublished, retrySync, onclose, mode, tempShare }: Props) {
  const [shares, setShares] = useState<ShareSummary[]>([]);
  const [created, setCreated] = useState<IssuedShare>();
  const [permission, choose] = useState<SharePermission>('read');
  const [ttl, setTtl] = useState(1);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState('');
  const [pending, setPending] = useState('');
  const [clock, setClock] = useState(now);
  const [loading, setLoading] = useState(false);
  const sequence = useRef(0);
  const tempMode = mode === 'temp' || (mode === undefined && !!tempShare && !api && !accessToken);
  const connection = useMemo(() => {
    try {
      return { client: api ?? (accessToken ? createShareApi({ serverUrl, accessToken: () => accessToken }) : null) };
    } catch (reason) { return { error: describeShareError(reason) }; }
  }, [api, serverUrl, accessToken]);
  const client = connection.client;
  const rows = shares.filter(row => row.doc_id === docId);

  async function refresh() {
    if (!client) return;
    const request = ++sequence.current;
    setLoading(true);
    try {
      const list = await client.list();
      if (sequence.current === request) setShares(list);
    } catch (reason) {
      if (sequence.current === request) setError(describeShareError(reason));
    } finally {
      if (sequence.current === request) setLoading(false);
    }
  }

  useEffect(() => {
    if (tempMode) return;
    void refresh();
    const timer = window.setInterval(() => setClock(now()), 30000);
    return () => { ++sequence.current; window.clearInterval(timer); };
  }, [client, docId, now, tempMode]);

  async function generate(retry = false) {
    if (!client || busy) return;
    setError('');
    setBlocked('');
    try {
      buildSnapshotLink(serverUrl, 'zs1.00000000000000000000000000000000.placeholder');
      if (ensurePublished) {
        setBusy('同步中…');
        if (retry && retrySync) await retrySync().catch(() => undefined);
        try {
          const result = await ensurePublished(docId);
          if (!result || result.outcome === 'not_synced') {
            setBlocked(result?.message?.trim() || NOTE_NOT_SYNCED_MESSAGE);
            return;
          }
        } catch (reason) {
          setBlocked(describeShareError(reason) || NOTE_NOT_SYNCED_MESSAGE);
          return;
        }
      }
      setBusy('生成中…');
      const issued = await client.create({ docId, permission, expiresInSecs: SHARE_TTL_OPTIONS[ttl].seconds });
      setCreated(issued);
      setClock(now());
      await refresh();
    } catch (reason) { showToast(describeShareError(reason), 'error'); }
    finally { setBusy(''); }
  }

  async function update(id: string, change?: ShareUpdate) {
    if (!client || busy) return;
    setBusy('更新中…');
    setError('');
    try {
      if (change) {
        const next = await client.update(id, change);
        setShares(current => current.map(item => item.share_id === id ? next : item));
      } else {
        await client.revoke(id);
        setPending('');
        if (created?.share_id === id) setCreated(undefined);
        await refresh();
      }
      setClock(now());
    } catch (reason) { showToast(describeShareError(reason), 'error'); }
    finally { setBusy(''); }
  }

  if (tempMode && tempShare) {
    return <TempSharePanel
      {...tempShare}
      noteTitle={noteTitle}
      serverUrl={serverUrl}
      now={now}
      clipboard={clipboard}
      onclose={onclose}
    />;
  }

  const link = created && buildSnapshotLink(serverUrl, created.token);
  return <section className="share-panel">
    <header><h2>{noteTitle ? '分享「' + noteTitle + '」' : '分享这篇笔记'}</h2>
      {onclose && <button aria-label="关闭分享" onClick={onclose}>×</button>}</header>
    {!client ? <p role="status">{connection.error || '请先在设置中登录账号，再分享笔记。'}</p> : <>
      <fieldset disabled={!!busy}>
        <legend>链接权限</legend>
        {SHARE_PERMISSIONS.map(value => <label key={value}>
          <input type="radio" checked={permission === value} onChange={() => choose(value)} name="share-permission" />
          {permissionLabel(value)}</label>)}
      </fieldset>
      <small>{permissionHint(permission)}</small>
      <div><label>有效期 <select value={ttl} disabled={!!busy} onChange={e => setTtl(Number(e.target.value))}>{options}</select></label>
        <button className="issue-link" disabled={!!busy} onClick={() => void generate()}>{busy || '生成链接'}</button></div>
      {blocked && <div className="share-publish-blocked" role="alert">{blocked}<button onClick={() => void generate(true)}>重试</button></div>}
      {error && <p role="alert">{error}</p>}
      {created && link && <>
        <strong>链接仅显示一次，请立即复制</strong>
        <input className="share-link" aria-label="分享链接" readOnly value={link} onFocus={e => e.target.select()} />
        <small>对方可以在 Z-Notes 或浏览器中打开链接。</small>
        <div><code>{maskToken(created.token)}</code><button onClick={async () => {
          try {
            const board = clipboard ?? navigator.clipboard;
            if (!board) return showToast('当前环境不支持剪贴板，请手动复制', 'warning');
            await board.writeText(link);
            showToast('链接已复制', 'success');
          } catch (reason) { showToast('复制失败：' + describeShareError(reason), 'error'); }
        }}>复制链接</button></div>
      </>}
      <header><strong>这篇笔记的链接</strong><button disabled={loading || !!busy} onClick={() => { setError(''); void refresh(); }}>刷新</button></header>
      {loading ? <small>加载中…</small> : !rows.length && <small>还没有分享链接。</small>}
      {rows.map(row => {
        const id = row.share_id;
        const status = shareStatus(row, clock);
        return <article key={id}>
          <strong>{statusLabel(status)} · {permissionLabel(row.permission)}</strong>
          <small>{formatExpiry(row.expires_at, clock)} · 创建于 {formatCreatedAt(row.created_at)}</small>
          {status === 'active' && <div>
            <select aria-label="修改权限" value={row.permission} disabled={!!busy} onChange={e => {
              const value = e.target.value;
              if (value === 'read' || value === 'write') void update(id, { permission: value });
            }}>{SHARE_PERMISSIONS.map(p => <option key={p} value={p}>{permissionLabel(p)}</option>)}</select>
            <select aria-label="修改有效期" value="" disabled={!!busy} onChange={e => {
              if (!e.target.value) return;
              const seconds = SHARE_TTL_OPTIONS[Number(e.target.value)].seconds;
              void update(id, seconds === null ? { neverExpires: true } : { expiresInSecs: seconds });
            }}><option value="">修改有效期…</option>{options}</select>
            {pending === id ? <>
              <button className="danger" disabled={!!busy} onClick={() => void update(id)}>确认撤销</button>
              <button onClick={() => setPending('')}>取消</button>
            </> : <button className="danger" disabled={!!busy} onClick={() => setPending(id)}>撤销</button>}
          </div>}
        </article>;
      })}
    </>}
  </section>;
}

export interface ShareButtonProps extends Props {
  disabled?: boolean;
  disabledReason?: string;
  /**
   * Controlled open state. Leave undefined to keep the built-in toolbar
   * trigger and its internal state (the whiteboard header's default).
   */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /**
   * Render the toolbar trigger button. Set false when another control (the
   * editor "more actions" menu) owns the trigger, so only the dialog remains.
   */
  showTrigger?: boolean;
}

export function ShareButton({
  disabled,
  disabledReason,
  open: controlledOpen,
  onOpenChange,
  showTrigger = true,
  ...props
}: ShareButtonProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const modal = useRef<HTMLDialogElement>(null);
  const changeOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  useEffect(() => {
    const el = modal.current;
    if (!open || !el) return;
    el.showModal?.();
    return () => el.close?.();
  }, [open, disabled]);
  const panel = open && !disabled && (
    <dialog className="share-popover" aria-label="分享笔记" ref={modal} onCancel={() => changeOpen(false)}
      onClick={e => { if (e.target === e.currentTarget) changeOpen(false); }}>
      <SharePanel {...props} key={props.docId} onclose={() => changeOpen(false)} />
    </dialog>
  );
  if (!showTrigger) return panel || null;
  return <div className="share-entry">
    <button className="share-trigger" aria-haspopup="dialog" aria-expanded={open && !disabled}
      aria-disabled={!!disabled} title={disabled ? disabledReason : '分享这篇笔记'} onClick={() => changeOpen(!open)}>分享</button>
    {open && (disabled ? <div role="status" className="share-blocked">{disabledReason || '暂时无法分享'}</div> : panel)}
  </div>;
}
