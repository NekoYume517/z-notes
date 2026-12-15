import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import Glyph from '../../design/Glyph';
import type { IconName } from '../../design/icon/icons';
import { clampContextMenuPosition, contextMenuKeyAction } from '../editor/contextMenu';
import '../editor/EditorContextMenu.css';
import './EditorActionsMenu.css';

export interface EditorActionsMenuProps {
  sourceView: boolean;
  sourceTitle: string;
  detailOpen: boolean;
  shareDisabled: boolean;
  shareDisabledReason: string;
  fullWidth: boolean;
  onToggleSource: () => void;
  onToggleDetail: () => void;
  onOpenShare: () => void;
  onToggleFullWidth: () => void;
}

interface ActionItem {
  id: string;
  label: string;
  icon: IconName;
  checkable?: boolean;
  checked?: boolean;
  disabled?: boolean;
  title?: string;
  dividerBefore?: boolean;
  onSelect: () => void;
}

const FALLBACK_WIDTH = 200;
const FALLBACK_HEIGHT = 190;
const GAP = 6;

function viewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1024, height: 768 };
  return {
    width: window.innerWidth || 1024,
    height: window.innerHeight || 768,
  };
}

function nextEnabled(items: ActionItem[], from: number, delta: number): number {
  if (items.length === 0) return -1;
  let index = from;
  for (let step = 0; step < items.length; step += 1) {
    index = (index + delta + items.length) % items.length;
    if (!items[index].disabled) return index;
  }
  return from;
}

/**
 * The editor header's "…" overflow menu. It uses the exact same panel, row,
 * checked-state, elevation and reveal animation as the editor right-click
 * context menu, anchored under the trigger and clamped to the viewport.
 */
export default function EditorActionsMenu({
  sourceView,
  sourceTitle,
  detailOpen,
  shareDisabled,
  shareDisabledReason,
  fullWidth,
  onToggleSource,
  onToggleDetail,
  onOpenShare,
  onToggleFullWidth,
}: EditorActionsMenuProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const items: ActionItem[] = [
    {
      id: 'source',
      label: '源码',
      icon: 'codeblock',
      checkable: true,
      checked: sourceView,
      title: sourceTitle,
      onSelect: onToggleSource,
    },
    {
      id: 'detail',
      label: '详情',
      icon: 'columns',
      checkable: true,
      checked: detailOpen,
      title: detailOpen ? '收起详情栏' : '展开详情栏',
      onSelect: onToggleDetail,
    },
    {
      id: 'share',
      label: '分享…',
      icon: 'share',
      disabled: shareDisabled,
      title: shareDisabled ? shareDisabledReason : '分享这篇笔记',
      onSelect: onOpenShare,
    },
    {
      id: 'fullwidth',
      label: '全宽',
      icon: 'focus',
      checkable: true,
      checked: fullWidth,
      title: fullWidth ? '恢复居中阅读列' : '让正文铺满可用宽度',
      dividerBefore: true,
      onSelect: onToggleFullWidth,
    },
  ];

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) {
        setOpen(false);
      }
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const anchor = trigger.current;
    const element = menu.current;
    if (!anchor || !element) return;
    element.focus({ preventScroll: true });
    function measure() {
      const rect = anchor!.getBoundingClientRect();
      const width = element!.offsetWidth || FALLBACK_WIDTH;
      const height = element!.offsetHeight || FALLBACK_HEIGHT;
      const viewport = viewportSize();
      setPosition(
        clampContextMenuPosition(
          rect.right - width,
          rect.bottom + GAP,
          width,
          height,
          viewport.width,
          viewport.height,
        ),
      );
    }
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open]);

  function close(refocus = false) {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  }

  function choose(item: ActionItem) {
    if (item.disabled) return;
    close(true);
    item.onSelect();
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const action = contextMenuKeyAction(event.key);
    if (action === 'up' || action === 'down') {
      setActive(nextEnabled(items, active, action === 'down' ? 1 : -1));
    } else if (action === 'activate') {
      const item = items[active];
      if (item && !item.disabled) choose(item);
    } else if (action === 'close') {
      close(true);
    } else {
      return;
    }
    event.preventDefault();
  }

  return (
    <div className="editor-actions" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="editor-action editor-actions-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label="更多操作"
        title="更多操作"
        onClick={() => {
          if (open) {
            close(true);
            return;
          }
          setActive(nextEnabled(items, items.length - 1, 1));
          setOpen(true);
        }}
      >
        <Glyph name="more" size={20} />
      </button>
      {open && (
        <div
          className="znote-context-menu editor-actions-menu"
          id={menuId}
          ref={menu}
          style={position}
          role="menu"
          aria-label="笔记操作"
          tabIndex={-1}
          onContextMenu={(event) => event.preventDefault()}
          onKeyDown={handleMenuKeyDown}
        >
          <div className="znote-context-menu-group znote-context-menu-group-list">
            {items.map((item, index) => (
              <Fragment key={item.id}>
                {item.dividerBefore && (
                  <div className="znote-context-menu-separator" role="separator" />
                )}
                <button
                  type="button"
                  role={item.checkable ? 'menuitemcheckbox' : 'menuitem'}
                  aria-checked={item.checkable ? item.checked : undefined}
                  tabIndex={-1}
                  data-active={item.checked || undefined}
                  disabled={item.disabled}
                  title={item.title}
                  className={
                    'znote-context-menu-item znote-context-menu-item-vertical' +
                    (index === active ? ' active' : '') +
                    (item.checked ? ' checked' : '')
                  }
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => choose(item)}
                >
                  <span className="znote-context-menu-icon" aria-hidden="true">
                    <Glyph name={item.icon} size={16} />
                  </span>
                  <span className="znote-context-menu-label">{item.label}</span>
                  {item.checkable && item.checked && (
                    <span className="znote-context-menu-check" aria-hidden="true">
                      <Glyph name="check" size={14} />
                    </span>
                  )}
                </button>
              </Fragment>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
