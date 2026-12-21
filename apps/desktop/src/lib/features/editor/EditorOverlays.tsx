/**
 * Presentational overlays rendered by the editor session.
 *
 * Every component mirrors the original inline JSX in `Editor.tsx` (classes,
 * roles, aria attributes and child order); the session keeps all state and
 * passes callbacks in.
 */
import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { largeDocMessage, type DocSize, type LargeDocLevel } from './large-doc';
import UrlHoverCard from './UrlHoverCard';
import {
  clampHoverCardPosition,
  HOVER_CARD_MAX_WIDTH,
  type HoverCardPlacement,
} from '../links/hoverCardPosition';

export function LargeDocBanner({
  level,
  size,
  onSwitchSource,
  onDismiss,
}: {
  level: LargeDocLevel;
  size: DocSize;
  onSwitchSource?: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      className={'znote-large-doc' + (level === 'huge' ? ' znote-large-doc-huge' : '')}
      data-level={level}
      role="status"
      aria-live="polite"
    >
      <span className="znote-large-doc-text">{largeDocMessage(level, size)}</span>
      {level === 'large' && onSwitchSource && (
        <button className="znote-large-doc-action" onClick={onSwitchSource}>
          切到源码模式
        </button>
      )}
      <button className="znote-large-doc-dismiss" onClick={onDismiss}>
        忽略
      </button>
    </div>
  );
}

export interface LinkCompletionMenuState {
  items: ReadonlyArray<{ note_id: number; title: string }>;
  active: number;
  anchor: { left: number; bottom: number } | null;
}

export function LinkCompletionMenu({
  menu,
  onPick,
}: {
  menu: LinkCompletionMenuState;
  onPick: (index: number) => void;
}) {
  return (
    <div
      className="znote-link-menu"
      role="listbox"
      aria-label="链接补全"
      style={{ left: menu.anchor?.left ?? 0, top: menu.anchor?.bottom ?? 0 }}
    >
      {menu.items.map((item, index) => (
        <button
          key={item.note_id}
          className={'znote-link-option' + (index === menu.active ? ' active' : '')}
          role="option"
          aria-selected={index === menu.active}
          data-note-id={item.note_id}
          onMouseDown={(e) => {
            e.preventDefault();
            onPick(index);
          }}
          onClick={() => onPick(index)}
        >
          {item.title}
        </button>
      ))}
      <span className="znote-link-hint" aria-hidden="true">
        ↑↓ 选择 · Enter 插入 · Esc 关闭
      </span>
    </div>
  );
}

export interface TagCompletionMenuState {
  items: ReadonlyArray<{ path: string; color?: string | null }>;
  active: number;
  anchor: { left: number; bottom: number } | null;
}

export function TagCompletionMenu({
  menu,
  onPick,
}: {
  menu: TagCompletionMenuState;
  onPick: (index: number) => void;
}) {
  return (
    <div
      className="znote-tag-menu"
      role="listbox"
      aria-label="标签补全"
      style={{ left: menu.anchor?.left ?? 0, top: menu.anchor?.bottom ?? 0 }}
    >
      {menu.items.map((item, index) => (
        <button
          key={item.path}
          className={'znote-tag-option' + (index === menu.active ? ' active' : '')}
          role="option"
          aria-selected={index === menu.active}
          data-tag-path={item.path}
          onMouseDown={(e) => {
            e.preventDefault();
            onPick(index);
          }}
          onClick={() => onPick(index)}
        >
          <span
            className="znote-tag-dot"
            style={{ background: item.color ?? 'var(--color-text-subtle)' }}
          />
          <span className="znote-tag-name">{item.path}</span>
        </button>
      ))}
      <span className="znote-tag-hint" aria-hidden="true">
        ↑↓ 选择 · Enter 插入 · Esc 关闭
      </span>
    </div>
  );
}

function readHoverViewport(): { width: number; height: number } {
  const width = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024;
  const height = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 768;
  return { width, height };
}

/**
 * Track the card's measured size and keep it inside the viewport.
 *
 * Re-measures before paint, on window resize, when the card itself resizes
 * (async preview content) and when its DOM subtree changes (jsdom fallback
 * without ResizeObserver). Updates only the element's inline position — the
 * element is never remounted, so hover enter/leave does not flicker.
 */
