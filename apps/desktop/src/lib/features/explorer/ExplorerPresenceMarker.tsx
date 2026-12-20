import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';
import type { RowPresence } from './presenceMap';

interface Props {
  /** Row (node) id this marker belongs to — used by the move animation. */
  rowId: number;
  presence: RowPresence;
}

interface CardPosition {
  left: number;
  top: number;
  above: boolean;
}

const VIEWPORT_MARGIN = 8;
const CARD_GAP = 6;
const CLOSE_DELAY_MS = 140;

/** "alice@example.com（设备）" labels for the dot's accessible name. */
function describePeers(presence: RowPresence): string {
  return presence.peers
    .map((peer) => (peer.device ? `${peer.name}（${peer.device}）` : peer.name))
    .join('、');
}

/**
 * Explorer presence marker: a rounded frame in the peer colour around the row
 * plus a 75%-opaque dot at its top-right corner. Hovering or focusing the dot
 * smoothly expands a portal card listing who is viewing the note (or, on a
 * folder, everyone viewing notes inside it).
 *
 * The marker never selects, opens, renames or drags the row: the frame is
 * pointer-transparent and every pointer/context/drag event on the dot is
 * stopped. The card is portaled to `document.body` with fixed coordinates
 * clamped to the viewport so the scrolling tree never clips it.
 */
export default function ExplorerPresenceMarker({ rowId, presence }: Props) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CardPosition | null>(null);
  const dotRef = useRef<HTMLButtonElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const label = `正在查看这个笔记的人：${describePeers(presence)}`;
  const signature = presence.peers.map((peer) => peer.clientId).join(',');

  const cancelClose = (): void => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };

  const openNow = (): void => {
    cancelClose();
    setOpen(true);
  };

  const scheduleClose = (): void => {
    cancelClose();
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      setOpen(false);
    }, CLOSE_DELAY_MS);
  };

  useEffect(
    () => () => {
      cancelClose();
    },
    [],
  );

  // Position the portal card under the dot (or above it when there is no room
  // below), right-aligned to the dot, clamped inside the viewport.
  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const place = (): void => {
      const dot = dotRef.current;
      const card = cardRef.current;
      if (!dot) return;
      const dotRect = dot.getBoundingClientRect();
      const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1024;
      const viewportH = typeof window !== 'undefined' ? window.innerHeight : 768;
      const cardRect = card?.getBoundingClientRect();
      const width = card?.offsetWidth || cardRect?.width || 240;
      const height = card?.offsetHeight || cardRect?.height || 120;
      const maxLeft = Math.max(VIEWPORT_MARGIN, viewportW - width - VIEWPORT_MARGIN);
      const left = Math.min(
        maxLeft,
        Math.max(VIEWPORT_MARGIN, dotRect.right - width),
      );
      const below = dotRect.bottom + CARD_GAP;
      const above = dotRect.top - CARD_GAP - height;
      const fitsBelow = below + height <= viewportH - VIEWPORT_MARGIN;
      const placeAbove = !fitsBelow && above >= VIEWPORT_MARGIN;
      const rawTop = placeAbove ? above : below;
      const maxTop = Math.max(VIEWPORT_MARGIN, viewportH - height - VIEWPORT_MARGIN);
      const top = Math.min(maxTop, Math.max(VIEWPORT_MARGIN, rawTop));
      setPosition((previous) =>
        previous &&
        Math.abs(previous.left - left) < 0.5 &&
        Math.abs(previous.top - top) < 0.5 &&
        previous.above === placeAbove
          ? previous
          : { left, top, above: placeAbove },
      );
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, signature]);

  // Dismiss on Escape or a press outside the dot / card while open.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (dotRef.current?.contains(target) || cardRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const style = { '--presence-color': presence.color } as CSSProperties;

  return (
    <>
      <span
        className={
          'row-presence' +
          (presence.aggregated ? ' aggregated' : '') +
          (open ? ' open' : '')
        }
        data-presence-marker={rowId}
        data-presence-aggregated={presence.aggregated ? 'true' : 'false'}
        style={style}
      >
        <span className="row-presence-frame" aria-hidden="true" />
        <button
          ref={dotRef}
          type="button"
          className="row-presence-dot"
          draggable={false}
          aria-label={label}
          title={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          onMouseEnter={openNow}
          onMouseLeave={scheduleClose}
          onFocus={openNow}
          onBlur={scheduleClose}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => {
            // Prevent the draggable row underneath from starting a drag or a
            // text selection from the dot; keyboard focus (Tab) still works.
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            openNow();
          }}
          onDoubleClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onDragStart={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
            } else if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.stopPropagation();
              openNow();
            }
          }}
        />
      </span>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={cardRef}
            className={'row-presence-card' + (position?.above ? ' above' : '')}
            role="dialog"
            aria-label="正在查看这个笔记的人"
            data-presence-card={rowId}
            style={{
              left: position?.left ?? -9999,
              top: position?.top ?? -9999,
              visibility: position ? 'visible' : 'hidden',
              '--presence-color': presence.color,
            } as CSSProperties}
            onMouseEnter={openNow}
            onMouseLeave={scheduleClose}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <div className="row-presence-card-title">正在查看这个笔记的人：</div>
            <ul className="row-presence-card-list">
              {presence.peers.map((peer) => (
                <li key={peer.clientId} className="row-presence-person">
                  <span
                    className="row-presence-person-dot"
                    aria-hidden="true"
                    style={{ '--presence-color': peer.color } as CSSProperties}
                  />
                  <span className="row-presence-person-text">
                    <span className="row-presence-person-name">{peer.name}</span>
                    {peer.device && (
                      <span className="row-presence-person-device">{peer.device}</span>
                    )}
                    {presence.aggregated && peer.noteTitle && (
                      <span className="row-presence-person-note">
                        笔记：{peer.noteTitle}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </div>,
          document.body,
        )}
    </>
  );
}
