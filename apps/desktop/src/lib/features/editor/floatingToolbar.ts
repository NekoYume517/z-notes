/**
 * Selection floating toolbar helpers (N95).
 *
 * When the user selects text, a small toolbar (bold / italic / strikethrough /
 * inline code / link) floats just above the selection. Pure geometry + visibility
 * helpers live here so they can be unit-tested; `FloatingToolbar.svelte` draws
 * the buttons and `Editor.svelte` runs the commands.
 */
import { TextSelection, type EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

/** Toolbar commands shown on a text selection, in display order. */
export type FloatingCommandId = 'bold' | 'italic' | 'strike' | 'code' | 'link';

export const FLOATING_COMMANDS: readonly {
  id: FloatingCommandId;
  label: string;
  icon: import('../../design/icon/icons').IconName;
}[] = [
  { id: 'bold', label: '粗体', icon: 'bold' },
  { id: 'italic', label: '斜体', icon: 'italic' },
  { id: 'strike', label: '删除线', icon: 'strike' },
  { id: 'code', label: '行内代码', icon: 'inlinecode' },
  { id: 'link', label: '链接', icon: 'link' },
];

/** Approximate rendered toolbar width/height, used to centre it above the text. */
export const FLOATING_WIDTH = 216;
export const FLOATING_HEIGHT = 40;
/** Gap between the selection top and the toolbar bottom. */
export const FLOATING_GAP = 6;
/** Keep this far from the viewport edges on narrow windows. */
export const FLOATING_EDGE = 8;

/**
 * Whether a floating toolbar should be shown for the current selection.
 *
 * Any non-empty text range whose two endpoints sit inside text blocks
 * (paragraphs, headings, code blocks, paragraphs inside list items, table
 * cells, ...) qualifies — including selections spanning multiple blocks.
 * Node selections, AllSelection, gap cursors, collapsed carets, and ranges
 * with an endpoint at a container boundary (where the resolved parent is
 * `doc`, a table, ... rather than a textblock) get no toolbar.
 */
export function floatingToolbarVisible(state: EditorState): boolean {
  const { selection } = state;
  if (selection.empty) return false;
  // Only TextSelection describes an inline text range; NodeSelection,
  // AllSelection and GapCursor are never eligible.
  if (!(selection instanceof TextSelection)) return false;
  const { $from, $to } = selection;
  // `isTextblock` means a block node with inline content (so it already
  // implies `inlineContent`). Checking both endpoints keeps boundary
  // selections (endpoint parent = doc/table/list) from showing the bar.
  return $from.parent.isTextblock && $to.parent.isTextblock;
}

/**
 * Viewport point for the toolbar, centred above the selection and clamped
 * inside the window. Returns `null` when there is no layout (jsdom) or no
 * coordinates available for the selection.
 */
export function floatingToolbarAnchor(
  view: EditorView,
  from: number,
  to: number,
  viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth,
): { left: number; top: number } | null {
  try {
    const start = view.coordsAtPos(from);
    const end = view.coordsAtPos(to);
    if (!start || !end) return null;
    // A selection stays on one line when both endpoint rects share top and
    // height; tolerate sub-pixel rounding. Multi-line/multi-block selections
    // centre on the first line only, so a short or differently-indented last
    // line cannot drag the toolbar sideways.
    const sameLine =
      Math.abs(start.top - end.top) <= 1 &&
      Math.abs((start.bottom - start.top) - (end.bottom - end.top)) <= 1;
    const center = sameLine
      ? (Math.min(start.left, end.left) + Math.max(start.right, end.right)) / 2
      : (start.left + start.right) / 2;
    const left = Math.max(
      FLOATING_EDGE,
      Math.min(center - FLOATING_WIDTH / 2, viewportWidth - FLOATING_WIDTH - FLOATING_EDGE),
    );
    const top = Math.max(FLOATING_EDGE, start.top - FLOATING_HEIGHT - FLOATING_GAP);
    return { left, top };
  } catch {
    return null;
  }
}
