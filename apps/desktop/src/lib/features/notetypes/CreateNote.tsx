import { useLayoutEffect, useRef } from 'react';
import Glyph from '../../design/Glyph';
import './noteTypes.css';

interface Props {
  folder: string;
  oncreate: (title: string) => void;
  onclose: () => void;
}

/** Name-and-location dialog for a new note. Every note uses the default editor. */
export default function CreateNote({ folder, oncreate, onclose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const name = useRef<HTMLInputElement>(null);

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
        oncreate(name.current?.value.trim() || '未命名笔记');
      }}>
        <header>
          <h2>新建笔记</h2>
          <button type="button" aria-label="关闭" onClick={onclose}><Glyph name="close" /></button>
        </header>
        <div className="create-location"><Glyph name="folder" size={16} /><span title={folder}>{folder}</span></div>
        <input ref={name} aria-label="笔记标题" placeholder="未命名笔记" />
        <footer>
          <button type="button" onClick={onclose}>取消</button>
          <button type="submit">创建笔记</button>
        </footer>
      </form>
    </dialog>
  );
}
