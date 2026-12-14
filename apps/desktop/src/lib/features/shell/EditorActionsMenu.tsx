import { useEffect, useId, useRef, useState } from 'react';
import Glyph from '../../design/Glyph';
import './EditorActionsMenu.css';

export interface EditorActionsMenuProps {
  sourceView: boolean;
  sourceDisabled: boolean;
  sourceTitle: string;
  mindmapOpen: boolean;
  mindmapDisabled: boolean;
  mindmapTitle: string;
  detailOpen: boolean;
  shareDisabled: boolean;
  shareDisabledReason: string;
  fullWidth: boolean;
  onToggleSource: () => void;
  onToggleMindmap: () => void;
  onOpenWhiteboard: () => void;
  onToggleDetail: () => void;
  onOpenShare: () => void;
  onToggleFullWidth: () => void;
}

interface ItemProps {
  role: 'menuitem' | 'menuitemcheckbox';
  label: string;
  checked?: boolean;
  disabled?: boolean;
  title?: string;
  onSelect: () => void;
}

function MenuItem({ role, label, checked, disabled, title, onSelect }: ItemProps) {
  return (
    <button
      type="button"
      className="editor-actions-item"
      role={role}
      aria-checked={role === 'menuitemcheckbox' ? !!checked : undefined}
      data-active={checked || undefined}
      disabled={disabled}
      title={title}
      onClick={onSelect}
    >
      <span className="editor-actions-label">{label}</span>
      {(checked || role === 'menuitemcheckbox') && (
        <span className="editor-actions-check" aria-hidden="true">
          {checked ? '✓' : ''}
        </span>
      )}
    </button>
  );
}

/**
 * The editor header's overflow menu. It replaces the old row of source /
 * mind map / whiteboard / detail / share buttons with a single "…" trigger.
 *
 * Interaction follows the note-type menu: aria-haspopup, click-outside and
 * Escape dismissal with focus returned to the trigger, and every selection
 * closes the menu before running its action.
 */
export default function EditorActionsMenu({
  sourceView,
  sourceDisabled,
  sourceTitle,
  mindmapOpen,
  mindmapDisabled,
  mindmapTitle,
  detailOpen,
  shareDisabled,
  shareDisabledReason,
  fullWidth,
  onToggleSource,
  onToggleMindmap,
  onOpenWhiteboard,
  onToggleDetail,
  onOpenShare,
  onToggleFullWidth,
}: EditorActionsMenuProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  function close(refocus = false) {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  }

  function choose(action: () => void) {
    close(true);
    action();
  }

  return (
    <div
      className="editor-actions"
      ref={root}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault();
          close(true);
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="editor-action editor-actions-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label="更多操作"
        title="更多操作"
        onClick={() => setOpen(!open)}
      >
        <Glyph name="more" size={18} />
      </button>
      {open && (
        <div className="editor-actions-menu" role="menu" aria-label="笔记操作" id={menuId}>
          <MenuItem
            role="menuitemcheckbox"
            label="源码"
            checked={sourceView}
            disabled={sourceDisabled}
            title={sourceTitle}
            onSelect={() => choose(onToggleSource)}
          />
          <MenuItem
            role="menuitemcheckbox"
            label="导图"
            checked={mindmapOpen}
            disabled={mindmapDisabled}
            title={mindmapTitle}
            onSelect={() => choose(onToggleMindmap)}
          />
          <MenuItem
            role="menuitem"
            label="白板"
            title="以白板视图摆放本笔记的章节卡片"
            onSelect={() => choose(onOpenWhiteboard)}
          />
          <MenuItem
            role="menuitemcheckbox"
            label="详情"
            checked={detailOpen}
            title={detailOpen ? '收起详情栏' : '展开详情栏'}
            onSelect={() => choose(onToggleDetail)}
          />
          <MenuItem
            role="menuitem"
            label="分享…"
            disabled={shareDisabled}
            title={shareDisabled ? shareDisabledReason : '分享这篇笔记'}
            onSelect={() => choose(onOpenShare)}
          />
          <div className="editor-actions-divider" role="separator" />
          <MenuItem
            role="menuitemcheckbox"
            label="全宽"
            checked={fullWidth}
            title={fullWidth ? '恢复居中阅读列' : '让正文铺满可用宽度'}
            onSelect={() => choose(onToggleFullWidth)}
          />
        </div>
      )}
    </div>
  );
}
