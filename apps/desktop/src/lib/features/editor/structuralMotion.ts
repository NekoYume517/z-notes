/**
 * Short WAAPI transitions for user-triggered structural edits.
 *
 * Tagged transactions (`motionMeta.ts`) are prepared BEFORE ProseMirror
 * updates the DOM and played right after, using the Web Animations API only
 * (no inline style attributes, so the production CSP is not involved):
 *
 *  - `align`  — body paragraphs/headings and table cells slide from their old
 *               text position to the new alignment (horizontal and/or vertical).
 *  - `heading`— paragraph ↔ heading / heading level changes interpolate
 *               font-size, line-height and font-weight, while blocks below
 *               shift via FLIP.
 *  - `list`   — paragraph ↔ list toggles fade/slide the new list/paragraph and
 *               FLIP the blocks that moved.
 *  - `indent` — indent/outdent FLIPs the moved item horizontally and the
 *               following content vertically.
 *  - `move`   — dragging a block by the gutter handle or moving it with
 *               Alt+Arrow / the block menu glides the block from its old
 *               position (including the live drag-lift transform) and FLIPs
 *               the sibling blocks that make room.
 *
 * Everything respects `prefers-reduced-motion: reduce`, cancels any still
 * running motion before measuring (rapid consecutive actions never stack), and
 * never touches the document, selection or history.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import { alignmentTargetPositions } from './commands/align';
import type { StructuralMotionKind } from './motionMeta';
import { isTrailingPlaceholder } from './trailingParagraph';

export const MOTION_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
export const ALIGN_DURATION = 180;
export const HEADING_DURATION = 200;
export const LIST_DURATION = 180;
export const INDENT_DURATION = 200;
export const MOVE_DURATION = 220;

interface Point {
  left: number;
  top: number;
}

interface FlipCapture {
  type: string;
  key: string;
  /** Original document node (identity match beats duplicate-text keys). */
  node: PMNode;
  /** Viewport coordinates before the change. */
  rect: Point;
  /** Scroll offsets at capture time; with `rect` they give content coordinates. */
  scrollLeft: number;
  scrollTop: number;
  used: boolean;
}

interface AlignCapture {
  pos: number;
  point: Point;
  cell: boolean;
}

interface HeadingCapture {
  pos: number;
  fontSize: string;
  lineHeight: string;
  fontWeight: string;
}

export interface PreparedStructuralMotion {
  kind: StructuralMotionKind;
  flips?: FlipCapture[];
  /** Top-level block captures for a `move` transaction (drag lift included). */
  moveFlips?: FlipCapture[];
  align?: AlignCapture[];
  headings?: HeadingCapture[];
}

const activeAnimations = new Set<{ cancel?: () => void }>();

/** Stop any motion still running so a new edit measures static layout. */
export function cancelActiveMotion(): void {
  activeAnimations.forEach((animation) => {
    try {
      animation.cancel?.();
    } catch {
      // Ignore animations already finished/detached.
    }
  });
  activeAnimations.clear();
}

/** True when the OS asks for reduced motion. */
export function motionPrefersReduced(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
}

function animationSupported(): boolean {
  return (
    typeof HTMLElement !== 'undefined' &&
    typeof HTMLElement.prototype.animate === 'function'
  );
}

function canAnimate(el: Element | null | undefined): el is HTMLElement {
  return el instanceof HTMLElement && typeof el.animate === 'function';
}

function playAnimation(
  el: HTMLElement,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
): void {
  if (typeof el.animate !== 'function') return;
  try {
    const animation = el.animate(keyframes, options) as unknown as
      | { cancel?: () => void; addEventListener?: (type: string, listener: () => void) => void }
      | undefined;
    if (!animation) return;
    activeAnimations.add(animation);
    const cleanup = (): void => {
      activeAnimations.delete(animation);
    };
    animation.addEventListener?.('finish', cleanup);
    animation.addEventListener?.('cancel', cleanup);
  } catch {
    // Animation is purely decorative; never break editing if it fails.
  }
}

function blockElement(view: EditorView, pos: number): HTMLElement | null {
  try {
    const dom = view.nodeDOM(pos);
    return dom instanceof HTMLElement ? dom : null;
  } catch {
    return null;
  }
}

