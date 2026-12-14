import { useLayoutEffect, useRef, useState } from 'react';
import Glyph from '../../design/Glyph';
import type { IconName } from '../../design/icon/icons';
import { NOTE_TYPE_META, NOTE_TYPE_ORDER, type NoteType } from './types';
import './noteTypes.css';

const icons: Record<NoteType, IconName> = {
  text: 'file', task: 'check', board: 'board', whiteboard: 'graph', table: 'table',
};

interface Props {
  folder: string;
  oncreate: (type: NoteType, title: string) => void;
  onclose: () => void;
}

export default function CreateNote({ folder, oncreate, onclose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const [type, setType] = useState<NoteType>('text');
  const label = type === 'text' ? '笔记' : NOTE_TYPE_META[type].label;
  const fallback = '未命名' + label;

  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    name.current?.focus();
    return () => panel.close();
  }, []);

  return (
    <dialog className="create-note" ref={dialog} aria-label="新建笔记" onCancel={onclose}>
      <form onSubmit={event => {
        event.preventDefault();
        oncreate(type, name.current?.value.trim() || fallback);
      }}>
        <header>
          <h2>新建笔记</h2>
          <button type="button" aria-label="关闭" onClick={onclose}><Glyph name="close" /></button>
        </header>
        <div className="create-location"><Glyph name="folder" size={16} /><span title={folder}>{folder}</span></div>
        <input ref={name} aria-label="笔记标题" placeholder={fallback} />
        <fieldset>
          <legend>笔记类型</legend>
          {NOTE_TYPE_ORDER.map(kind => (
            <label key={kind}>
              <input type="radio" name="kind" value={kind} checked={type === kind} onChange={() => setType(kind)} />
              <Glyph name={icons[kind]} size={20} />
              <span>{NOTE_TYPE_META[kind].label}<small>{NOTE_TYPE_META[kind].description}</small></span>
              {type === kind && <Glyph name="check" />}
            </label>
          ))}
        </fieldset>
        <footer>
          <button type="button" onClick={onclose}>取消</button>
          <button type="submit">创建{label}</button>
        </footer>
      </form>
    </dialog>
  );
}
