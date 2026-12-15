import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import Glyph from '../../design/Glyph';
import { clampContextMenuPosition } from './contextMenu';
import type { SlashItem } from './slashMenu';

interface Props {
  /** Client coordinates of the `/` trigger. */
  anchor: { left: number; top: number; bottom: number } | null;
  items: readonly SlashItem[];
  active: number;
  /** Run the item at `index` (mouse click). */
  onAccept: (index: number) => void;
  /** Play the exit animation while the editor keeps the menu mounted. */
  leaving?: boolean;
}

const SLASH_MENU_WIDTH = 244;
const SLASH_MENU_FALLBACK_HEIGHT = 316;

function viewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1024, height: 768 };
  return {
    width: window.innerWidth || 1024,
    height: window.innerHeight || 768,
  };
}

/**
 * `/` slash-command menu.
 *
 * Shares the picker panels' card language: rounded surface card, muted
 * gray-scale row highlight that slides with the keyboard selection, a
 * scrollable option region with the keyboard hint pinned to the bottom, the
 * same enter/exit motion, and context-menu style viewport clamping.
 */
export default function SlashMenu({ anchor, items, active, onAccept, leaving = false }: Props) {
  const menu = useRef<HTMLDivElement>(null);
  const optionsRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState(() => {
    const viewport = viewportSize();
    return clampContextMenuPosition(
      anchor?.left ?? 0,
      anchor?.bottom ?? 0,
      SLASH_MENU_WIDTH,
      SLASH_MENU_FALLBACK_HEIGHT,
      viewport.width,
      viewport.height,
    );
  });
  const [highlight, setHighlight] = useState({ top: 0, height: 0 });
  const leavingRef = useRef(leaving);
  leavingRef.current = leaving;

  useLayoutEffect(() => {
    function place() {
      const element = menu.current;
      if (!element) return;
      const viewport = viewportSize();
      const width = element.offsetWidth || SLASH_MENU_WIDTH;
      const height = element.offsetHeight || SLASH_MENU_FALLBACK_HEIGHT;
      const next = clampContextMenuPosition(
        anchor?.left ?? 0,
        anchor?.bottom ?? 0,
        width,
        height,
        viewport.width,
        viewport.height,
      );
      setPosition((prev) =>
        prev.left === next.left && prev.top === next.top ? prev : next,
      );
    }
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchor?.left, anchor?.bottom, items.length]);

  // Slide the soft gray highlight between rows as the selection moves.
  useLayoutEffect(() => {
    const container = optionsRef.current;
    const activeEl = container?.querySelector<HTMLElement>('.znote-slash-option.active');
    if (!container || !activeEl) return;
    setHighlight({ top: activeEl.offsetTop, height: activeEl.offsetHeight });
    activeEl.scrollIntoView?.({ block: 'nearest' });
  }, [active, items]);

  const style: CSSProperties = { left: position.left, top: position.top };
  return (
    <div
      ref={menu}
      className={'znote-slash-menu' + (leaving ? ' znote-slash-leaving' : '')}
      style={style}
    >
      <div className="znote-slash-list" role="listbox" aria-label="插入菜单">
        <div className="znote-slash-options" ref={optionsRef}>
          <span
            className="znote-slash-highlight"
            aria-hidden="true"
            style={{
              height: `${highlight.height}px`,
              transform: `translateY(${highlight.top}px)`,
            }}
          />
          {items.map((item, index) => (
            <button
              key={item.id}
              className={'znote-slash-option' + (index === active ? ' active' : '')}
              role="option"
              aria-selected={index === active}
              data-slash-id={item.id}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                if (!leavingRef.current) onAccept(index);
              }}
            >
              <span className="znote-slash-icon">
                <Glyph name={item.icon} size={18} />
              </span>
              <span className="znote-slash-label">{item.label}</span>
            </button>
          ))}
        </div>
      </div>
      <span className="znote-slash-hint" aria-hidden="true">
        ↑↓ 选择 · Enter 执行 · Esc 关闭
      </span>
    </div>
  );
}