/** Top-left of an element's rendered text (first line when multiple). */
function contentPoint(el: HTMLElement): Point | null {
  if (typeof document === 'undefined' || typeof document.createRange !== 'function') return null;
  try {
    const range = document.createRange();
    range.selectNodeContents(el);
    let rect: { left: number; top: number } | null = null;
    if (typeof range.getClientRects === 'function') {
      const rects = range.getClientRects();
      if (rects && rects.length > 0) rect = rects[0];
    }
    if (!rect && typeof range.getBoundingClientRect === 'function') {
      rect = range.getBoundingClientRect();
    }
    if (!rect) return null;
    return { left: rect.left, top: rect.top };
  } catch {
    return null;
  }
}

const FLIP_TYPES = new Set([
  'paragraph',
  'heading',
  'list_item',
  'task_item',
  'bullet_list',
  'ordered_list',
  'task_list',
  'blockquote',
  'code_block',
  'table',
  'callout',
  'details',
  'math_block',
  'hr',
  'html_block',
]);

function flipKey(node: PMNode): string {
  return `${node.type.name}\u0000${node.textContent.slice(0, 120)}`;
}

function hasUsableRect(rect: { width: number; height: number; left: number; top: number }): boolean {
  return rect.width !== 0 || rect.height !== 0 || rect.left !== 0 || rect.top !== 0;
}

function scrollOffset(view: EditorView): Point {
  try {
    const host = (view.dom as HTMLElement).closest?.('.editor-scroll') as HTMLElement | null;
    if (host) return { left: host.scrollLeft || 0, top: host.scrollTop || 0 };
  } catch {
    // Standalone view or non-DOM test double: no scroll compensation needed.
  }
  if (typeof window !== 'undefined') {
    return { left: window.scrollX || 0, top: window.scrollY || 0 };
  }
  return { left: 0, top: 0 };
}

function captureFlips(state: EditorState, view: EditorView): FlipCapture[] {
  const out: FlipCapture[] = [];
  const scroll = scrollOffset(view);
  state.doc.descendants((node, pos) => {
    if (!FLIP_TYPES.has(node.type.name)) return true;
    const el = blockElement(view, pos);
    if (!el) return true;
    const rect = el.getBoundingClientRect();
    if (!hasUsableRect(rect)) return true;
    out.push({
      type: node.type.name,
      key: flipKey(node),
      node,
      rect: { left: rect.left, top: rect.top },
      scrollLeft: scroll.left,
      scrollTop: scroll.top,
      used: false,
    });
    return true;
  });
  return out;
}

/**
 * Capture the top-level blocks only. Nested content moves with its parent, so
 * one FLIP per top-level block avoids double-translating children. The
 * trailing placeholder blank line is invariant and skipped. The dragged block
 * is measured with its live `.znote-block-dragging` transform
 * (`getBoundingClientRect` includes it), so it glides from where the pointer
 * left it into its final slot.
 */
function captureTopLevelFlips(state: EditorState, view: EditorView): FlipCapture[] {
  const out: FlipCapture[] = [];
  const scroll = scrollOffset(view);
  state.doc.forEach((node, offset) => {
    if (isTrailingPlaceholder(node)) return;
    const el = blockElement(view, offset);
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!hasUsableRect(rect)) return;
    out.push({
      type: node.type.name,
      key: flipKey(node),
      node,
      rect: { left: rect.left, top: rect.top },
      scrollLeft: scroll.left,
      scrollTop: scroll.top,
      used: false,
    });
  });
  return out;
}

/** Paragraph / heading blocks touched by the selection (including in lists). */
function textblockPositions(state: EditorState): number[] {
  const out = new Set<number>();
  const { selection, doc } = state;
  const { $from, $to } = selection;
  const add = (pos: number, node: PMNode): void => {
    if (node.type.name === 'paragraph' || node.type.name === 'heading') out.add(pos);
  };
  if ($from.parent.type.name === 'paragraph' || $from.parent.type.name === 'heading') {
    add($from.before($from.depth), $from.parent);
  }
  if (!selection.empty) {
    doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
      if (node.type.name === 'paragraph' || node.type.name === 'heading') {
        add(pos, node);
        return false;
      }
      return true;
    });
  }
  return [...out].sort((a, b) => a - b);
}

