import { useState } from 'react';
import Glyph from '../../../design/Glyph';
import { flattenOutline, outlineContainsId, type OutlineItem } from './headings';
import './OutlinePanel.css';

interface Props {
  items: readonly OutlineItem[];
  activeId?: string | null;
  onselect?: (item: OutlineItem) => void;
  ariaLabel?: string;
}

/**
 * Document outline panel.
 *
 * Headings form a collapsible tree: a heading with sub-headings carries a
 * chevron toggle (rotates down when expanded) that hides/shows its descendants
 * without changing `activeId`, and a collapsed branch whose subtree contains
 * the active section keeps a subtle accent marker so the reader can still see
 * where they are.
 */
export default function OutlinePanel({ items, activeId, onselect, ariaLabel = '大纲' }: Props) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const total = flattenOutline(items).length;
  const rows = flattenOutline(items, collapsed);

  function toggle(id: string): void {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <nav className="outline" aria-label={ariaLabel}>
      <header>
        大纲 <small aria-label={`${total} 个标题`}>{total}</small>
      </header>
      {!rows.length && <p>还没有标题</p>}
      <ul>
        {rows.map((row) => {
          const hasChildren = row.item.children.length > 0;
          const isCollapsed = collapsed.has(row.item.id);
          const label = row.item.text || '未命名标题';
          const containsActive = outlineContainsId(row.item, activeId ?? null);
          return (
            <li
              key={row.item.id}
              className={'outline-row' + (containsActive ? ' contains-active' : '')}
              style={{ paddingInlineStart: row.depth * 14 }}
              onKeyDown={(event) => {
                if (!hasChildren) return;
                if (event.key === 'ArrowRight' && isCollapsed) {
                  event.preventDefault();
                  toggle(row.item.id);
                } else if (event.key === 'ArrowLeft' && !isCollapsed) {
                  event.preventDefault();
                  toggle(row.item.id);
                }
              }}
            >
              {hasChildren ? (
                <button
                  type="button"
                  className={'outline-toggle' + (isCollapsed ? '' : ' open')}
                  aria-label={isCollapsed ? `展开「${label}」` : `折叠「${label}」`}
                  aria-expanded={!isCollapsed}
                  title={isCollapsed ? '展开' : '折叠'}
                  onClick={() => toggle(row.item.id)}
                >
                  <Glyph name="chevron-right" size={12} />
                </button>
              ) : (
                <span className="outline-toggle-spacer" aria-hidden="true" />
              )}
              <button
                type="button"
                className="outline-label"
                aria-current={row.item.id === activeId ? 'location' : undefined}
                title={label}
                onClick={() => onselect?.(row.item)}
              >
                <small aria-hidden="true">H{row.item.level}</small>
                <span>{label}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
