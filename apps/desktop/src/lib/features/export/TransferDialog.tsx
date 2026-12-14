import { useLayoutEffect, useRef, useState } from 'react';
import { initialTransferState, progressFraction, transferMessage, TransferController, type TransferKind } from './transfer';
import { createTransferIo } from './index';
import './TransferDialog.css';

interface Props {
  kind: TransferKind;
  dbPath: string;
  defaultPath?: string;
  onimported?: () => void | Promise<void>;
  onclose: () => void;
}

export default function TransferDialog({ kind, dbPath, defaultPath, onimported, onclose }: Props) {
  const modal = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState(defaultPath ?? '');
  const [state, setState] = useState(() => initialTransferState(kind));
  const [controller] = useState(() => new TransferController(kind, createTransferIo(), setState));
  const [error, setError] = useState('');
  const running = state.status === 'running';
  const finished = ['done','cancelled','error'].includes(state.status);
  const exporting = kind === 'export';
  const action = exporting ? '导出' : '导入';
  const field = exporting ? '目标目录' : '源目录或 Docmost 导出包（.zip）';

  useLayoutEffect(() => {
    const el = modal.current!;
    el.showModal();
    return () => el.close();
  }, []);

  async function close() {
    if (running) await controller.cancel();
    onclose();
  }

  async function start() {
    if (running) return;
    if (!path.trim()) return setError('请填写' + field);
    setError('');
    const result = await controller.run(dbPath, path.trim());
    if (!exporting && result.status === 'done') {
      try { await onimported?.(); }
      catch { setError('导入已完成，请刷新笔记列表。'); }
    }
  }

  return <dialog className="transfer-dialog" aria-labelledby="transfer-title" ref={modal}
    onCancel={event => { event.preventDefault(); void close(); }}
    onClick={event => { if (event.target === event.currentTarget) void close(); }}>
    <form onSubmit={event => { event.preventDefault(); void start(); }}>
      <header><h2 id="transfer-title">{exporting ? '导出笔记库' : '导入 Markdown 目录或 Docmost 导出包'}</h2>
        <button type="button" aria-label="关闭" onClick={close}>×</button>
      </header>
      <label>{field}<input value={path} disabled={running || state.status === 'done'} aria-invalid={!!error}
        placeholder="例如 D:\Backups\znotes-export 或 D:\Downloads\日记-space-export.zip" onChange={event => { setPath(event.target.value); setError(''); }} /></label>
      {error && <p role="alert">{error}</p>}
      <p role="status">{transferMessage(state)}</p>
      {running && <progress aria-label="传输进度" value={progressFraction(state)} max={1} />}
      <footer>
        {running ? <button type="button" onClick={() => void controller.cancel()}>取消</button> : <>
          <button type="button" onClick={close}>{finished ? '关闭' : '取消'}</button>
          <button type="submit">{finished ? '重新' : '开始'}{action}</button>
        </>}
      </footer>
    </form>
  </dialog>;
}