function computedStyleOf(el: HTMLElement): {
  fontSize: string;
  lineHeight: string;
  fontWeight: string;
} {
  const fallback = { fontSize: '16px', lineHeight: 'normal', fontWeight: '400' };
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return fallback;
  }
  try {
    const style = window.getComputedStyle(el);
    return {
      fontSize: style.fontSize || fallback.fontSize,
      lineHeight: style.lineHeight || fallback.lineHeight,
      fontWeight: style.fontWeight || fallback.fontWeight,
    };
  } catch {
    return fallback;
  }
}

/**
 * Measure everything the motion needs from the PRE-update DOM. Returns null
 * when reduced motion is on, animation is unavailable or there is nothing to
 * animate.
 */
export function prepareStructuralMotion(
  oldState: EditorState,
  view: EditorView,
  kind: StructuralMotionKind,
): PreparedStructuralMotion | null {
  cancelActiveMotion();
  if (motionPrefersReduced() || !animationSupported()) return null;
  const prepared: PreparedStructuralMotion = { kind };

  if (kind === 'heading' || kind === 'list' || kind === 'indent') {
    prepared.flips = captureFlips(oldState, view);
  }

  if (kind === 'move') {
    prepared.moveFlips = captureTopLevelFlips(oldState, view);
  }

  if (kind === 'heading') {
    prepared.headings = [];
    for (const pos of textblockPositions(oldState)) {
      const el = blockElement(view, pos);
      if (!el) continue;
      const style = computedStyleOf(el);
      prepared.headings.push({ pos, ...style });
    }
  }

  if (kind === 'align') {
    prepared.align = [];
    for (const pos of alignmentTargetPositions(oldState)) {
      const el = blockElement(view, pos);
      if (!el) continue;
      const cell = el.tagName === 'TD' || el.tagName === 'TH';
      // For a cell, measure its first block's text rect: a Range over the
      // whole cell spans block boundaries and reports full-width line boxes
      // whose left edge never moves with text-align; the inner paragraph's
      // text rect tracks both horizontal and vertical alignment.
      const measure = cell ? ((el.firstElementChild as HTMLElement | null) ?? el) : el;
      const point = contentPoint(measure);
      if (!point) continue;
      prepared.align.push({ pos, point, cell });
    }
  }

  return prepared;
}

function hasAnimatedAncestor(el: Element, animated: Set<Element>, view: EditorView): boolean {
  let parent: Element | null = el.parentElement;
  while (parent) {
    if (animated.has(parent)) return true;
    if (parent === view.dom) break;
    parent = parent.parentElement;
  }
  return false;
}

function listAnchorElement(state: EditorState, view: EditorView): HTMLElement | null {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const name = $from.node(depth).type.name;
    if (name === 'bullet_list' || name === 'ordered_list' || name === 'task_list') {
      const el = blockElement(view, $from.before(depth));
      if (el) return el;
    }
  }
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const name = $from.node(depth).type.name;
    if (name === 'paragraph' || name === 'heading') {
      const el = blockElement(view, $from.before(depth));
      if (el) return el;
    }
  }
  return null;
}

/**
 * Play the prepared motion after ProseMirror has updated the DOM to
 * `newState`. Never throws and never mutates the document/selection.
 */
