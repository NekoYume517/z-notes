/**
 * Presentational overlays rendered by the editor session.
 *
 * Every component mirrors the original inline JSX in `Editor.tsx` (classes,
 * roles, aria attributes and child order); the session keeps all state and
 * passes callbacks in.
 */
import type { ReactNode } from 'react';
import { largeDocMessage, type DocSize, type LargeDocLevel } from './large-doc';
import type { ImportNotice } from './attachment';
import UrlHoverCard from './UrlHoverCard';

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

export function EditorNotice({
  notice,
  onDismiss,
}: {
  notice: ImportNotice;
  onDismiss: () => void;
}) {
  return (
    <div
      className={'znote-notice' + (notice.severity === 'error' ? ' znote-notice-error' : '')}
      data-severity={notice.severity}
      role="status"
      aria-live="polite"
    >
      <span className="znote-notice-text">{notice.message}</span>
      <button className="znote-notice-dismiss" aria-label="关闭提示" onClick={onDismiss}>
        ×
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

export function NoteHoverCard({
  left,
  top,
  onMouseEnter,
  onMouseLeave,
  onOpen,
  children,
}: {
  left: number;
  top: number;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onOpen: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className="znote-link-hover"
      style={{ left, top }}
      role="button"
      tabIndex={0}
      aria-label="打开笔记预览"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      {children}
    </div>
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
