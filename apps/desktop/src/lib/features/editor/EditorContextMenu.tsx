import { Fragment, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import Glyph from '../../design/Glyph';
import './EditorContextMenu.css';
import {
  EDITOR_CONTEXT_MENU_FALLBACK_HEIGHT,
  EDITOR_CONTEXT_MENU_TOOLTIP_HEIGHT,
  EDITOR_CONTEXT_MENU_TOOLTIP_WIDTH,
  EDITOR_CONTEXT_MENU_WIDTH,
  clampContextMenuPosition,
  contextMenuItemName,
  contextMenuItemTooltip,
  contextMenuKeyAction,
  calloutTypeFromCommand,
  firstEnabledItemIndex,
  flattenEditorContextMenu,
  moveContextMenuFocus,
  placeContextMenuTooltip,
  placeContextMenuTooltipBeside,
  type ContextMenuTooltipPosition,
  type ContextMenuSideTooltipPosition,
  type EditorContextMenuCommand,
  type EditorContextMenuGroup,
  type EditorContextMenuLayout,
} from './contextMenu';

export type EditorContextMenuCloseReason = 'dismiss' | 'outside' | 'resize';

interface Props {
  x: number;
  y: number;
  groups: EditorContextMenuGroup[];
  oncommand: (command: EditorContextMenuCommand) => void;
  onclose: (reason: EditorContextMenuCloseReason) => void;
}

const CELL_SIZE = 32;

function viewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1024, height: 768 };
  return {
    width: window.innerWidth || 1024,
    height: window.innerHeight || 768,
  };
}

