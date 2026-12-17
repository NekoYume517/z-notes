/**
 * Floating in-editor find / replace bar (Mod-F / Mod-H).
 *
 * Controlled by the editor session; the bar only renders inputs, the match
 * counter and action buttons. Enter / Shift+Enter step through matches, Esc
 * closes, and the replace row appears in replace mode.
 */
import { useEffect, useRef, type KeyboardEvent } from 'react';
import Glyph from '../../design/Glyph';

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
  /** Switch between find and replace while the bar's inputs are focused. */
  onModeChange?: (mode: 'find' | 'replace') => void;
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
}: FindReplaceBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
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
      if (event.shiftKey) onPrev();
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
      className={'znote-find-bar' + (mode === 'replace' ? ' with-replace' : '')}
      role="search"
      aria-label="查找与替换"
      data-mode={mode}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="znote-find-row">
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
            disabled={total === 0}
            onClick={onReplace}
          >
            替换
          </button>
          <button
            type="button"
            className="znote-replace-all"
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
