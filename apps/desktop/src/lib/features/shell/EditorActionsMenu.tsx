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
import { EXPORT_FORMATS, type ExportFormat } from '../export/note/formats';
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
  /** Export the open note in the chosen format (menu item "导出为"). */
  onExportNote?: (format: ExportFormat) => void;
  exportDisabled?: boolean;
  exportDisabledReason?: string;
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
  hasSubmenu?: boolean;
  onSelect: () => void;
}

const FALLBACK_WIDTH = 200;
const FALLBACK_HEIGHT = 190;
const SUBMENU_FALLBACK_WIDTH = 200;
const SUBMENU_FALLBACK_HEIGHT = 190;
const GAP = 6;
const SUBMENU_GAP = 4;

function viewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1024, height: 768 };
  return {
    width: window.innerWidth || 1024,
    height: window.innerHeight || 768,
  };
}

function nextEnabled(
  items: readonly unknown[],
  from: number,
  delta: number,
): number {
  if (items.length === 0) return -1;
  let index = from;
  for (let step = 0; step < items.length; step += 1) {
    index = (index + delta + items.length) % items.length;
    const item = items[index] as { disabled?: boolean } | undefined;
    if (!item?.disabled) return index;
  }
  return from;
}

/**
 * The editor header's "…" overflow menu. It uses the exact same panel, row,
 * checked-state, elevation and reveal animation as the editor right-click
 * context menu, anchored under the trigger and clamped to the viewport.
 * "导出为" opens a second-level format menu on hover, click or ArrowRight.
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
  onExportNote,
  exportDisabled = false,
  exportDisabledReason = '',
}: EditorActionsMenuProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [submenuActive, setSubmenuActive] = useState(0);
  const [submenuPosition, setSubmenuPosition] = useState({ left: 0, top: 0 });
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const exportRow = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const submenuId = useId();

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
      id: 'export',
      label: '导出为',
      icon: 'export',
      disabled: exportDisabled || !onExportNote,
      title: exportDisabled ? exportDisabledReason || '当前无法导出' : '导出为其他格式',
      hasSubmenu: true,
      onSelect: () => {},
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
        setSubmenuOpen(false);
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

  useLayoutEffect(() => {
    if (!open || !submenuOpen) return;
    const anchor = exportRow.current;
    const element = submenu.current;
    if (!anchor || !element) return;
    function place() {
      const rowRect = anchor!.getBoundingClientRect();
      const menuRect = menu.current?.getBoundingClientRect();
      const width = element!.offsetWidth || SUBMENU_FALLBACK_WIDTH;
      const height = element!.offsetHeight || SUBMENU_FALLBACK_HEIGHT;
      const viewport = viewportSize();
      const menuRight = menuRect?.right ?? rowRect.right;
      const menuLeft = menuRect?.left ?? rowRect.left;
      let left = menuRight + SUBMENU_GAP;
      if (left + width > viewport.width - 4) {
        const flipped = menuLeft - width - SUBMENU_GAP;
        left = flipped >= 4 ? flipped : viewport.width - width - 4;
      }
      setSubmenuPosition(
        clampContextMenuPosition(
          left,
          rowRect.top,
          width,
          height,
          viewport.width,
          viewport.height,
        ),
      );
    }
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open, submenuOpen, position.left, position.top]);

  function close(refocus = false) {
    setOpen(false);
    setSubmenuOpen(false);
    if (refocus) trigger.current?.focus();
  }

  function openSubmenu(index = 0) {
    const exportItem = items.find((item) => item.id === 'export');
    if (!exportItem || exportItem.disabled) return;
    setSubmenuOpen(true);
    setSubmenuActive(index);
  }

  function chooseFormat(index: number) {
    const format = EXPORT_FORMATS[index];
    if (!format) return;
    close(true);
    onExportNote?.(format.id);
  }

  function choose(item: ActionItem) {
    if (item.disabled) return;
    if (item.hasSubmenu) {
      openSubmenu(0);
      return;
    }
    close(true);
    item.onSelect();
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const action = contextMenuKeyAction(event.key);
    if (submenuOpen) {
      if (action === 'up' || action === 'down') {
        setSubmenuActive(
          nextEnabled(EXPORT_FORMATS, submenuActive, action === 'down' ? 1 : -1),
        );
      } else if (action === 'activate') {
        chooseFormat(submenuActive);
      } else if (event.key === 'ArrowLeft' || event.key === 'Escape') {
        setSubmenuOpen(false);
      } else if (event.key === 'Tab') {
        close(true);
      } else {
        return;
      }
      event.preventDefault();
      return;
    }
    if (action === 'up' || action === 'down') {
      const next = nextEnabled(items, active, action === 'down' ? 1 : -1);
      setActive(next);
      if (items[next] && !items[next].hasSubmenu) setSubmenuOpen(false);
    } else if (action === 'right') {
      const item = items[active];
      if (!item?.hasSubmenu || item.disabled) return;
      openSubmenu(0);
    } else if (action === 'activate') {
      const item = items[active];
      if (!item || item.disabled) return;
      choose(item);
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
          setSubmenuOpen(false);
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
                  ref={item.id === 'export' ? exportRow : undefined}
                  type="button"
                  role={item.checkable ? 'menuitemcheckbox' : 'menuitem'}
                  aria-checked={item.checkable ? item.checked : undefined}
                  aria-haspopup={item.hasSubmenu ? 'menu' : undefined}
                  aria-expanded={item.hasSubmenu ? submenuOpen : undefined}
                  aria-controls={item.hasSubmenu && submenuOpen ? submenuId : undefined}
                  tabIndex={-1}
                  data-active={item.checked || undefined}
                  disabled={item.disabled}
                  title={item.title}
                  className={
                    'znote-context-menu-item znote-context-menu-item-vertical' +
                    (index === active ? ' active' : '') +
                    (item.checked ? ' checked' : '') +
                    (item.hasSubmenu ? ' has-submenu' : '')
                  }
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseOver={(event) => {
                    const related = event.relatedTarget as Node | null;
                    if (related && event.currentTarget.contains(related)) return;
                    setActive(index);
                    if (item.hasSubmenu && !item.disabled) {
                      openSubmenu(0);
                    } else {
                      setSubmenuOpen(false);
                    }
                  }}
                  onClick={() => choose(item)}
                >
                  <span className="znote-context-menu-icon" aria-hidden="true">
                    <Glyph name={item.icon} size={16} />
                  </span>
                  <span className="znote-context-menu-label">{item.label}</span>
                  {item.hasSubmenu && (
                    <span className="znote-context-menu-submenu-arrow" aria-hidden="true">
                      <Glyph name="chevron-right" size={14} />
                    </span>
                  )}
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
      {open && submenuOpen && (
        <div
          className="znote-context-menu editor-actions-submenu"
          id={submenuId}
          ref={submenu}
          style={submenuPosition}
          role="menu"
          aria-label="导出格式"
          tabIndex={-1}
          onContextMenu={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
          onKeyDown={handleMenuKeyDown}
        >
          <div className="znote-context-menu-group znote-context-menu-group-list">
            {EXPORT_FORMATS.map((format, index) => (
              <button
                key={format.id}
                type="button"
                role="menuitem"
                tabIndex={-1}
                data-export-format={format.id}
                title={`导出为 ${format.label}`}
                className={
                  'znote-context-menu-item znote-context-menu-item-vertical' +
                  (index === submenuActive ? ' active' : '')
                }
                onMouseDown={(event) => event.preventDefault()}
                onMouseOver={() => setSubmenuActive(index)}
                onClick={() => chooseFormat(index)}
              >
                <span className="znote-context-menu-icon" aria-hidden="true">
                  <Glyph name="file" size={16} />
                </span>
                <span className="znote-context-menu-label">{format.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
