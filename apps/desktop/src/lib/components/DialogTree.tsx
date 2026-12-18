/**
 * Folder-tree picker rendered inside the prompt Dialog (`control: 'tree'`).
 *
 * Used by the "移动" prompt: rows are depth-first with an indent per level, a
 * folder icon and a chevron button that expands/collapses child folders. The
 * selected row is a `<button role="option">` separate from its chevron so the
 * keyboard (Tab / arrow keys) only lands on pickable rows; clicking the
 * chevron never changes the selection or submits the dialog.
 */
import { useRef, useState, type KeyboardEvent } from 'react';
import Glyph from '../design/Glyph';
import { treeNodeValue, type FolderTreeNode } from './promptDialog';
import './DialogTree.css';

interface Props {
  label: string | null;
  nodes: readonly FolderTreeNode[];
  value: string;
  onPick: (value: string) => void;
}

const INDENT_STEP = 16;
const BASE_PADDING = 6;

export default function DialogTree({ label, nodes, value, onPick }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Folder ids whose children are hidden. Every folder starts expanded.
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set());

  const byId = new Map<number, FolderTreeNode>();
  for (const node of nodes) {
    if (node.id !== null) byId.set(node.id, node);
  }

  function hiddenUnderCollapsed(node: FolderTreeNode): boolean {
    const seen = new Set<number>();
    let parentId = node.parentId;
    while (parentId !== null && !seen.has(parentId)) {
      if (collapsed.has(parentId)) return true;
      seen.add(parentId);
      parentId = byId.get(parentId)?.parentId ?? null;
    }
    return false;
  }

  const visible = nodes.filter((node) => !hiddenUnderCollapsed(node));

  function toggle(node: FolderTreeNode): void {
    if (node.id === null || !node.hasChildren) return;
    const id = node.id;
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function optionButtons(): HTMLButtonElement[] {
    return Array.from(
      containerRef.current?.querySelectorAll<HTMLButtonElement>('.dialog-tree-option') ?? [],
    );
  }

  function moveFocus(delta: 1 | -1 | 'first' | 'last'): void {
    const buttons = optionButtons();
    if (buttons.length === 0) return;
    if (delta === 'first') {
      buttons[0].focus();
      return;
    }
    if (delta === 'last') {
      buttons[buttons.length - 1].focus();
      return;
    }
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = index < 0 ? 0 : (index + delta + buttons.length) % buttons.length;
    buttons[next].focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const row = target.closest<HTMLElement>('.dialog-tree-row');
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveFocus(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(-1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      moveFocus('first');
    } else if (event.key === 'End') {
      event.preventDefault();
      moveFocus('last');
    } else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && row) {
      const id = row.dataset.folderId;
      if (id === undefined || id === 'root') return;
      const node = byId.get(Number(id));
      if (!node || !node.hasChildren) return;
      event.preventDefault();
      const isCollapsed = collapsed.has(Number(id));
      if (event.key === 'ArrowLeft' && !isCollapsed) toggle(node);
      else if (event.key === 'ArrowRight' && isCollapsed) toggle(node);
    }
  }

  if (nodes.length === 0) {
    return (
      <div className="dialog-tree-block">
        {label && <span className="dialog-tree-caption">{label}</span>}
        <p className="dialog-tree-empty">没有可移动到的文件夹</p>
      </div>
    );
  }

  return (
    <div className="dialog-tree-block">
      {label && <span className="dialog-tree-caption">{label}</span>}
      <div
        ref={containerRef}
        className="dialog-tree"
        role="listbox"
        aria-label={label ?? '选择文件夹'}
        onKeyDown={onKeyDown}
      >
        {visible.map((node) => {
          const id = node.id;
          const rowValue = treeNodeValue(node);
          const selected = value === rowValue;
          const isRoot = id === null;
          const isCollapsed = id !== null && collapsed.has(id);
          const canToggle = id !== null && node.hasChildren;
          return (
            <div
              key={isRoot ? 'root' : `folder-${id}`}
              className={'dialog-tree-row' + (isRoot ? ' root' : '') + (selected ? ' selected' : '')}
              data-folder-id={isRoot ? 'root' : String(id)}
              style={{ paddingLeft: `${BASE_PADDING + node.depth * INDENT_STEP}px` }}
            >
              {canToggle ? (
                <button
                  type="button"
                  className="dialog-tree-toggle"
                  aria-label={isCollapsed ? `展开「${node.title}」` : `折叠「${node.title}」`}
                  aria-expanded={!isCollapsed}
                  tabIndex={-1}
                  onClick={() => toggle(node)}
                >
                  <Glyph name="chevron-right" size={12} />
                </button>
              ) : (
                <span className="dialog-tree-toggle-spacer" aria-hidden="true" />
              )}
              <button
                type="button"
                role="option"
                aria-selected={selected}
                className="dialog-tree-option"
                data-value={rowValue}
                onClick={() => onPick(rowValue)}
              >
                <Glyph name={isRoot ? 'tree' : 'folder'} size={15} />
                <span className="dialog-tree-label">{node.title}</span>
                {selected && (
                  <span className="dialog-tree-check" aria-hidden="true">
                    <Glyph name="check" size={14} />
                  </span>
                )}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
