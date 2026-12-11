// ProseMirror cursor anchors for collaboration (N86). See README in index.ts.
import type { Node as PMNode } from 'prosemirror-model';
import type { CursorPosition } from './collabModel';
import { sectionLabel } from './collabModel';

export interface EditorSelection {
  anchor: number;
  head: number;
}

export type PositionMapper = (pos: number, assoc?: number) => number;

const POSITION_BYTES = 4;
const MAX_POSITION = 0xffff_ffff;

/** Encode a document position as four big-endian bytes. */
export function encodePosition(pos: number): Uint8Array {
  const value = Number.isFinite(pos) ? Math.trunc(pos) : 0;
  const clamped = Math.max(0, Math.min(MAX_POSITION, value));
  return Uint8Array.of(
    (clamped >>> 24) & 0xff,
    (clamped >>> 16) & 0xff,
    (clamped >>> 8) & 0xff,
    clamped & 0xff,
  );
}

/** Decode a position; anything that is not exactly four bytes is invalid. */
export function decodePosition(bytes: Uint8Array | null | undefined): number | null {
  if (!bytes || bytes.length !== POSITION_BYTES) return null;
  return ((bytes[0] << 24) >>> 0) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3];
}

/** Encode a ProseMirror selection (collapsed or ranged) for presence. */
export function encodeCursor(selection: EditorSelection): CursorPosition {
  return {
    anchor: encodePosition(selection.anchor),
    head: encodePosition(selection.head),
  };
}

/** Decode a presence cursor into document positions, or `null` if malformed. */
export function decodeCursor(cursor: CursorPosition | null): EditorSelection | null {
  if (!cursor) return null;
  const anchor = decodePosition(cursor.anchor);
  const head = decodePosition(cursor.head);
  if (anchor === null || head === null) return null;
  return { anchor, head };
}

/** Clamp a decoded selection into the current document. */
export function clampSelection(selection: EditorSelection, docSize: number): EditorSelection {
  const limit = Math.max(0, Math.trunc(docSize));
  return {
    anchor: Math.max(0, Math.min(limit, selection.anchor)),
    head: Math.max(0, Math.min(limit, selection.head)),
  };
}

/**
 * Re-anchor a cursor after a local edit using a transaction mapping.
 *
 * The selection's two ends are mapped with opposite associations so text
 * inserted exactly at the caret lands on the correct side: a caret stays
 * *after* text typed by the remote peer when `head` maps with assoc `1`.
 */
export function mapCursor(cursor: CursorPosition, map: PositionMapper): CursorPosition {
  const decoded = decodeCursor(cursor);
  if (!decoded) return cursor;
  return encodeCursor({
    anchor: Math.max(0, Math.trunc(map(decoded.anchor, -1))),
    head: Math.max(0, Math.trunc(map(decoded.head, 1))),
  });
}

/**
 * The short paragraph label for a document position.
 *
 * Mirrors the server's `section_label`, but derives the text from the
 * ProseMirror block containing the position instead of a flat string, so a
 * cursor inside a nested list or quote names that block.
 */
export function sectionForPos(doc: PMNode, pos: number): string {
  const clamped = Math.max(0, Math.min(doc.content.size, Math.trunc(pos)));
  try {
    const $pos = doc.resolve(clamped);
    const parent = $pos.parent;
    return sectionLabel(parent.textContent, $pos.textOffset);
  } catch {
    return '正文';
  }
}

/**
 * A document flattened to text, with the ProseMirror position of every text
 * boundary. `positions[i]` is the document position where character `i` starts
 * (and `positions[text.length]` is the end of the last text node).
 *
 * Blocks are joined with a newline so a position at a block boundary still
 * resolves to the right place; the newline itself maps to the following block's
 * start.
 */
export interface DocProjection {
  text: string;
  positions: number[];
}

export function projectDoc(doc: PMNode): DocProjection {
  let text = '';
  const positions: number[] = [0];
  let previousEnd: number | null = null;
  doc.descendants((node, pos) => {
    if (!node.isText) return true;
    // A block boundary (paragraph split, list item, quote) is a newline in the
    // flattened text even though ProseMirror stores no character for it.
    if (previousEnd !== null && pos > previousEnd) {
      text += '\n';
      positions.push(pos);
    }
    const value = node.text ?? '';
    for (let index = 0; index < value.length; index += 1) {
      text += value[index];
      positions.push(pos + index + 1);
    }
    previousEnd = pos + value.length;
    return false;
  });
  return { text, positions };
}

/** The text offset of the boundary at (or nearest before) a document position. */
export function offsetForPos(projection: DocProjection, pos: number): number {
  const target = Math.max(0, Math.trunc(pos));
  const { positions } = projection;
  let low = 0;
  let high = positions.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (positions[mid] <= target) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** The document position of a text offset, clamped into the projection. */
export function posForOffset(projection: DocProjection, offset: number): number {
  const { positions } = projection;
  const index = Math.max(0, Math.min(positions.length - 1, Math.trunc(offset)));
  return positions[index];
}

/**
 * Map one text offset from `oldText` to `newText`.
 *
 * The unchanged prefix and suffix are preserved exactly, which is what makes a
 * peer's caret "follow" an edit made elsewhere; an offset inside the changed
 * region lands at the start of that region rather than at a random neighbour.
 */
export function remapTextOffset(oldText: string, newText: string, offset: number): number {
  const limit = Math.min(oldText.length, newText.length);
  let prefix = 0;
  while (prefix < limit && oldText[prefix] === newText[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const clamped = Math.max(0, Math.min(oldText.length, Math.trunc(offset)));
  if (clamped <= prefix) return clamped;
  if (clamped >= oldText.length - suffix) {
    return newText.length - (oldText.length - clamped);
  }
  return prefix;
}

/**
 * A position mapper between two document versions, by text.
 *
 * Used after a *remote* update is folded into the open editor: the peer's caret
 * was reported against the previous text, so absolute positions no longer
 * describe it. Both projections are built once, so mapping every cached cursor
 * costs a binary search.
 */
export function docRemapper(
  oldDoc: PMNode,
  newDoc: PMNode,
): (pos: number, assoc?: number) => number {
  const before = projectDoc(oldDoc);
  const after = projectDoc(newDoc);
  return (pos: number) => {
    const offset = offsetForPos(before, pos);
    return posForOffset(after, remapTextOffset(before.text, after.text, offset));
  };
}



