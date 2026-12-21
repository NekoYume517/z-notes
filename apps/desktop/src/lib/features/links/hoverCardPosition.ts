// Pure viewport clamping for the note hover card.
//
// The editor anchors the card below the hovered link's bounding rect. Near the
// right or bottom edge of the window that raw anchor would let the card run off
// screen, so placement is recomputed against the viewport after the card is
// measured:
//   - width / height are capped to the viewport (minus an 8 px margin);
//   - the card prefers to sit below the link, flips above when the link's top
//     leaves enough room, and otherwise slides up inside the viewport;
//   - both axes are clamped to `[margin, viewport - size - margin]`.
//
// DOM-free so every branch is unit-tested without mounting React.

export const HOVER_CARD_MARGIN = 8;
export const HOVER_CARD_GAP = 6;
export const HOVER_CARD_MAX_WIDTH = 340;
export const HOVER_CARD_MAX_HEIGHT = 360;

export interface HoverCardAnchor {
  /** Card's preferred left edge (link's left). */
  left: number;
  /** Card's preferred top edge (below the link). */
  top: number;
  /** Link's top edge, used to flip the card above the link. */
  anchorTop?: number | null;
}

export interface HoverCardSize {
  width: number;
  height: number;
}

export interface HoverCardViewport {
  width: number;
  height: number;
}

export interface HoverCardPlacement {
  left: number;
  top: number;
  placement: 'above' | 'below';
  maxWidth: number;
  maxHeight: number;
}

export function clampHoverCardPosition(
  anchor: HoverCardAnchor,
  size: HoverCardSize,
  viewport: HoverCardViewport,
  margin = HOVER_CARD_MARGIN,
): HoverCardPlacement {
  const vw = Math.max(0, viewport.width);
  const vh = Math.max(0, viewport.height);
  const maxWidth = Math.max(0, Math.min(HOVER_CARD_MAX_WIDTH, vw - margin * 2));
  const maxHeight = Math.max(0, Math.min(HOVER_CARD_MAX_HEIGHT, vh - margin * 2));
  const width = Math.min(Math.max(0, size.width), maxWidth);
  const height = Math.min(Math.max(0, size.height), maxHeight);

  const maxLeft = Math.max(margin, vw - width - margin);
  const left = Math.max(margin, Math.min(anchor.left, maxLeft));

  const bottomLimit = vh - margin;
  const maxTop = Math.max(margin, bottomLimit - height);
  let placement: HoverCardPlacement['placement'] = 'below';
  let top = anchor.top;

  if (top + height > bottomLimit) {
    const anchorTop = anchor.anchorTop;
    if (typeof anchorTop === 'number' && Number.isFinite(anchorTop)) {
      const aboveTop = anchorTop - HOVER_CARD_GAP - height;
      if (aboveTop >= margin) {
        placement = 'above';
        top = aboveTop;
      } else {
        top = maxTop;
      }
    } else {
      top = maxTop;
    }
  }
  top = Math.max(margin, Math.min(top, maxTop));

  return { left, top, placement, maxWidth, maxHeight };
}
