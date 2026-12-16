import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { clampMenuPosition } from '../features/explorer/contextMenu';
import './ConfirmPopover.css';

interface Props {
  /** Cursor position (clientX/clientY) the popover should open next to. */
  x: number;
  y: number;
  heading: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive confirmations (delete / purge) style the confirm button as
      danger red; ordinary confirmations use the neutral primary accent. */
  danger?: boolean;
  onconfirm: () => void;
  oncancel: () => void;
}

/** Fallback dimensions used before layout (and in jsdom where offsetWidth is 0). */
const FALLBACK_WIDTH = 300;
const FALLBACK_HEIGHT = 132;

/**
 * Small confirmation popover anchored to the cursor, shown after the context
 * menu closes for "delete" style actions. It shares the context menu's surface,
 * 13px radius, shadow and reveal motion but has no scrim and never centres.
 *
 * Keyboard: focus starts on 取消 (the safe default); Tab / Shift+Tab cycle
 * between the two buttons; Escape cancels and is stopped here so global Escape
 * shortcuts (editor, hidden pane, …) do not also fire. An outside pointerdown
 * cancels, while both buttons act through their own click handlers. When the
 * popover closes, focus returns to the previously focused element if it is
 * still connected.
 */
export default function ConfirmPopover({
  x,
  y,
  heading,
  detail,
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = true,
  onconfirm,
  oncancel,
}: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const detailId = useId();
  const [position, setPosition] = useState({ left: x, top: y });
  const settled = useRef(false);
  // Latest settle callback for the document-level listeners (they are
  // registered once per popover lifetime).
  const settleRef = useRef(settle);
  settleRef.current = settle;

  function settle(confirmed: boolean): void {
    if (settled.current) {
      return;
    }
    settled.current = true;
    if (confirmed) onconfirm();
    else oncancel();
  }

  useLayoutEffect(() => {
    const element = panel.current!;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Safe default: the cancel button holds focus so Enter/Escape never delete.
    cancelButton.current?.focus();
    function measure() {
      const width = element.offsetWidth || FALLBACK_WIDTH;
      const height = element.offsetHeight || FALLBACK_HEIGHT;
      setPosition(
        clampMenuPosition(x, y, width, height, window.innerWidth, window.innerHeight),
      );
    }
    measure();
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
      if (previous?.isConnected) previous.focus();
    };
  }, [x, y]);

  useLayoutEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !panel.current?.contains(event.target)) {
        settleRef.current(false);
      }
    }
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, []);

  /** Global Escape: cancel before any other handler can see the key. */
  useLayoutEffect(() => {
    function onDocumentKeydown(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      settleRef.current(false);
    }
    document.addEventListener('keydown', onDocumentKeydown, true);
    return () => document.removeEventListener('keydown', onDocumentKeydown, true);
  }, []);

  function handleKeydown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Tab') {
      const first = cancelButton.current;
      const last = confirmButton.current;
      if (!first || !last) {
        return;
      }
      const active = document.activeElement;
      // Always move focus ourselves so the two buttons form a closed loop in
      // every environment and focus can never leave the popover.
      event.preventDefault();
      if (event.shiftKey) {
        (active === first || active === panel.current ? last : first).focus();
      } else {
        (active === last || active === panel.current ? first : last).focus();
      }
    }
  }

  return (
    <div
      className="confirm-popover"
      role="alertdialog"
      aria-labelledby={headingId}
      aria-describedby={detail ? detailId : undefined}
      ref={panel}
      tabIndex={-1}
      style={position}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={handleKeydown}
    >
      <div className="confirm-popover-message">
        <p className="confirm-popover-heading" id={headingId}>
          {heading}
        </p>
        {detail && (
          <p className="confirm-popover-detail" id={detailId}>
            {detail}
          </p>
        )}
      </div>
      <div className="confirm-popover-actions">
        <button
          ref={cancelButton}
          type="button"
          className="cancel"
          onClick={() => settle(false)}
        >
          {cancelLabel}
        </button>
        <button
          ref={confirmButton}
          type="button"
          className={danger ? 'danger' : 'primary'}
          onClick={() => settle(true)}
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}
