/**
 * Floating in-editor find / replace bar (Mod-F / Mod-H).
 *
 * Controlled by the editor session; the bar only renders inputs, the match
 * counter and action buttons. Enter / Shift+Enter step through matches, Esc
 * closes, and the replace row appears in replace mode.
 *
 * The grip at the left of the first row drags the bar anywhere within the
 * viewport (clamped so the whole bar stays visible); double-clicking the grip
 * resets it to the default top-right position. The position is local to the
 * mounted bar, so closing and reopening starts from the default spot.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import Glyph from '../../design/Glyph';

/** Fallback bar box when layout is unavailable (detached / jsdom). */
const FALLBACK_WIDTH = 430;
const FALLBACK_HEIGHT = 80;
/** Minimum gap between the bar and the viewport edges, in CSS pixels. */
const EDGE_MARGIN = 8;

interface BarPosition {
  left: number;
  top: number;
}

function clampPosition(left: number, top: number, width: number, height: number): BarPosition {
  const maxLeft = Math.max(EDGE_MARGIN, window.innerWidth - width - EDGE_MARGIN);
  const maxTop = Math.max(EDGE_MARGIN, window.innerHeight - height - EDGE_MARGIN);
  return {
    left: Math.round(Math.min(maxLeft, Math.max(EDGE_MARGIN, left))),
    top: Math.round(Math.min(maxTop, Math.max(EDGE_MARGIN, top))),
  };
}

export interface FindReplaceBarProps {
  mode: 'find' | 'replace';
  query: string;
  replacement: string;
  caseSensitive: boolean;
  activeIndex: number;
  total: number;
  /** Bumped whenever the bar should re-focus its search input. */
  focusSeq: number;
  onQuery: (value: string) => void;
  onReplacement: (value: string) => void;
  onToggleCase: () => void;
  onNext: () => void;
  onPrev: () => void;
  onReplace: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
  /**
   * Switch between find and replace from inside the bar (Ctrl+F / Ctrl+H).
   * The editor re-applies the query and bumps `focusSeq`.
   */
  onModeChange?: (mode: 'find' | 'replace') => void;
  /**
   * Expand / collapse the replace row from the visible toggle button. Unlike
   * `onModeChange` this keeps the current query, active match and focus.
   */
  onToggleReplace?: () => void;
}

