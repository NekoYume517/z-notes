import { Fragment, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import Glyph from '../../design/Glyph';
import './EditorContextMenu.css';
import {
  EDITOR_CONTEXT_MENU_FALLBACK_HEIGHT,
  EDITOR_CONTEXT_MENU_WIDTH,
  clampContextMenuPosition,
  contextMenuKeyAction,
  firstEnabledItemIndex,
  flattenEditorContextMenu,
  nextEnabledItemIndex,
  type EditorContextMenuCommand,
  type EditorContextMenuGroup,
} from './contextMenu';

export type EditorContextMenuCloseReason = 'dismiss' | 'outside' | 'resize';

interface Props {
  x: number;
  y: number;
  groups: EditorContextMenuGroup[];
  oncommand: (command: EditorContextMenuCommand) => void;
  onclose: (reason: EditorContextMenuCloseReason) => void;
}

function viewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1024, height: 768 };
  return {
    width: window.innerWidth || 1024,
    height: window.innerHeight || 768,
  };
}

export default function EditorContextMenu({ x, y, groups, oncommand, onclose }: Props) {
  const menu = useRef<HTMLDivElement>(null);
  const items = flattenEditorContextMenu(groups);
  const [active, setActive] = useState(() => firstEnabledItemIndex(items));
  const [position, setPosition] = useState(() => {
    const viewport = viewportSize();
    return clampContextMenuPosition(
      x,
      y,
      EDITOR_CONTEXT_MENU_WIDTH,
      EDITOR_CONTEXT_MENU_FALLBACK_HEIGHT,
      viewport.width,
      viewport.height,
    );
  });
  // Keep the latest close callback reachable from the window/document
  // listeners without re-subscribing (and without stale closures).
  const closeRef = useRef(onclose);
  closeRef.current = onclose;

  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    const viewport = viewportSize();
    const width = element.offsetWidth || EDITOR_CONTEXT_MENU_WIDTH;
    const height = element.offsetHeight || EDITOR_CONTEXT_MENU_FALLBACK_HEIGHT;
    setPosition(clampContextMenuPosition(x, y, width, height, viewport.width, viewport.height));
  }, [x, y]);

  useLayoutEffect(() => {
    function onPointerDown(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Node && menu.current?.contains(target)) return;
      closeRef.current('outside');
    }
    function onResize() {
      closeRef.current('resize');
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  useLayoutEffect(() => {
    const activeItem = menu.current?.querySelector<HTMLElement>('.znote-context-menu-item.active');
    activeItem?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const action = contextMenuKeyAction(event.key);
    if (action === 'next' || action === 'prev') {
      event.preventDefault();
      const step = action === 'next' ? 1 : -1;
      setActive((current) => nextEnabledItemIndex(items, current, step));
      return;
    }
    if (action === 'activate') {
      event.preventDefault();
      const item = items[active];
      if (item && !item.disabled) oncommand(item.id);
      return;
    }
    if (action === 'close') {
      event.preventDefault();
      event.stopPropagation();
      onclose('dismiss');
    }
  }

  let flatIndex = -1;
  return (
    <div
      className="znote-context-menu"
      ref={menu}
      style={position}
      role="menu"
      aria-label="编辑菜单"
      tabIndex={-1}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={handleKeyDown}
    >
      {groups.map((group, groupIndex) => (
        <Fragment key={group.id}>
          {groupIndex > 0 && <div className="znote-context-menu-separator" role="separator" />}
          <div className="znote-context-menu-group" role="group" aria-label={group.label}>
            {group.items.map((item) => {
              flatIndex += 1;
              const index = flatIndex;
              const checked = item.checked === true;
              return (
                <button
                  key={item.id}
                  type="button"
                  role={item.checkable ? 'menuitemcheckbox' : 'menuitem'}
                  aria-checked={item.checkable ? checked : undefined}
                  aria-disabled={item.disabled ? true : undefined}
                  disabled={item.disabled === true}
                  tabIndex={-1}
                  data-context-command={item.id}
                  className={
                    'znote-context-menu-item' +
                    (index === active ? ' active' : '') +
                    (item.danger ? ' danger' : '') +
                    (checked ? ' checked' : '')
                  }
                  title={item.disabled ? item.disabledReason : item.title}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => {
                    if (!item.disabled) setActive(index);
                  }}
                  onClick={() => {
                    if (!item.disabled) oncommand(item.id);
                  }}
                >
                  <span className="znote-context-menu-icon" aria-hidden="true">
                    <Glyph name={item.icon} size={16} />
                  </span>
                  <span className="znote-context-menu-label">{item.label}</span>
                  {item.shortcut && (
                    <kbd className="znote-context-menu-shortcut" aria-hidden="true">
                      {item.shortcut}
                    </kbd>
                  )}
                  <span className="znote-context-menu-check" aria-hidden="true">
                    {item.checkable && checked && <Glyph name="check" size={14} />}
                  </span>
                </button>
              );
            })}
          </div>
        </Fragment>
      ))}
    </div>
  );
}
