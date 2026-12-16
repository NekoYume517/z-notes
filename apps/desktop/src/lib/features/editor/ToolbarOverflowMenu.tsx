import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import Glyph from '../../design/Glyph';
import type { IconName } from '../../design/icon/icons';
import { clampContextMenuPosition, contextMenuKeyAction } from './contextMenu';
import type { ToolbarOrientation } from './toolbarPosition';
import './EditorContextMenu.css';
import './ToolbarOverflowMenu.css';

export interface ToolbarMenuEntry {
  key: IconName;
  label: string;
  /** Present only for toggle tools; true shows the checked state. */
  active?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  badge?: number;
}

export interface ToolbarMenuGroup {
  label: string;
  items: ToolbarMenuEntry[];
}

interface Props {
  /** Trigger button rectangle the menu anchors to. */
  anchor: { left: number; right: number; top: number; bottom: number };
  orientation: ToolbarOrientation;
  groups: ToolbarMenuGroup[];
  onselect: (key: IconName) => void;
  onclose: () => void;
}

const FALLBACK_WIDTH = 200;
const FALLBACK_HEIGHT = 240;
const GAP = 6;

function viewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1024, height: 768 };
  return {
    width: window.innerWidth || 1024,
    height: window.innerHeight || 768,
  };
}

/**
 * Popup for tools collapsed by the format-toolbar overflow (and the compact
 * way back to them). It deliberately reuses the editor context-menu panel
 * classes, row layout, viewport clamping, keyboard model and reveal motion so
 * the two menus feel identical.
 */
export default function ToolbarOverflowMenu({
  anchor,
  orientation,
  groups,
  onselect,
  onclose,
}: Props) {
  const menu = useRef<HTMLDivElement>(null);
  const items = groups.flatMap((group) => group.items);
  const [active, setActive] = useState(() => {
    const firstEnabled = items.findIndex((item) => item.disabled !== true);
    return firstEnabled >= 0 ? firstEnabled : 0;
  });
  const [position, setPosition] = useState(() => ({ left: 0, top: 0 }));
  const closeRef = useRef(onclose);
  closeRef.current = onclose;

  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    function measure() {
      const width = element!.offsetWidth || FALLBACK_WIDTH;
      const height = element!.offsetHeight || FALLBACK_HEIGHT;
      const viewport = viewportSize();
      const x =
        orientation === 'vertical' ? anchor.right + GAP : anchor.right - width;
      const y = orientation === 'vertical' ? anchor.top : anchor.bottom + GAP;
      setPosition(clampContextMenuPosition(x, y, width, height, viewport.width, viewport.height));
    }
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [anchor, orientation]);

  useLayoutEffect(() => {
    function outside(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (menu.current?.contains(target)) return;
      // The trigger toggles the menu itself on click; let its onClick decide.
      if (target.closest('.znote-toolbar-overflow')) return;
      closeRef.current();
    }
    function onResize() {
      closeRef.current();
    }
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  useLayoutEffect(() => {
    const row = menu.current?.querySelector<HTMLElement>('.znote-context-menu-item.active');
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  function move(delta: number): void {
    if (items.length === 0) return;
    let index = active;
    for (let step = 0; step < items.length; step += 1) {
      index = (index + delta + items.length) % items.length;
      if (items[index]?.disabled !== true) {
        setActive(index);
        return;
      }
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const action = contextMenuKeyAction(event.key);
    if (action === 'down') {
      move(1);
    } else if (action === 'up') {
      move(-1);
    } else if (action === 'activate') {
      const item = items[active];
      if (item && item.disabled !== true) {
        closeRef.current();
        onselect(item.key);
      }
    } else if (action === 'close') {
      closeRef.current();
    } else {
      return;
    }
    event.preventDefault();
  }

  let flatIndex = 0;
  return (
    <div
      className="znote-context-menu znote-toolbar-overflow-menu"
      ref={menu}
      style={position}
      role="menu"
      aria-label="更多工具"
      tabIndex={-1}
      data-orientation={orientation}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={handleKeyDown}
    >
      {groups.map((group, groupIndex) => (
        <div key={group.label}>
          {groupIndex > 0 && (
            <div className="znote-context-menu-separator" role="separator" />
          )}
          <div
            className="znote-context-menu-group znote-context-menu-group-list"
            role="group"
            aria-label={group.label}
          >
            {group.items.map((item) => {
              const index = flatIndex;
              flatIndex += 1;
              const checkable = item.active !== undefined;
              const checked = item.active === true;
              return (
                <button
                  key={item.key}
                  type="button"
                  role={checkable ? 'menuitemcheckbox' : 'menuitem'}
                  aria-checked={checkable ? checked : undefined}
                  aria-disabled={item.disabled === true ? true : undefined}
                  title={
                    item.disabled === true && item.disabledReason
                      ? `${item.label}（${item.disabledReason}）`
                      : undefined
                  }
                  disabled={item.disabled === true}
                  tabIndex={-1}
                  data-tool-key={item.key}
                  className={
                    'znote-context-menu-item znote-context-menu-item-vertical' +
                    (index === active ? ' active' : '') +
                    (checked ? ' checked' : '')
                  }
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => {
                    if (item.disabled !== true) setActive(index);
                  }}
                  onClick={() => {
                    if (item.disabled === true) return;
                    closeRef.current();
                    onselect(item.key);
                  }}
                >
                  <span className="znote-context-menu-icon" aria-hidden="true">
                    <Glyph name={item.key} size={16} />
                  </span>
                  <span className="znote-context-menu-label">{item.label}</span>
                  {item.badge !== undefined && item.badge > 0 && (
                    <span className="comment-count">{item.badge}</span>
                  )}
                  {checkable && checked && (
                    <span className="znote-context-menu-check" aria-hidden="true">
                      <Glyph name="check" size={14} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