export default function FindReplaceBar({
  mode,
  query,
  replacement,
  caseSensitive,
  activeIndex,
  total,
  focusSeq,
  onQuery,
  onReplacement,
  onToggleCase,
  onNext,
  onPrev,
  onReplace,
  onReplaceAll,
  onClose,
  onModeChange,
  onToggleReplace,
}: FindReplaceBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLInputElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<BarPosition | null>(null);
  const [moving, setMoving] = useState(false);
  const keepFocusRef = useRef(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originLeft: number;
    originTop: number;
    width: number;
    height: number;
  } | null>(null);
  const stopDragListenersRef = useRef<(() => void) | null>(null);

  useEffect(() => () => stopDragListenersRef.current?.(), []);

  function stopDrag(options: { keepPosition?: boolean } = {}): void {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    stopDragListenersRef.current?.();
    stopDragListenersRef.current = null;
    if (!options.keepPosition) setMoving(false);
  }

  function onHandlePointerDown(event: ReactPointerEvent<HTMLButtonElement>): void {
    if (event.button !== 0) return;
    // Keep focus in the find input and never let the press reach the editor.
    event.preventDefault();
    event.stopPropagation();
    const bar = barRef.current;
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : Math.min(FALLBACK_WIDTH, window.innerWidth - 24);
    const height = rect.height > 0 ? rect.height : FALLBACK_HEIGHT;
    // Current position: remembered drag position, else the laid-out rect, else
    // the CSS default (top 64px, right 28px) for zero rects in tests.
    const originLeft = position
      ? position.left
      : rect.left !== 0 || rect.top !== 0
        ? rect.left
        : window.innerWidth - 28 - width;
    const originTop = position
      ? position.top
      : rect.left !== 0 || rect.top !== 0
        ? rect.top
        : 64;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originLeft,
      originTop,
      width,
      height,
    };
    setMoving(true);
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Best-effort pointer capture (synthetic events / unsupported host).
      }
    }
    const onMove = (moveEvent: PointerEvent): void => {
      const drag = dragRef.current;
      if (!drag || moveEvent.pointerId !== drag.pointerId) return;
      moveEvent.preventDefault?.();
      setPosition(
        clampPosition(
          drag.originLeft + moveEvent.clientX - drag.startX,
          drag.originTop + moveEvent.clientY - drag.startY,
          drag.width,
          drag.height,
        ),
      );
    };
    const onEnd = (endEvent: PointerEvent): void => {
      const drag = dragRef.current;
      if (!drag || endEvent.pointerId !== drag.pointerId) return;
      stopDrag();
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('pointercancel', onEnd, true);
    window.addEventListener('lostpointercapture', onEnd, true);
    stopDragListenersRef.current = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('pointercancel', onEnd, true);
      window.removeEventListener('lostpointercapture', onEnd, true);
    };
  }

  function onHandleDoubleClick(): void {
    stopDrag();
    setPosition(null);
  }

  useEffect(() => {
    // Expanding / collapsing the replace row from the toggle button keeps
    // whatever input the user is typing in focused.
    if (keepFocusRef.current) {
      keepFocusRef.current = false;
      return;
    }
    const input = mode === 'replace' && query.length > 0 ? replaceRef.current : inputRef.current;
    const target = mode === 'replace' && focusSeq > 0 ? inputRef.current : input;
    target?.focus();
    if (target === inputRef.current) target?.select();
  }, [focusSeq, mode]);

  function switchModeShortcut(event: KeyboardEvent<HTMLInputElement>): boolean {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
    const key = event.key.toLowerCase();
    if (key !== 'h' && key !== 'f') return false;
    event.preventDefault();
    event.stopPropagation();
    onModeChange?.(key === 'h' ? 'replace' : 'find');
    return true;
  }

  function onInputKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (switchModeShortcut(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) onPrev();
      else onNext();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  }

  function onReplaceKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (switchModeShortcut(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      // Ctrl/Cmd/Alt+Enter replaces every match; plain Enter replaces the
      // current one and steps on; Shift+Enter steps back to the previous one.
      if (event.ctrlKey || event.metaKey || event.altKey) onReplaceAll();
      else if (event.shiftKey) onPrev();
      else onReplace();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  }

  const counter = query.length === 0 ? '' : total === 0 ? '无匹配' : `${activeIndex + 1}/${total}`;
  return (
    <div
      ref={barRef}
      className={
        'znote-find-bar' +
        (mode === 'replace' ? ' with-replace' : '') +
        (position ? ' moved' : '') +
        (moving ? ' moving' : '')
      }
      role="search"
      aria-label="查找与替换"
      data-mode={mode}
      style={position ? { left: position.left, top: position.top, right: 'auto' } : undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="znote-find-row">
        <button
          type="button"
          className="znote-find-handle"
          aria-label="拖动查找栏"
          title="拖动移动查找栏，双击复位"
          onPointerDown={onHandlePointerDown}
          onDoubleClick={onHandleDoubleClick}
        >
          <Glyph name="grip" size={14} />
        </button>
        <span className="znote-find-icon" aria-hidden="true">
          <Glyph name="search" size={15} />
        </span>
        <input
          ref={inputRef}
          className="znote-find-input"
          type="text"
          aria-label="查找"
          placeholder="查找…"
          spellCheck={false}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={onInputKeyDown}
        />
        <span className="znote-find-count" aria-live="polite">
          {counter}
        </span>
        <button
          type="button"
          className={'znote-find-toggle-replace' + (mode === 'replace' ? ' active' : '')}
          aria-label={mode === 'replace' ? '隐藏替换' : '显示替换'}
          aria-expanded={mode === 'replace'}
          title="替换（Ctrl+H）"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            keepFocusRef.current = true;
            onToggleReplace?.();
          }}
        >
          <Glyph name="replace" size={15} />
        </button>
        <button
          type="button"
          className={'znote-find-case' + (caseSensitive ? ' active' : '')}
          aria-label="区分大小写"
          aria-pressed={caseSensitive}
          title="区分大小写"
          onClick={onToggleCase}
        >
          Aa
        </button>
        <button
          type="button"
          className="znote-find-nav znote-find-prev"
          aria-label="上一个匹配"
          title="上一个 (Shift+Enter)"
          disabled={total === 0}
          onClick={onPrev}
        >
          <Glyph name="chevron-up" size={14} />
        </button>
        <button
          type="button"
          className="znote-find-nav znote-find-next"
          aria-label="下一个匹配"
          title="下一个 (Enter)"
          disabled={total === 0}
          onClick={onNext}
        >
          <Glyph name="chevron-down" size={14} />
        </button>
        <button
          type="button"
          className="znote-find-close"
          aria-label="关闭查找"
          title="关闭 (Esc)"
          onClick={onClose}
        >
          <Glyph name="close" size={14} />
        </button>
      </div>
      {mode === 'replace' && (
        <div className="znote-find-row znote-replace-row">
          <span className="znote-find-icon" aria-hidden="true">
            <Glyph name="replace" size={15} />
          </span>
          <input
            ref={replaceRef}
            className="znote-replace-input"
            type="text"
            aria-label="替换为"
            placeholder="替换为…"
            spellCheck={false}
            value={replacement}
            onChange={(event) => onReplacement(event.target.value)}
            onKeyDown={onReplaceKeyDown}
          />
          <button
            type="button"
            className="znote-replace-one"
            title="替换（Enter）"
            disabled={total === 0}
            onClick={onReplace}
          >
            替换
          </button>
          <button
            type="button"
            className="znote-replace-all"
            title="全部替换（Ctrl+Alt+Enter）"
            disabled={total === 0}
            onClick={onReplaceAll}
          >
            全部替换
          </button>
        </div>
      )}
    </div>
  );
}
