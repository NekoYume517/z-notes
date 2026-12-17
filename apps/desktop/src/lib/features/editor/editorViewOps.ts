/**
 * Editor view operations exposed through the session commands, plus pure
 * helpers for keeping URL hover cards anchored across document updates.
 */
import { TextSelection, type EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { editorSchema } from './schema';
import { externalLinkRuns, type ExternalLinkHit } from './externalLink';
import { clampSelection, decodeCursor } from '../collab/cursorAnchor';
import type { Presence } from '../collab/collabModel';

export function scrollToPosition(v: EditorView | null, pos: number): void {
  if (!v) return;
  const clamped = Math.max(0, Math.min(v.state.doc.content.size, pos));
  const selection = TextSelection.near(v.state.doc.resolve(clamped));
  v.dispatch(v.state.tr.setSelection(selection).scrollIntoView());
  v.focus();
}

/** Replace the selection (or the caret) with `text` linked to `href`. */
export function insertLinkIntoView(v: EditorView | null, href: string, text: string): void {
  if (!v) return;
  const { from, to } = v.state.selection;
  // Keep the selected text (and its inline marks) when the user accepted the
  // prefilled display text; otherwise the edit replaces the selection.
  const replace = from === to || text !== v.state.doc.textBetween(from, to, ' ');
  const tr = replace ? v.state.tr.insertText(text, from, to) : v.state.tr;
  const end = replace ? from + text.length : to;
  tr.addMark(from, end, editorSchema.marks.link.create({ href }));
  tr.setSelection(TextSelection.create(tr.doc, from, end));
  v.dispatch(tr);
  v.focus();
}

/** Viewport point for a document position, relative to the editor root. */
export function pointAtPosition(
  v: EditorView | null,
  rootEl: HTMLElement | undefined,
  pos: number,
): { left: number; top: number } | null {
  if (!v) return null;
  try {
    const clamped = Math.max(0, Math.min(v.state.doc.content.size, Math.trunc(pos)));
    const coords = v.coordsAtPos(clamped);
    const rect = rootEl?.getBoundingClientRect();
    return { left: coords.left - (rect?.left ?? 0), top: coords.top - (rect?.top ?? 0) };
  } catch {
    return null;
  }
}

/** Where a collaborator's caret currently sits, or `null` if unresolvable. */
export function remotePointFor(
  v: EditorView | null,
  rootEl: HTMLElement | undefined,
  presence: Presence,
): { left: number; top: number } | null {
  if (!v || !presence.cursor) return null;
  const decoded = decodeCursor(presence.cursor);
  if (!decoded) return null;
  return pointAtPosition(v, rootEl, clampSelection(decoded, v.state.doc.content.size).head);
}

/**
 * The document position a peer's cached caret currently resolves to.
 *
 * Exposed so a host (and the DOM tests) can verify that a remote caret stayed
 * anchored to the same text across a remote edit, which the on-screen pixel
 * position cannot express.
 */
export function remoteCursorPosition(
  v: EditorView | null,
  presenceList: readonly Presence[],
  clientId: number,
): number | null {
  const presence = presenceList.find((item) => item.clientId === clientId);
  if (!presence?.cursor || !v) return null;
  const decoded = decodeCursor(presence.cursor);
  return decoded ? clampSelection(decoded, v.state.doc.content.size).head : null;
}

/**
 * Select a document range (used by the floating-toolbar tests and by any host
 * that needs to drive a selection programmatically). Dispatches a real
 * transaction so the toolbar and collaboration broadcast react normally.
 */
export function selectRange(v: EditorView | null, from: number, to: number): void {
  if (!v) return;
  const limit = v.state.doc.content.size;
  const anchor = Math.max(0, Math.min(limit, from));
  const head = Math.max(0, Math.min(limit, to));
  v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, anchor, head)));
  v.focus();
}

/**
 * Insert plain text at the caret in one transaction.
 *
 * Exported for hosts and for the DOM tests that exercise typing-driven
 * behaviour (`[[` autocomplete) without a real keyboard.
 */
export function insertPlainText(v: EditorView | null, text: string): void {
  if (!v || text.length === 0) return;
  const { from, to } = v.state.selection;
  v.dispatch(v.state.tr.insertText(text, from, to));
  v.focus();
}

