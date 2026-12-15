import { useMemo } from 'react';
import type { NotesStore } from '../../stores/notes';
import { useStore } from '../../stores/externalStore';
import Glyph from '../../design/Glyph';
import Landscape from '../../design/Landscape';
import './WorkspaceHome.css';

export interface HomeProps {
  store: NotesStore;
  create: () => void;
  open: (id: number) => void;
  switchNote: () => void;
  commands: () => void;
}

const today = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });

function updatedLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value.slice(0, 10);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  return date.getFullYear() === now.getFullYear() ? shortDate.format(date) : date.toLocaleDateString('zh-CN');
}

export default function WorkspaceHome({ store, create, open, switchNote, commands }: HomeProps) {
  const { tree } = useStore(store);
  const recent = useMemo(() => {
    const folders = new Map(tree.filter(({ node }) => node.node_type === 'folder')
      .map(({ node }) => [node.id, node.title]));
    return tree.filter(({ node }) => node.node_type === 'note' && !node.deleted)
      .sort((first, second) => second.node.updated_at.localeCompare(first.node.updated_at))
      .slice(0, 6)
      .map(({ node }) => ({ node, folder: node.parent_id == null ? '' : folders.get(node.parent_id) }));
  }, [tree]);

  return (
    <div className="workspace-home">
      <div className="home-content">
        <header className="home-banner">
          <div className="home-landscape"><Landscape /></div>
          <time>{today.format(new Date())}</time>
          <h1>{recent.length ? '我的笔记' : '欢迎使用 Z-Notes'}</h1>
          <button className="home-create" onClick={create}><Glyph name="plus" />新建笔记</button>
        </header>
        <div className="home-actions">
          <button onClick={switchNote}><Glyph name="search" />快速打开<kbd>Ctrl P</kbd></button>
          <button onClick={commands}><Glyph name="command" />命令面板<kbd>Ctrl ⇧ P</kbd></button>
        </div>
        {recent.length ? (
          <section aria-label="最近更新">
            <h2>最近更新</h2>
            {recent.map(({ node, folder }) => (
              <button className="home-recent" key={node.id} onClick={() => open(node.id)}>
                <span className="home-file"><Glyph name="file" /></span>
                <span>{node.title || '未命名'}</span>
                <small>{folder}</small>
                <time dateTime={node.updated_at}>{updatedLabel(node.updated_at)}</time>
                <Glyph name="chevron-right" size={15} />
              </button>
            ))}
          </section>
        ) : <p>新建第一篇笔记，或在命令面板中搜索“导入”。</p>}
      </div>
    </div>
  );
}
