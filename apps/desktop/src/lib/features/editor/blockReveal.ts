/**
 * Force-render helpers for top-level editor blocks that CSS
 * `content-visibility: auto` skipped while they were far outside the viewport.
 *
 * Programmatic navigation (find & replace, outline jumps, search hits, wiki
 * heading anchors) adds `.znote-block-revealed` to the destination block
 * before measuring/scrolling so its real layout is used; the class is removed
 * shortly afterwards, when the block is normally inside the browser's own
 * content-visibility viewport band anyway.
 */
import type { EditorView } from 'prosemirror-view';
import { pinLazyEditorBlock } from './lazyBlocks';
import { revealTablePosition } from './nodeviews/table';

const REVEAL_CLASS = 'znote-block-revealed';
const DEFAULT_HOLD_MS = 1200;
const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

/** Temporarily render a top-level block (and keep it laid out while scrolling). */
export function revealBlockElement(
  element: HTMLElement | null | undefined,
  holdMs: number = DEFAULT_HOLD_MS,
): void {
  if (!element || typeof element.classList === 'undefined') return;
  pinLazyEditorBlock(element, holdMs);
  eventSafeAdd(element);
  const previous = timers.get(element);
  if (previous !== undefined) clearTimeout(previous);
  const timer = setTimeout(() => {
    timers.delete(element);
    try {
      element.classList.remove(REVEAL_CLASS);
    } catch {
      // Detached.
    }
  }, holdMs);
  timers.set(element, timer);
}

function eventSafeAdd(element: HTMLElement): void {
  try {
    element.classList.add(REVEAL_CLASS);
  } catch {
    // Detached.
  }
}

/** Reveal the top-level block that contains an arbitrary descendant element. */
export function revealContainingEditorBlock(
  element: Element | null | undefined,
  holdMs: number = DEFAULT_HOLD_MS,
): HTMLElement | null {
  if (!element) return null;
  const block =
    (element.closest('.znote-surface > *') as HTMLElement | null) ??
    (element.closest('.znote-surface')?.firstElementChild as HTMLElement | null) ??
    null;
  if (block) revealBlockElement(block, holdMs);
  return block;
}

/** Top-level block DOM element that contains document position `pos`. */
export function topLevelBlockElementAtPos(
  view: EditorView | null | undefined,
  pos: number,
): HTMLElement | null {
  if (!view) return null;
  try {
    const doc = view.state.doc;
    const clamped = Math.max(0, Math.min(doc.content.size, Math.trunc(pos)));
    const resolved = doc.resolve(clamped);
    let blockPos: number;
    if (resolved.depth > 0) {
      blockPos = resolved.before(1);
    } else {
      let index = resolved.index(0);
      if (index >= doc.childCount) index = Math.max(0, doc.childCount - 1);
      let offset = 0;
      for (let i = 0; i < index; i += 1) offset += doc.child(i).nodeSize;
      blockPos = offset;
    }
    const dom = view.nodeDOM(blockPos);
    if (dom instanceof HTMLElement) return dom;
    if (dom && dom.parentElement instanceof HTMLElement) return dom.parentElement;
  } catch {
    // Best-effort only.
  }
  return null;
}

/** Temporarily force-render the block at a document position. */
export function revealBlockAtPos(
  view: EditorView | null | undefined,
  pos: number,
  holdMs: number = DEFAULT_HOLD_MS,
): HTMLElement | null {
  if (view) {
    try {
      revealTablePosition(view, view.state.doc, pos);
    } catch {
      // Best effort: tables without layout stay fully rendered.
    }
  }
  const block = topLevelBlockElementAtPos(view, pos);
  if (block) revealBlockElement(block, holdMs);
  return block;
}


/** Per-scroller generation so a newer jump cancels an older settle loop. */
const alignTokens = new WeakMap<HTMLElement, number>();

export interface AlignEditorElementOptions {
  /** Distance from the scroller's top edge to the target element's top. */
  desiredOffset?: number;
  maxPasses?: number;
}

/**
 * Scroll a (possibly lazily skipped) editor element into view, correcting for
 * layout changes as content-visibility renders newly-near blocks.
 *
 * CSS `content-visibility: auto` gives never-rendered blocks an approximate
 * intrinsic height, so a one-shot scroll to a far-off match/heading can land
 * short after the surrounding blocks lay out for real. Each pass reveals the
 * target block, scrolls by the measured delta, waits for the next paint, and
 * re-measures until the target is where it was requested (or passes run out).
 */
export function alignEditorElementInView(
  scroller: HTMLElement | null | undefined,
  element: HTMLElement | null | undefined,
  options: AlignEditorElementOptions = {},
): Promise<boolean> {
  if (!scroller || !element) return Promise.resolve(false);
  if (typeof scroller.getBoundingClientRect !== 'function') return Promise.resolve(false);
  const token = (alignTokens.get(scroller) ?? 0) + 1;
  alignTokens.set(scroller, token);
  const maxPasses = options.maxPasses ?? 6;
  const desired = options.desiredOffset ?? 8;
  revealContainingEditorBlock(element, 3200);
  return new Promise<boolean>((resolve) => {
    let passes = 0;
    const alive = (): boolean =>
      token === alignTokens.get(scroller) &&
      element.isConnected &&
      scroller.isConnected;
    const check = (): void => {
      if (!alive()) {
        resolve(false);
        return;
      }
      const scRect = scroller.getBoundingClientRect();
      const targetRect = element.getBoundingClientRect();
      if (!(scRect.height > 0)) {
        resolve(false);
        return;
      }
      const delta = targetRect.top - scRect.top - desired;
      const within = targetRect.top >= scRect.top - 1 && targetRect.bottom <= scRect.bottom + 1;
      if (Math.abs(delta) <= 2 || passes >= maxPasses) {
        resolve(within);
        return;
      }
      passes += 1;
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const next = Math.max(0, Math.min(maxScroll, scroller.scrollTop + delta));
      if (Math.abs(next - scroller.scrollTop) < 1) {
        resolve(within);
        return;
      }
      scroller.scrollTop = next;
      const again = (): void => {
        if (!alive()) {
          resolve(false);
          return;
        }
        check();
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(again));
      } else {
        setTimeout(again, 0);
      }
    };
    check();
  });
}
