import { useMemo } from 'react';
import type { NotesStore } from '../../stores/notes';
import { useStore } from '../../stores/externalStore';
import Glyph from '../../design/Glyph';
import './WorkspaceHome.css';

export interface HomeProps {
  store: NotesStore;
  activeNoteId: number | null;
  create: () => void;
  open: (id: number) => void;
}

const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });

function updatedLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value.slice(0, 10);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  return date.getFullYear() === now.getFullYear()
    ? shortDate.format(date)
    : date.toLocaleDateString('zh-CN');
}

/**
 * Home tab, left half of the opening split view: every note ordered by its
 * latest edit. Clicking a row opens it in the persistent editor pane on the
 * right, so the landing screen doubles as a quick-resume list.
 */
export default function WorkspaceHome({ store, activeNoteId, create, open }: HomeProps) {
  const { tree } = useStore(store);
  const recent = useMemo(() => {
    const byId = new Map(tree.map(({ node }) => [node.id, node]));
    function folderPath(parentId: number | null): string {
      const titles: string[] = [];
      let current = parentId;
      const seen = new Set<number>();
      while (current !== null && !seen.has(current)) {
        seen.add(current);
        const node = byId.get(current);
        if (!node) break;
        titles.unshift(node.title || '未命名');
        current = node.parent_id ?? null;
      }
      return titles.length ? titles.join(' / ') : '根目录';
    }
    return tree
      .filter(({ node }) => node.node_type === 'note' && !node.deleted)
      .sort(
        (first, second) =>
          second.node.updated_at.localeCompare(first.node.updated_at) ||
          second.node.id - first.node.id,
      )
      .map(({ node }) => ({
        node,
        path: folderPath(node.parent_id ?? null),
      }));
  }, [tree]);

  return (
    <section className="home-recent-pane" aria-label="最近编辑">
      <header className="home-pane-head">
        <div>
          <h1>最近编辑</h1>
          <p>按最近修改排序，点击接着写</p>
        </div>
        <span className="home-count">{recent.length} 篇</span>
      </header>
      {recent.length ? (
        <div className="home-list" role="list">
          {recent.map(({ node, path }) => {
            const title = node.title || '未命名';
            const active = activeNoteId === node.id;
            return (
              <button
                key={node.id}
                type="button"
                role="listitem"
                className={'home-note' + (active ? ' selected' : '')}
                aria-current={active ? 'page' : undefined}
                onClick={() => open(node.id)}
              >
                <span className="home-note-icon" aria-hidden="true">
                  <Glyph name="file" size={16} />
                </span>
                <span className="home-note-main">
                  <strong title={title}>{title}</strong>
                  <small title={path}>{path}</small>
                </span>
                <time dateTime={node.updated_at}>{updatedLabel(node.updated_at)}</time>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="home-empty">
          <span className="home-empty-icon" aria-hidden="true">
            <Glyph name="file" size={22} />
          </span>
          <strong>还没有笔记</strong>
          <p>新建第一篇笔记开始记录。</p>
          <button type="button" className="home-new" onClick={create}>
            <Glyph name="plus" size={15} />
            新建笔记
          </button>
        </div>
      )}
    </section>
  );
}