function useClampedHoverPosition(
  left: number,
  top: number,
  anchorTop: number | null,
  ref: RefObject<HTMLDivElement | null>,
): HoverCardPlacement | null {
  const [position, setPosition] = useState<HoverCardPlacement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const hasRaf = typeof requestAnimationFrame === 'function';
    let frame = 0;
    const measure = () => {
      frame = 0;
      const viewport = readHoverViewport();
      const rect = el.getBoundingClientRect();
      const width =
        rect.width || el.offsetWidth || Math.min(HOVER_CARD_MAX_WIDTH, Math.max(0, viewport.width - 16));
      const height = rect.height || el.offsetHeight || 96;
      const next = clampHoverCardPosition({ left, top, anchorTop }, { width, height }, viewport);
      setPosition((prev) =>
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.placement === next.placement &&
        prev.maxWidth === next.maxWidth &&
        prev.maxHeight === next.maxHeight
          ? prev
          : next,
      );
    };
    const schedule = () => {
      if (frame) return;
      frame = hasRaf ? requestAnimationFrame(measure) : (setTimeout(measure, 0) as unknown as number);
    };
    measure();
    window.addEventListener('resize', schedule);
    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(schedule);
      resizeObserver.observe(el);
    }
    let mutationObserver: MutationObserver | undefined;
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(schedule);
      mutationObserver.observe(el, { childList: true, subtree: true, characterData: true });
    }
    return () => {
      window.removeEventListener('resize', schedule);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      if (frame) {
        if (hasRaf) cancelAnimationFrame(frame);
        else clearTimeout(frame as unknown as ReturnType<typeof setTimeout>);
      }
    };
  }, [left, top, anchorTop, ref]);
  return position;
}

interface ClampedHoverCardProps {
  left: number;
  top: number;
  anchorTop?: number | null;
  className: string;
  role?: string;
  tabIndex?: number;
  ariaLabel?: string;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onClick?: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}

function ClampedHoverCard({
  left,
  top,
  anchorTop = null,
  className,
  role,
  tabIndex,
  ariaLabel,
  onMouseEnter,
  onMouseLeave,
  onClick,
  onKeyDown,
  children,
}: ClampedHoverCardProps) {
  const ref = useRef<HTMLDivElement>(null);
  const position = useClampedHoverPosition(left, top, anchorTop, ref);
  const style: CSSProperties = position
    ? {
        left: position.left,
        top: position.top,
        maxWidth: position.maxWidth,
        maxHeight: position.maxHeight,
      }
    : { left, top };
  return (
    <div
      ref={ref}
      className={className}
      style={style}
      data-hover-placement={position?.placement}
      role={role}
      tabIndex={tabIndex}
      aria-label={ariaLabel}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onClick={onClick}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>
  );
}

export function NoteHoverCard({
  left,
  top,
  anchorTop,
  onMouseEnter,
  onMouseLeave,
  onOpen,
  children,
}: {
  left: number;
  top: number;
  /** Link's top edge so the card can flip above near the bottom edge. */
  anchorTop?: number | null;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onOpen: () => void;
  children: ReactNode;
}) {
  return (
    <ClampedHoverCard
      left={left}
      top={top}
      anchorTop={anchorTop}
      className="znote-link-hover"
      role="button"
      tabIndex={0}
      ariaLabel="打开笔记预览"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onClick={onOpen}
      onKeyDown={(e) => {
        // Only the card itself opens the note; nested links keep their own keys.
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      {children}
    </ClampedHoverCard>
  );
}

export function MissingNoteHoverCard({
  left,
  top,
  anchorTop,
  title,
  onMouseEnter,
  onMouseLeave,
}: {
  left: number;
  top: number;
  anchorTop?: number | null;
  title: string;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  return (
    <ClampedHoverCard
      left={left}
      top={top}
      anchorTop={anchorTop}
      className="znote-link-hover znote-link-hover-missing"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="hover-card" role="tooltip">
        <strong className="title">未找到笔记</strong>
        <small>《{title}》尚未创建</small>
      </div>
    </ClampedHoverCard>
  );
}

export interface UrlHoverTarget {
  id: number;
  url: string;
  left: number;
  top: number;
  above?: boolean;
}

export function UrlHoverOverlay({
  hover,
  readonly,
  onOpen,
  onSave,
  onEditingChange,
  onFocusEditor,
  onMouseEnter,
  onMouseLeave,
}: {
  hover: UrlHoverTarget;
  readonly: boolean;
  onOpen: (url: string) => void;
  onSave: (nextUrl: string) => boolean;
  onEditingChange: (editing: boolean) => void;
  onFocusEditor: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  return (
    <div
      className="znote-link-hover znote-url-hover"
      style={
        hover.above
          ? { left: hover.left, top: hover.top, transform: 'translateY(-100%)' }
          : { left: hover.left, top: hover.top }
      }
      role="group"
      aria-label="外部链接"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="hover-card znote-url-card">
        <UrlHoverCard
          key={hover.id}
          url={hover.url}
          readonly={readonly}
          onOpen={onOpen}
          onSave={onSave}
          onEditingChange={onEditingChange}
          onFocusEditor={onFocusEditor}
        />
      </div>
    </div>
  );
}