/**
 * Type `text` one character at a time through the same path the browser uses:
 * each character is offered to the Markdown input-rule handler first, then
 * inserted normally if no rule took it. Exposed for hosts and the DOM tests
 * that exercise "convert as you type" without a real keyboard.
 */
export function typeText(v: EditorView | null, text: string): void {
  if (!v || text.length === 0) return;
  for (const ch of text) {
    const { from, to } = v.state.selection;
    // Route through the same `handleTextInput` chain the browser uses so
    // Markdown input rules, code-block pairing and other handlers see the
    // character before ProseMirror inserts it.
    const handled = v.someProp('handleTextInput', (handler) =>
      handler(v, from, to, ch, () => v.state.tr.insertText(ch, from, to)),
    );
    if (handled) continue;
    v.dispatch(v.state.tr.insertText(ch, from, to));
  }
  v.focus();
}

/**
 * Find where an open URL card's link went in a remotely folded document.
 * Matches the link by href + text first, then by text alone (so an href-only
 * change resyncs), and only falls back to the same href when not editing;
 * returns null to close when the link cannot be identified.
 */
export function resolveRemoteHoverTarget(
  hover: { url: string; from: number; to: number },
  hoverEditing: boolean,
  before: EditorState,
  afterDoc: PMNode,
  map: (pos: number) => number,
): ExternalLinkHit | null {
  const hoverUrl = hover.url;
  const runs = externalLinkRuns(afterDoc, before.schema.marks.link);
  if (runs.length === 0) return null;
  const mappedFrom = map(hover.from);
  const mappedTo = map(hover.to);
  const textOf = (run: ExternalLinkHit): string => {
    try {
      return afterDoc.textBetween(run.from, run.to, '\n', '\n');
    } catch {
      return '';
    }
  };
  let oldText = '';
  try {
    oldText = before.doc.textBetween(hover.from, hover.to, '\n', '\n');
  } catch {
    oldText = '';
  }
  const distance = (run: ExternalLinkHit): number =>
    Math.abs(run.from - mappedFrom) + Math.abs(run.to - mappedTo);
  const closest = (list: ExternalLinkHit[]): ExternalLinkHit =>
    list.reduce((best, run) => (distance(run) < distance(best) ? run : best));

  const sameUrlAndText = runs.filter(
    (run) => run.url === hoverUrl && (oldText.length === 0 || textOf(run) === oldText),
  );
  if (sameUrlAndText.length > 0) return closest(sameUrlAndText);
  if (oldText.length > 0) {
    const sameText = runs.filter((run) => textOf(run) === oldText);
    if (sameText.length > 0) return closest(sameText);
  }
  if (!hoverEditing) {
    const sameUrl = runs.filter((run) => run.url === hoverUrl);
    if (sameUrl.length > 0) return closest(sameUrl);
  }
  return null;
}

/** Tallest the URL card gets (with its inline error row) when flipping. */
const URL_HOVER_CARD_HEIGHT = 96;
const URL_HOVER_CARD_WIDTH = 340;

/** Show the URL card below the external link (flipping above if needed). */
export function placeUrlHoverCard(
  v: EditorView,
  hit: ExternalLinkHit,
  pointer: { x: number; y: number },
): { left: number; top: number; above: boolean } {
  let left = pointer.x;
  let top = pointer.y + 16;
  let anchorTop: number | null = null;
  let above = false;
  try {
    const start = v.coordsAtPos(hit.from);
    const end = v.coordsAtPos(hit.to);
    left = Math.min(start.left, end.left);
    top = Math.max(start.bottom, end.bottom) + 6;
    anchorTop = Math.min(start.top, end.top);
  } catch {
    // No layout (jsdom): fall back to the pointer position.
  }
  if (typeof window !== 'undefined') {
    if (window.innerWidth > 0) {
      left = Math.max(8, Math.min(left, window.innerWidth - URL_HOVER_CARD_WIDTH - 8));
    }
    if (window.innerHeight > 0 && top + URL_HOVER_CARD_HEIGHT > window.innerHeight) {
      // Flip above by the card's bottom edge so a growing error row never
      // clips off the bottom of the viewport.
      if (anchorTop !== null && anchorTop - 6 - URL_HOVER_CARD_HEIGHT >= 8) {
        above = true;
        top = anchorTop - 6;
      } else {
        top = Math.max(8, window.innerHeight - URL_HOVER_CARD_HEIGHT - 8);
      }
    }
  }
  return { left, top, above };
}
