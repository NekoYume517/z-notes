import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import Glyph from '../../design/Glyph';

export interface PickerFrameProps {
  title: string;
  anchorRef: RefObject<HTMLElement | null>;
  containerRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
  saving?: boolean;
  confirmDisabled?: boolean;
  error?: string | null;
  /** Play the exit animation while the parent keeps the panel mounted. */
  leaving?: boolean;
  className?: string;
  footerStart?: ReactNode;
  children: ReactNode;
}

const EDGE = 8;
const ANCHOR_GAP = 6;
const FALLBACK_WIDTH = 332;
const FALLBACK_HEIGHT = 400;

/**
 * Shared positioned dialog frame for the date and time pickers.
 *
 * It renders the header, body, optional error and footer actions, anchors
 * itself under the trigger button (flipping above when there is no room) and
 * handles Escape / outside-pointer dismissal. Interaction state stays in the
 * panels so it survives while a save is in flight.
 */
export default function PickerFrame({
  title,
  anchorRef,
  containerRef,
  onCancel,
  onConfirm,
  saving = false,
  confirmDisabled = false,
  error,
  leaving = false,
  className,
  footerStart,
  children,
}: PickerFrameProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  const savingRef = useRef(saving);
  savingRef.current = saving;
  const leavingRef = useRef(leaving);
  leavingRef.current = leaving;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useLayoutEffect(() => {
    function place() {
      const panel = panelRef.current;
      const anchor = anchorRef.current;
      if (!panel || !anchor) return;
      const rect = anchor.getBoundingClientRect();
      const width = panel.offsetWidth || FALLBACK_WIDTH;
      const height = panel.offsetHeight || FALLBACK_HEIGHT;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const maxLeft = Math.max(EDGE, viewportWidth - width - EDGE);
      const left = Math.min(Math.max(rect.left, EDGE), maxLeft);
      let top = rect.bottom + ANCHOR_GAP;
      if (top + height > viewportHeight - EDGE) {
        top = rect.top - height - ANCHOR_GAP;
      }
      top = Math.max(EDGE, top);
      setPos((prev) =>
        prev && prev.left === left && prev.top === top ? prev : { left, top },
      );
    }
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchorRef, error]);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (!savingRef.current && !leavingRef.current) onCancelRef.current();
    }
    function handlePointerDown(event: PointerEvent) {
      if (leavingRef.current) return;
      const target = event.target;
      if (target instanceof Node) {
        const container = containerRef.current;
        if (container && container.contains(target)) return;
        const panel = panelRef.current;
        if (panel && panel.contains(target)) return;
      }
      if (!savingRef.current) onCancelRef.current();
    }
    window.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [containerRef]);

  const style: CSSProperties = {
    position: 'fixed',
    left: pos ? `${pos.left}px` : 0,
    top: pos ? `${pos.top}px` : 0,
    visibility: pos ? 'visible' : 'hidden',
  };

  return (
    <div
      className={
        (className ? `dtp-panel ${className}` : 'dtp-panel') + (leaving ? ' dtp-leaving' : '')
      }
      role="dialog"
      aria-label={title}
      tabIndex={-1}
      ref={panelRef}
      style={style}
    >
      <div className="dtp-header">
        <span className="dtp-title">{title}</span>
        <button
          type="button"
          className="dtp-close"
          aria-label="关闭"
          title="关闭"
          onClick={onCancel}
        >
          <Glyph name="close" size={16} />
        </button>
      </div>
      <div className="dtp-body">{children}</div>
      {error && (
        <p className="dtp-error" role="alert">
          {error}
        </p>
      )}
      <div className="dtp-footer">
        {footerStart}
        <span className="dtp-footer-spacer" />
        <button
          type="button"
          className="dtp-btn dtp-cancel"
          aria-disabled={saving || undefined}
          onClick={() => {
            if (!saving) onCancel();
          }}
        >
          取消
        </button>
        <button
          type="button"
          className="dtp-btn dtp-confirm"
          aria-disabled={saving || confirmDisabled || undefined}
          onClick={() => {
            if (!saving && !confirmDisabled) void onConfirm();
          }}
        >
          确定
        </button>
      </div>
    </div>
  );
}
