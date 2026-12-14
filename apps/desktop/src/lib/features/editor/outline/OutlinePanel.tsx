import { flattenOutline, type OutlineItem } from './headings';
import './OutlinePanel.css';

interface Props {
  items: readonly OutlineItem[];
  activeId?: string | null;
  onselect?: (item: OutlineItem) => void;
  ariaLabel?: string;
}

export default function OutlinePanel({ items, activeId, onselect, ariaLabel = '大纲' }: Props) {
  const rows = flattenOutline(items);
  return (
    <nav className="outline" aria-label={ariaLabel}>
      <header>大纲 <small aria-label={`${rows.length} 个标题`}>{rows.length}</small></header>
      {!rows.length && <p>还没有标题</p>}
      <ul>
        {rows.map(row => (
          <li key={row.item.id}>
            <button type="button" style={{ paddingInlineStart: 10 + row.depth * 14 }}
              aria-current={row.item.id === activeId ? 'location' : undefined}
              title={row.item.text || '未命名标题'} onClick={() => onselect?.(row.item)}>
              <small aria-hidden="true">H{row.item.level}</small>
              <span>{row.item.text || '未命名标题'}</span>
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}
