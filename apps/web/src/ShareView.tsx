import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import MarkdownIt from 'markdown-it';
import { websocketOrigin } from './lib/auth';
import { titleFromMarkdown } from './lib/offline';
import './ShareView.css';

const ShareEditor = lazy(() => import('./ShareEditor'));
const renderer = new MarkdownIt({ html: false, linkify: true });
interface SharedNote {
  doc_id: string;
  title: string;
  text: string;
  permission: 'read' | 'write';
  can_write: boolean;
}

function failure(status: number, body: unknown) {
  if (body && typeof body === 'object' && 'message' in body && typeof body.message === 'string' && body.message) return body.message;
  if (status === 401) return '这个分享链接无效。';
  if (status === 410) return '这个分享链接已过期或被撤销。';
  if (status === 403) return '这个链接不允许当前操作。';
  return '无法打开分享（' + status + '）';
}

export default function ShareView() {
  const token = encodeURIComponent(new URLSearchParams(location.search).get('token') || '');
  const [note, setNote] = useState<SharedNote>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [base, setBase] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const draft = useRef('');
  const savedBase = useRef('');
  const editing = useRef(false);
  const dirty = useRef(false);
  const html = useMemo(() => renderer.render(note?.text || ''), [note?.text]);

  function leaveEditor() {
    editing.current = dirty.current = false;
    draft.current = '';
    setBase(null);
  }

  useEffect(() => {
    if (!token) { setError('链接不完整，缺少分享令牌。'); return; }
    const controller = new AbortController();
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let last: string | undefined;
    let stopped = false;

    function stop() {
      stopped = true;
      controller.abort();
      clearTimeout(timer);
      socket?.close();
    }

    function receive(text: string) {
      if (last === text) return;
      last = text;
      if (!editing.current) return;
      if (dirty.current) {
        if (text !== draft.current) setNotice('其他人更新了笔记。你的草稿已保留，取消编辑可查看最新内容。');
      } else {
        draft.current = text;
        savedBase.current = text;
        setBase(text);
      }
    }

    async function load() {
      try {
        const response = await fetch('/api/web/share?token=' + token, { signal: controller.signal });
        const body = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) {
          if (response.status >= 500 && last !== undefined) throw new Error();
          setError(failure(response.status, body));
          stop();
          return;
        }
        const current = body as SharedNote;
        if (!current.can_write) leaveEditor();
        receive(current.text);
        setNote(current);
        if (typeof WebSocket === 'undefined') return;
        socket = new WebSocket(websocketOrigin(location.origin) + '/api/web/sync?doc=' + encodeURIComponent(current.doc_id) + '&token=' + token);
        socket.onmessage = event => {
          if (stopped) return;
          let update;
          try { update = JSON.parse(String(event.data)); } catch { return; }
          if (update?.type === 'error') {
            setError(update.code === 'share_revoked' ? '分享链接已被撤销。' :
              update.code === 'share_expired' ? '分享链接已过期。' : update.message || '分享链接已失效。');
            setNote(undefined);
            leaveEditor();
            stop();
          } else if (update?.type === 'permission') {
            const allowed = update.permission === 'write';
            if (!allowed) leaveEditor();
            setNote(prev => prev && { ...prev, permission: update.permission, can_write: allowed });
          } else if (['snapshot', 'update'].includes(update?.type) && typeof update.text === 'string') {
            receive(update.text);
            setNote(prev => prev && prev.text !== update.text ?
              { ...prev, text: update.text, title: titleFromMarkdown(update.text) } : prev);
          }
        };
        socket.onclose = () => { if (!stopped) timer = setTimeout(load, 1000); };
      } catch {
        if (stopped) return;
        if (last === undefined) setError('无法连接服务器，请稍后再试。');
        else timer = setTimeout(load, 3000);
      }
    }
    void load();
    return stop;
  }, [token]);

  async function save() {
    if (!note?.can_write || saving || base === null) return;
    const text = draft.current;
    const expected = savedBase.current;
    setSaving(true);
    setNotice('');
    try {
      const response = await fetch('/api/web/share/update?token=' + token, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, base_text: expected }),
      });
      const body = await response.json().catch(() => null);
      if (response.status === 409) {
        if (typeof body?.text === 'string') {
          setNote(prev => prev && { ...prev, text: body.text, title: titleFromMarkdown(body.text) });
        }
        setNotice('这篇笔记刚被其他人修改。你的改动还在，可复制后取消编辑再粘贴。');
      } else if (!response.ok) {
        if ([401, 403, 410].includes(response.status)) setError(failure(response.status, body));
        else setNotice(failure(response.status, body));
      } else if (editing.current) {
        setNote(prev => prev && prev.text === expected ? { ...prev, text, title: titleFromMarkdown(text) } : prev);
        if (draft.current === text) {
          leaveEditor();
          setNotice('已保存');
        } else {
          setNotice('已保存上一版，请继续保存新改动。');
          savedBase.current = text;
        }
      }
    } catch { setNotice('保存失败，无法连接服务器。请稍后重试。'); }
    finally { setSaving(false); }
  }

  return <main className="share-page">
    <header><strong>Z-Notes</strong><span>{note && (note.can_write ? '可编辑的分享' : '只读分享')}</span></header>
    {error ? <section role="alert"><h1>无法打开这篇笔记</h1><p>{error}</p>
      <p>请联系分享者重新生成链接，或确认链接是否已过期。</p></section> :
      !note ? <p role="status">正在打开分享…</p> :
      <article>
        <div className="share-heading">
          <h1>{note.title || '分享的笔记'}</h1>
          <button onClick={async () => {
            try { await navigator.clipboard.writeText(location.href); setNotice('链接已复制'); }
            catch { setNotice('请从地址栏复制链接'); }
          }}>复制链接</button>
          {note.can_write && (base === null ?
            <button className="share-primary" onClick={() => {
              draft.current = note.text;
              savedBase.current = note.text;
              editing.current = true;
              setBase(note.text);
              setNotice('');
            }}>编辑</button> : <>
              <button disabled={saving} onClick={() => { leaveEditor(); setNotice(''); }}>取消</button>
              <button className="share-primary" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存'}</button>
            </>)}
        </div>
        {notice && <p role="status">{notice}</p>}
        {base !== null ? <Suspense fallback={<p>正在打开编辑器…</p>}>
          <ShareEditor initial={base} onChange={text => { draft.current = text; dirty.current = text !== savedBase.current; }} />
        </Suspense> : <div className="shared-markdown" dangerouslySetInnerHTML={{ __html: html }} />}
      </article>}
  </main>;
}