export function playStructuralMotion(
  view: EditorView,
  prepared: PreparedStructuralMotion,
  newState: EditorState,
): void {
  const animated = new Set<Element>();

  // 1. FLIP for blocks that moved to a new position (list toggle / heading /
  // indent). Matching uses type + text so reused or re-created DOM nodes both
  // resolve, and an ancestor already animating suppresses nested duplicates.
  // Old and new rects are converted to content coordinates with the scroll
  // offsets at each measurement, so a `scrollIntoView` jump during the update
  // never adds a spurious delta to otherwise unchanged blocks.
  const nowScroll = scrollOffset(view);
  const flipDelta = (match: FlipCapture, rect: DOMRect): Point => ({
    left: match.rect.left + match.scrollLeft - (rect.left + nowScroll.left),
    top: match.rect.top + match.scrollTop - (rect.top + nowScroll.top),
  });
  const takeMatch = (pool: FlipCapture[], node: PMNode): FlipCapture | undefined => {
    const key = flipKey(node);
    const byIdentity = pool.find(
      (entry) => !entry.used && entry.node === node && entry.type === node.type.name,
    );
    if (byIdentity) return byIdentity;
    const byKey = pool.find(
      (entry) => !entry.used && entry.type === node.type.name && entry.key === key,
    );
    if (byKey) return byKey;
    // Re-created nodes with the same text/type (e.g. list toggles) match by key.
    return undefined;
  };
  if (prepared.flips && prepared.flips.length > 0) {
    const pool = prepared.flips;
    newState.doc.descendants((node, pos) => {
      if (!FLIP_TYPES.has(node.type.name)) return true;
      const el = blockElement(view, pos);
      if (!el) return true;
      const match = takeMatch(pool, node);
      if (!match) return true;
      match.used = true;
      const rect = el.getBoundingClientRect();
      if (!hasUsableRect(rect)) return true;
      const { left: dx, top: dy } = flipDelta(match, rect);
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return true;
      if (hasAnimatedAncestor(el, animated, view)) return true;
      if (!canAnimate(el)) return true;
      playAnimation(
        el,
        [
          { transform: `translate(${dx}px, ${dy}px)` },
          { transform: 'translate(0px, 0px)' },
        ],
        { duration: INDENT_DURATION, easing: MOTION_EASE },
      );
      animated.add(el);
      return true;
    });
  }

  // 1b. Top-level block reorder: the moved block (measured with its drag-lift
  // transform before the drop) and the siblings that shift glide into place.
  if (prepared.moveFlips && prepared.moveFlips.length > 0) {
    const pool = prepared.moveFlips;
    newState.doc.forEach((node, pos) => {
      if (isTrailingPlaceholder(node)) return;
      const el = blockElement(view, pos);
      if (!el) return;
      const match = takeMatch(pool, node);
      if (!match) return;
      match.used = true;
      const rect = el.getBoundingClientRect();
      if (!hasUsableRect(rect)) return;
      const { left: dx, top: dy } = flipDelta(match, rect);
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
      if (!canAnimate(el)) return;
      playAnimation(
        el,
        [
          { transform: `translate(${dx}px, ${dy}px)` },
          { transform: 'translate(0px, 0px)' },
        ],
        { duration: MOVE_DURATION, easing: MOTION_EASE },
      );
      animated.add(el);
    });
  }

  // 2. Heading ↔ paragraph / heading level: interpolate typography.
  if (prepared.kind === 'heading' && prepared.headings) {
    for (const entry of prepared.headings) {
      const el = blockElement(view, entry.pos);
      if (!el || !canAnimate(el)) continue;
      const next = computedStyleOf(el);
      playAnimation(
        el,
        [
          {
            fontSize: entry.fontSize,
            lineHeight: entry.lineHeight,
            fontWeight: entry.fontWeight,
          },
          {
            fontSize: next.fontSize,
            lineHeight: next.lineHeight,
            fontWeight: next.fontWeight,
          },
        ],
        { duration: HEADING_DURATION, easing: MOTION_EASE },
      );
      animated.add(el);
    }
  }

  // 3. Alignment: slide paragraph/heading text or cell content from the old
  // rendered position to the new one.
  if (prepared.kind === 'align' && prepared.align) {
    for (const entry of prepared.align) {
      const el = blockElement(view, entry.pos);
      if (!el) continue;
      const cell = entry.cell;
      const target = cell
        ? ((el.firstElementChild as HTMLElement | null) ?? el)
        : el;
      if (!canAnimate(target) || animated.has(target)) continue;
      const nextPoint = contentPoint(target);
      if (!nextPoint) continue;
      const dx = entry.point.left - nextPoint.left;
      const dy = entry.point.top - nextPoint.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      playAnimation(
        target,
        [
          { transform: `translate(${dx}px, ${dy}px)` },
          { transform: 'translate(0px, 0px)' },
        ],
        { duration: ALIGN_DURATION, easing: MOTION_EASE },
      );
      animated.add(target);
    }
  }

  // 4. List toggle: fade/slide the new list container or paragraph.
  if (prepared.kind === 'list') {
    const el = listAnchorElement(newState, view);
    if (el && canAnimate(el) && !animated.has(el) && !hasAnimatedAncestor(el, animated, view)) {
      playAnimation(
        el,
        [
          { opacity: 0, transform: 'translateY(6px)' },
          { opacity: 1, transform: 'translateY(0px)' },
        ],
        { duration: LIST_DURATION, easing: MOTION_EASE },
      );
      animated.add(el);
    }
  }
}