export default function EditorContextMenu({ x, y, groups, oncommand, onclose }: Props) {
  const menu = useRef<HTMLDivElement>(null);
  const tooltip = useRef<HTMLDivElement>(null);
  const items = flattenEditorContextMenu(groups);
  /** Layout of each flat item, used to show tooltips only for icon rows. */
  const layouts: EditorContextMenuLayout[] = [];
  for (const group of groups) {
    for (let i = 0; i < group.items.length; i += 1) layouts.push(group.layout);
  }
  const [active, setActive] = useState(() => firstEnabledItemIndex(items));
  /** Row the hover/keyboard tooltip describes; null hides the tooltip. */
  const [tooltipIndex, setTooltipIndex] = useState<number | null>(null);
  const [tooltipPosition, setTooltipPosition] = useState<
    ContextMenuTooltipPosition | ContextMenuSideTooltipPosition | null
  >(null);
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

  useLayoutEffect(() => {
    if (
      tooltipIndex === null ||
      (layouts[tooltipIndex] !== 'row' && layouts[tooltipIndex] !== 'grid')
    ) {
      setTooltipPosition(null);
      return;
    }
    const menuEl = menu.current;
    const anchorEl = menuEl?.querySelector<HTMLElement>(`[data-index="${tooltipIndex}"]`);
    if (!menuEl || !anchorEl) {
      setTooltipPosition(null);
      return;
    }
    const rect = anchorEl.getBoundingClientRect();
    // No layout (jsdom): anchor the bubble over the menu panel itself.
    const anchor =
      rect.width > 0 || rect.height > 0
        ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
        : { left: position.left, top: position.top, width: EDITOR_CONTEXT_MENU_WIDTH, height: CELL_SIZE };
    const tooltipEl = tooltip.current;
    const width = tooltipEl?.offsetWidth || EDITOR_CONTEXT_MENU_TOOLTIP_WIDTH;
    const height = tooltipEl?.offsetHeight || EDITOR_CONTEXT_MENU_TOOLTIP_HEIGHT;
    const viewport = viewportSize();
    const menuRect = menuEl.getBoundingClientRect();
    setTooltipPosition(
      menuRect.width > 0 || menuRect.height > 0
        ? placeContextMenuTooltipBeside(
            anchor,
            menuRect,
            width,
            height,
            viewport.width,
            viewport.height,
          )
        : placeContextMenuTooltip(anchor, width, height, viewport.width, viewport.height),
    );
  }, [tooltipIndex, active, position.left, position.top, groups]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const action = contextMenuKeyAction(event.key);
    if (action === 'left' || action === 'right' || action === 'up' || action === 'down') {
      event.preventDefault();
      const next = moveContextMenuFocus(groups, active, action);
      if (next >= 0) {
        setActive(next);
        // Icon rows explain themselves with a bubble; list rows already show
        // their label next to the icon.
        setTooltipIndex(
          layouts[next] === 'row' || layouts[next] === 'grid' ? next : null,
        );
      }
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

  const tooltipItem =
    tooltipIndex !== null && (layouts[tooltipIndex] === 'row' || layouts[tooltipIndex] === 'grid')
      ? items[tooltipIndex]
      : undefined;
  let flatIndex = -1;
  return (
    <>
      <div
        className="znote-context-menu"
        ref={menu}
        style={position}
        role="menu"
        aria-label="编辑菜单"
        tabIndex={-1}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={handleKeyDown}
        onMouseLeave={() => setTooltipIndex(null)}
      >
        {groups.map((group, groupIndex) => (
          <Fragment key={group.id}>
            {groupIndex > 0 && <div className="znote-context-menu-separator" role="separator" />}
            <div
              className={`znote-context-menu-group znote-context-menu-group-${group.layout}`}
              role="group"
              aria-label={group.label}
              data-layout={group.layout}
            >
              {group.items.map((item) => {
                flatIndex += 1;
                const index = flatIndex;
                const checked = item.checked === true;
                const tooltipText = contextMenuItemTooltip(item);
                if (group.layout === 'row' || group.layout === 'grid') {
                  const calloutType = calloutTypeFromCommand(item.id);
                  return (
                    <span
                      key={item.id}
                      className={'znote-context-menu-cell' + (item.disabled ? ' disabled' : '')}
                      onMouseEnter={() => {
                        setActive(index);
                        setTooltipIndex(index);
                      }}
                    >
                      <button
                        type="button"
                        role={item.checkable ? 'menuitemcheckbox' : 'menuitem'}
                        aria-checked={item.checkable ? checked : undefined}
                        aria-disabled={item.disabled ? true : undefined}
                        aria-label={contextMenuItemName(item)}
                        disabled={item.disabled === true}
                        tabIndex={-1}
                        data-context-command={item.id}
                        data-callout-type={calloutType ?? undefined}
                        data-index={index}
                        data-tooltip={tooltipText}
                        className={
                          'znote-context-menu-item znote-context-menu-item-row' +
                          (calloutType ? ' callout-option' : '') +
                          (index === active ? ' active' : '') +
                          (item.danger ? ' danger' : '') +
                          (checked ? ' checked' : '')
                        }
                        title={item.disabled ? tooltipText : undefined}
                        onMouseDown={(event) => event.preventDefault()}
                        onFocus={() => {
                          setActive(index);
                          setTooltipIndex(index);
                        }}
                        onClick={() => {
                          if (!item.disabled) oncommand(item.id);
                        }}
                      >
                        <span className="znote-context-menu-icon" aria-hidden="true">
                          <Glyph name={item.icon} size={18} />
                        </span>
                      </button>
                    </span>
                  );
                }
                return (
                  <button
                    key={item.id}
                    type="button"
                    role={item.checkable ? 'menuitemcheckbox' : 'menuitem'}
                    aria-checked={item.checkable ? checked : undefined}
                    aria-disabled={item.disabled ? true : undefined}
                    aria-label={contextMenuItemName(item)}
                    disabled={item.disabled === true}
                    tabIndex={-1}
                    data-context-command={item.id}
                    data-index={index}
                    data-tooltip={tooltipText}
                    className={
                      'znote-context-menu-item znote-context-menu-item-vertical' +
                      (index === active ? ' active' : '') +
                      (item.danger ? ' danger' : '') +
                      (checked ? ' checked' : '')
                    }
                    title={item.disabled ? tooltipText : undefined}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => {
                      setActive(index);
                      setTooltipIndex(null);
                    }}
                    onFocus={() => {
                      setActive(index);
                      setTooltipIndex(null);
                    }}
                    onClick={() => {
                      if (!item.disabled) oncommand(item.id);
                    }}
                  >
                    <span className="znote-context-menu-icon" aria-hidden="true">
                      <Glyph name={item.icon} size={16} />
                    </span>
                    <span className="znote-context-menu-label">{item.label}</span>
                    {item.checkable && checked && (
                      <span className="znote-context-menu-check" aria-hidden="true">
                        <Glyph name="check" size={14} />
                      </span>
                    )}
                    {item.shortcut && (
                      <kbd className="znote-context-menu-shortcut" aria-hidden="true">
                        {item.shortcut}
                      </kbd>
                    )}
                  </button>
                );
              })}
            </div>
          </Fragment>
        ))}
      </div>
      {tooltipItem && (
        <div
          ref={tooltip}
          className="znote-context-menu-tooltip"
          role="tooltip"
          data-placement={tooltipPosition?.placement ?? 'top'}
          style={
            tooltipPosition
              ? { left: tooltipPosition.left, top: tooltipPosition.top }
              : { visibility: 'hidden' }
          }
        >
          {contextMenuItemTooltip(tooltipItem)}
        </div>
      )}
    </>
  );
}
