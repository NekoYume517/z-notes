/**
 * 3×3 table-cell alignment popover (左/中/右 × 上/中/下), anchored to the
 * toolbar button that opened it. The nine options and their labels/icons come
 * from `alignment.ts` so the toolbar, context-menu grid and slash menu stay
 * identical.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import Glyph from '../../design/Glyph';
import {
  TABLE_ALIGN_OPTIONS,
  type TableValign,
  type TextAlign,
} from './alignment';
import { clampContextMenuPosition } from './contextMenu';
import './AlignGridPopover.css';

export interface AlignAnchor {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface Props {
  anchor: AlignAnchor;
  /** The toolbar button that opened the popover (clicking it toggles). */
  trigger?: HTMLElement | null;
  align: TextAlign;
  valign: TableValign;
  onpick: (align: TextAlign, valign: TableValign) => void;
  onclose: () => void;
}

const FALLBACK_WIDTH = 112;
const FALLBACK_HEIGHT = 144;
const GAP = 6;
const EDGE = 8;

export default function AlignGridPopover({ anchor, trigger = null, align, valign, onpick, onclose }: Props) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const closeRef = useRef(onclose);
  closeRef.current = onclose;

  useLayoutEffect(() => {
    function place(): void {
      const panel = panelRef.current;
      const width = panel?.offsetWidth || FALLBACK_WIDTH;
      const height = panel?.offsetHeight || FALLBACK_HEIGHT;
      const viewportWidth = window.innerWidth || 1024;
      const viewportHeight = window.innerHeight || 768;
      let top = anchor.bottom + GAP;
      if (top + height > viewportHeight - EDGE) {
        const above = anchor.top - GAP - height;
        top = above >= EDGE ? above : Math.max(EDGE, viewportHeight - height - EDGE);
      }
      const clamped = clampContextMenuPosition(
        anchor.left,
        top,
        width,
        height,
        viewportWidth,
        viewportHeight,
        EDGE,
      );
      setPos((prev) =>
        prev && prev.left === clamped.left && prev.top === clamped.top ? prev : clamped,
      );
    }
    place();
    window.addEventListener('resize', place);
    let raf: number | null = null;
    if (typeof requestAnimationFrame === 'function') {
      raf = requestAnimationFrame(() => {
        const panel = panelRef.current;
        if (!panel) return;
        const target =
          panel.querySelector<HTMLButtonElement>('.znote-align-option[aria-checked="true"]') ??
          panel.querySelector<HTMLButtonElement>('.znote-align-option');
        (target ?? panel).focus();
      });
    }
    return () => {
      window.removeEventListener('resize', place);
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [anchor.left, anchor.top, anchor.bottom]);

  useEffect(() => {
    function onPointerDown(event: PointerEvent): void {
      const target = event.target;
      if (target instanceof Node && panelRef.current?.contains(target)) return;
      // Clicking the trigger toggles the popover in its own click handler.
      if (trigger && target instanceof Node && trigger.contains(target)) return;
      closeRef.current();
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    }
    function onScroll(event: Event): void {
      const target = event.target;
      if (target instanceof Node && panelRef.current?.contains(target)) return;
      closeRef.current();
    }
    function onResize(): void {
      closeRef.current();
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [trigger]);

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const panel = panelRef.current;
    if (!panel) return;
    const items = Array.from(panel.querySelectorAll<HTMLButtonElement>('.znote-align-option'));
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const current = index < 0 ? 0 : index;
    const row = Math.floor(current / 3);
    const col = current % 3;
    let next = -1;
    if (event.key === 'ArrowRight') next = row * 3 + ((col + 1) % 3);
    else if (event.key === 'ArrowLeft') next = row * 3 + ((col + 2) % 3);
    else if (event.key === 'ArrowDown') next = ((row + 1) % 3) * 3 + col;
    else if (event.key === 'ArrowUp') next = ((row + 2) % 3) * 3 + col;
    else if (event.key === 'Tab') {
      event.preventDefault();
      closeRef.current();
      return;
    } else return;
    event.preventDefault();
    items[next]?.focus();
  }

  const panel = (
    <div
      ref={panelRef}
      className="znote-align-popover"
      role="menu"
      aria-label="表格对齐"
      tabIndex={-1}
      style={{ left: `${pos?.left ?? 0}px`, top: `${pos?.top ?? 0}px`, visibility: pos ? 'visible' : 'hidden' }}
      onKeyDown={handleKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      <span className="znote-align-popover-title">表格对齐</span>
      <div className="znote-align-grid">
        {TABLE_ALIGN_OPTIONS.map((option) => {
          const checked = option.align === align && option.valign === valign;
          return (
            <button
              key={option.id}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              aria-label={option.title}
              title={option.title}
              data-align={option.align}
              data-valign={option.valign}
              className={'znote-align-option' + (checked ? ' selected' : '')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onpick(option.align, option.valign)}
            >
              <Glyph name={option.icon} size={18} />
            </button>
          );
        })}
      </div>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) return panel;
  return createPortal(panel, document.body);
}
