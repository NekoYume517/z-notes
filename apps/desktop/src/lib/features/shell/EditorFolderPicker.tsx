import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Glyph from '../../design/Glyph';
import type { TreeEntryDto } from '../../ipc/bindings';
import { folderChainPath, folderOutline, folderPath, visibleFolderOptions } from '../explorer/folders';
import './EditorFolderPicker.css';

export interface EditorFolderPickerProps {
  tree: TreeEntryDto[];
  currentFolderId: number | null;
  /** Move the open note into `folderId`; `false` keeps the panel open. */
  onMove: (folderId: number) => Promise<boolean> | boolean;
  disabled?: boolean;
}

const EDGE = 8;
const PANEL_GAP = 6;
const PANEL_MAX_HEIGHT = 340;

/**
 * Folder pill under the note title. Shows the folder chain
 * (`日记 / 2026年 / 12月`, top-level folder first, no root prefix) and opens a
 * tree of every folder so the note can be moved straight from the editor;
 * the root level is never a target because notes always live inside a folder.
 * In the editor it sits in `.editor-meta-row` beside the date and time.
 */
export default function EditorFolderPicker({
  tree,
  currentFolderId,
  onMove,
  disabled = false,
}: EditorFolderPickerProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set());
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const options = useMemo(() => folderOutline(tree), [tree]);
  const visible = useMemo(() => visibleFolderOptions(options, collapsed), [options, collapsed]);
  // Show the folder chain (`日记 / 2026年 / 12月`) without the root prefix so the
  // pill says where the note lives, not just the leaf folder's name.
  const chain = folderChainPath(tree, currentFolderId);
  const label = chain || '选择文件夹';
  const path = folderPath(tree, currentFolderId);

  function closePanel(refocus = false): void {
    setOpen(false);
    setPos(null);
    if (refocus && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }

  useLayoutEffect(() => {
    if (!open) return;
    function place(): void {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      const rect = trigger.getBoundingClientRect();
      const width = panel.offsetWidth || 264;
      const height = panel.offsetHeight || 280;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const left = Math.max(EDGE, Math.min(rect.left, viewportWidth - width - EDGE));
      let top = rect.bottom + PANEL_GAP;
      let maxHeight = Math.min(PANEL_MAX_HEIGHT, viewportHeight - top - EDGE);
      const needed = Math.min(height, PANEL_MAX_HEIGHT);
      if (top + needed > viewportHeight - EDGE) {
        const above = rect.top - PANEL_GAP;
        if (above > 140) {
          maxHeight = Math.min(PANEL_MAX_HEIGHT, above - EDGE);
          top = Math.max(EDGE, above - Math.min(height, maxHeight));
        } else {
          maxHeight = Math.max(120, Math.min(PANEL_MAX_HEIGHT, viewportHeight - top - EDGE));
        }
      }
      setPos((prev) =>
        prev && prev.left === left && prev.top === top && prev.maxHeight === maxHeight
          ? prev
          : { left, top, maxHeight },
      );
    }
    place();
    window.addEventListener('resize', place);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => panelRef.current?.focus());
    }
    return () => window.removeEventListener('resize', place);
  }, [open, visible.length]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent): void {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
      setPos(null);
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closePanel(true);
    }
    function onScroll(event: Event): void {
      // Scrolling inside the folder list itself must keep the panel open;
      // only scrolling the editor underneath dismisses it.
      const target = event.target;
      if (target instanceof Node && panelRef.current?.contains(target)) return;
      closePanel();
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  async function choose(folderId: number): Promise<void> {
    if (busy) return;
    if (folderId === currentFolderId) {
      closePanel(true);
      return;
    }
    setBusy(true);
    try {
      const ok = await onMove(folderId);
      if (ok !== false) closePanel(true);
    } finally {
      setBusy(false);
    }
  }

  function toggleCollapsed(folderId: number): void {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }

  function moveActive(delta: 1 | -1): void {
    const buttons = Array.from(
      panelRef.current?.querySelectorAll<HTMLButtonElement>('.editor-folder-option:not(:disabled)') ?? [],
    );
    if (buttons.length === 0) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const nextIndex = index < 0 ? 0 : (index + delta + buttons.length) % buttons.length;
    buttons[nextIndex].focus();
  }

  return (
    <div className="editor-folder-bar">
      <button
        ref={triggerRef}
        type="button"
        className="editor-folder-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`所在文件夹：${label}`}
        title={`${path}（点击更换文件夹）`}
        disabled={disabled || busy}
        onClick={() => {
          if (open) closePanel();
          else setOpen(true);
        }}
      >
        <Glyph name="folder" size={14} />
        <span className="editor-folder-trigger-label">{label}</span>
        <span className={'editor-folder-trigger-chevron' + (open ? ' open' : '')} aria-hidden="true">
          <Glyph name="chevron-right" size={12} />
        </span>
      </button>
      {open && (
        <div
          ref={panelRef}
          className="editor-folder-panel"
          role="menu"
          aria-label="移动到文件夹"
          tabIndex={-1}
          style={{
            left: `${pos?.left ?? 0}px`,
            top: `${pos?.top ?? 0}px`,
            maxHeight: pos?.maxHeight,
            visibility: pos ? 'visible' : 'hidden',
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              moveActive(1);
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              moveActive(-1);
            }
          }}
        >
          {options.length === 0 ? (
            <p className="editor-folder-empty">还没有文件夹</p>
          ) : (
            visible.map((option) => {
              const selected = option.id === currentFolderId;
              const isCollapsed = collapsed.has(option.id);
              return (
                <div
                  key={option.id}
                  className={'editor-folder-row' + (selected ? ' selected' : '')}
                  style={{ paddingLeft: `${6 + option.depth * 16}px` }}
                >
                  {option.hasChildren ? (
                    <button
                      type="button"
                      className="editor-folder-toggle"
                      aria-label={isCollapsed ? `展开「${option.title}」` : `折叠「${option.title}」`}
                      aria-expanded={!isCollapsed}
                      tabIndex={-1}
                      onClick={() => toggleCollapsed(option.id)}
                    >
                      <Glyph name="chevron-right" size={12} />
                    </button>
                  ) : (
                    <span className="editor-folder-toggle-spacer" aria-hidden="true" />
                  )}
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className="editor-folder-option"
                    title={folderPath(tree, option.id)}
                    disabled={busy}
                    onClick={() => void choose(option.id)}
                  >
                    <Glyph name="folder" size={16} />
                    <span className="editor-folder-option-label">{option.title}</span>
                    {selected && (
                      <span className="editor-folder-check" aria-hidden="true">
                        <Glyph name="check" size={14} />
                      </span>
                    )}
                  </button>
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
