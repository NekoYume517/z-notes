import { memo, useCallback, useMemo, useState } from 'react';
import Glyph from '../../../design/Glyph';
import { flattenOutline, outlineContainsId, type OutlineItem, type OutlineRow } from './headings';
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
interface RowProps {
  row: OutlineRow;
  activeId: string | null;
  collapsed: boolean;
  containsActive: boolean;
  onToggle: (id: string) => void;
  onselect?: (item: OutlineItem) => void;
}

/** Memoized single outline row: an active-heading change only touches the
 *  rows whose highlight/ancestor marker actually changed. */
const OutlineRowView = memo(function OutlineRowView({
  row,
  activeId,
  collapsed,
  containsActive,
  onToggle,
  onselect,
}: RowProps) {
  const hasChildren = row.item.children.length > 0;
  const label = row.item.text || '未命名标题';
  return (
    <li
      className={'outline-row' + (containsActive ? ' contains-active' : '')}
      style={{ paddingInlineStart: row.depth * 14 }}
      onKeyDown={(event) => {
        if (!hasChildren) return;
        if (event.key === 'ArrowRight' && collapsed) {
          event.preventDefault();
          onToggle(row.item.id);
        } else if (event.key === 'ArrowLeft' && !collapsed) {
          event.preventDefault();
          onToggle(row.item.id);
        }
      }}
    >
      {hasChildren ? (
        <button
          type="button"
          className={'outline-toggle' + (collapsed ? '' : ' open')}
          aria-label={collapsed ? `展开「${label}」` : `折叠「${label}」`}
          aria-expanded={!collapsed}
          title={collapsed ? '展开' : '折叠'}
          onClick={() => onToggle(row.item.id)}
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
});

function OutlinePanel({ items, activeId, onselect, ariaLabel = '大纲' }: Props) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  // Memoize the flattening: large documents can hold hundreds of headings and
  // parent re-renders (or an active-row change) must not re-walk the tree.
  const total = useMemo(() => flattenOutline(items).length, [items]);
  const rows = useMemo(() => flattenOutline(items, collapsed), [items, collapsed]);

  const toggle = useCallback((id: string): void => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  return (
    <nav className="outline" aria-label={ariaLabel}>
      <header>
        大纲 <small aria-label={`${total} 个标题`}>{total}</small>
      </header>
      {!rows.length && <p>还没有标题</p>}
      <ul>
        {rows.map((row) => (
          <OutlineRowView
            key={row.item.id}
            row={row}
            activeId={activeId ?? null}
            collapsed={collapsed.has(row.item.id)}
            containsActive={outlineContainsId(row.item, activeId ?? null)}
            onToggle={toggle}
            onselect={onselect}
          />
        ))}
      </ul>
    </nav>
  );
}

export default memo(OutlinePanel);
