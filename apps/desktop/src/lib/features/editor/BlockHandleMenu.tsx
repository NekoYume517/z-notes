/**
 * Popover menu opened from the block gutter handle.
 *
 * Groups: turn the block into another kind (正文 / 标题 1–6 / lists / quote /
 * code / callout / details), then block actions (move up/down, duplicate,
 * delete, insert a paragraph before/after). Anchored to the handle and clamped
 * inside the viewport, using the shared context-menu design tokens.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import Glyph from '../../design/Glyph';
import type { IconName } from '../../design/icon/icons';
import { clampContextMenuPosition } from './contextMenu';
import type { BlockConvertTarget } from './blockOps';

export type BlockMenuAction =
  | { kind: 'convert'; target: BlockConvertTarget }
  | { kind: 'move'; direction: -1 | 1 }
  | { kind: 'duplicate' }
  | { kind: 'delete' }
  | { kind: 'insert'; where: 'before' | 'after' }
  | { kind: 'copy-link' }
  | { kind: 'copy-embed' };

interface MenuItem {
  id: string;
  label: string;
  icon: IconName;
  shortcut?: string;
  danger?: boolean;
  action: BlockMenuAction;
}

interface MenuGroup {
  label: string;
  items: readonly MenuItem[];
}

const CONVERT_ITEMS: readonly MenuItem[] = [
  { id: 'paragraph', label: '正文', icon: 'paragraph', action: { kind: 'convert', target: 'paragraph' } },
  { id: 'h1', label: '标题 1', icon: 'h1', action: { kind: 'convert', target: 'h1' } },
  { id: 'h2', label: '标题 2', icon: 'h2', action: { kind: 'convert', target: 'h2' } },
  { id: 'h3', label: '标题 3', icon: 'h3', action: { kind: 'convert', target: 'h3' } },
  { id: 'h4', label: '标题 4', icon: 'h4', action: { kind: 'convert', target: 'h4' } },
  { id: 'h5', label: '标题 5', icon: 'h5', action: { kind: 'convert', target: 'h5' } },
  { id: 'h6', label: '标题 6', icon: 'h6', action: { kind: 'convert', target: 'h6' } },
  { id: 'bullet', label: '无序列表', icon: 'bullet', action: { kind: 'convert', target: 'bullet' } },
  { id: 'ordered', label: '有序列表', icon: 'ordered', action: { kind: 'convert', target: 'ordered' } },
  { id: 'task', label: '任务列表', icon: 'task', action: { kind: 'convert', target: 'task' } },
  { id: 'quote', label: '引用', icon: 'quote', action: { kind: 'convert', target: 'quote' } },
  { id: 'code', label: '代码块', icon: 'codeblock', action: { kind: 'convert', target: 'code' } },
  { id: 'callout', label: '提示框', icon: 'callout', action: { kind: 'convert', target: 'callout' } },
  { id: 'details', label: '折叠块', icon: 'details-toggle', action: { kind: 'convert', target: 'details' } },
];

const ACTION_ITEMS: readonly MenuItem[] = [
  { id: 'move-up', label: '上移', icon: 'arrow-up', shortcut: 'Alt+↑', action: { kind: 'move', direction: -1 } },
  { id: 'move-down', label: '下移', icon: 'arrow-down', shortcut: 'Alt+↓', action: { kind: 'move', direction: 1 } },
  { id: 'duplicate', label: '创建副本', icon: 'copy', action: { kind: 'duplicate' } },
  { id: 'copy-link', label: '复制块链接', icon: 'link', action: { kind: 'copy-link' } },
  { id: 'copy-embed', label: '复制嵌入', icon: 'attachment', action: { kind: 'copy-embed' } },
  { id: 'insert-before', label: '在上方插入段落', icon: 'plus', action: { kind: 'insert', where: 'before' } },
  { id: 'insert-after', label: '在下方插入段落', icon: 'plus', action: { kind: 'insert', where: 'after' } },
  { id: 'delete', label: '删除', icon: 'trash', danger: true, action: { kind: 'delete' } },
];

const MENU_GROUPS: readonly MenuGroup[] = [
  { label: '转换为', items: CONVERT_ITEMS },
  { label: '块操作', items: ACTION_ITEMS },
];

const MENU_WIDTH = 220;
const MENU_FALLBACK_HEIGHT = 560;

interface Props {
  anchor: DOMRect;
  blockPos: number;
  onaction: (action: BlockMenuAction, blockPos: number) => void;
  onclose: () => void;
}

function viewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1024, height: 768 };
  return {
    width: window.innerWidth || 1024,
    height: window.innerHeight || 768,
  };
}

export default function BlockHandleMenu({ anchor, blockPos, onaction, onclose }: Props) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState(() => {
    const viewport = viewportSize();
    return clampContextMenuPosition(
      anchor.right + 6,
      anchor.top - 4,
      MENU_WIDTH,
      MENU_FALLBACK_HEIGHT,
      viewport.width,
      viewport.height,
    );
  });
  const [active, setActive] = useState(0);
  const flat = MENU_GROUPS.flatMap((group) => group.items);
  const closeRef = useRef(onclose);
  closeRef.current = onclose;

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) return;
    const viewport = viewportSize();
    const width = element.offsetWidth || MENU_WIDTH;
    const height = element.offsetHeight || MENU_FALLBACK_HEIGHT;
    setPosition(
      clampContextMenuPosition(
        anchor.right + 6,
        anchor.top - 4,
        width,
        height,
        viewport.width,
        viewport.height,
      ),
    );
    element.focus({ preventScroll: true });
  }, [anchor.left, anchor.top, anchor.right, anchor.bottom]);

  useEffect(() => {
    function onPointerDown(event: PointerEvent): void {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      closeRef.current();
    }
    function onKeyDown(event: globalThis.KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((index) => (index + 1) % flat.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((index) => (index - 1 + flat.length) % flat.length);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const item = flat[active];
      if (item) onaction(item.action, blockPos);
    }
  }

  let flatIndex = -1;
  return (
    <div
      ref={menuRef}
      className="znote-block-menu"
      role="menu"
      aria-label="块菜单"
      tabIndex={-1}
      style={{ left: position.left, top: position.top }}
      onKeyDown={handleKeyDown}
    >
      {MENU_GROUPS.map((group, groupIndex) => (
        <div key={group.label} className="znote-block-menu-group" role="group" aria-label={group.label}>
          {groupIndex > 0 && <div className="znote-block-menu-separator" role="separator" />}
          <div className="znote-block-menu-heading">{group.label}</div>
          {group.items.map((item) => {
            flatIndex += 1;
            const index = flatIndex;
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className={
                  'znote-block-menu-item' +
                  (index === active ? ' active' : '') +
                  (item.danger ? ' danger' : '')
                }
                data-block-action={item.id}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => onaction(item.action, blockPos)}
              >
                <span className="znote-block-menu-icon" aria-hidden="true">
                  <Glyph name={item.icon} size={16} />
                </span>
                <span className="znote-block-menu-label">{item.label}</span>
                {item.shortcut && <kbd className="znote-block-menu-shortcut">{item.shortcut}</kbd>}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}
