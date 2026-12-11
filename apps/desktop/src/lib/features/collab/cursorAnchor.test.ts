import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from '../editor/schema';
import {
  clampSelection,
  decodeCursor,
  decodePosition,
  docRemapper,
  encodeCursor,
  encodePosition,
  mapCursor,
  offsetForPos,
  posForOffset,
  projectDoc,
  remapTextOffset,
  sectionForPos,
} from './cursorAnchor';

function paragraph(text: string): PMNode {
  return editorSchema.node('doc', null, [
    editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []),
  ]);
}

function paragraphs(...lines: string[]): PMNode {
  return editorSchema.node(
    'doc',
    null,
    lines.map((line) => editorSchema.node('paragraph', null, line ? [editorSchema.text(line)] : [])),
  );
}

describe('position encoding', () => {
  it('round-trips document positions through four big-endian bytes', () => {
    for (const pos of [0, 1, 42, 65_535, 1_000_000, 0xffff_ffff]) {
      const bytes = encodePosition(pos);
      expect(bytes).toHaveLength(4);
      expect(decodePosition(bytes)).toBe(pos);
    }
  });

  it('rejects malformed anchors instead of guessing', () => {
    expect(decodePosition(null)).toBeNull();
    expect(decodePosition(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(decodePosition(new Uint8Array([1, 2, 3, 4, 5]))).toBeNull();
  });

  it('encodes and decodes a ranged selection', () => {
    const selection = { anchor: 12, head: 30 };
    const cursor = encodeCursor(selection);
    expect(decodeCursor(cursor)).toEqual(selection);
    expect(decodeCursor(null)).toBeNull();
    expect(decodeCursor({ anchor: new Uint8Array([1]), head: new Uint8Array([2]) })).toBeNull();
  });

  it('clamps a cursor that points past the current document', () => {
    expect(clampSelection({ anchor: -3, head: 999 }, 40)).toEqual({ anchor: 0, head: 40 });
  });
});

describe('mapCursor', () => {
  it('moves both ends through a local edit mapping', () => {
    const cursor = encodeCursor({ anchor: 5, head: 9 });
    // Inserting two characters before position 6 shifts everything after it.
    const shifted = mapCursor(cursor, (pos) => (pos >= 6 ? pos + 2 : pos));
    expect(decodeCursor(shifted)).toEqual({ anchor: 5, head: 11 });
  });

  it('leaves a malformed cursor untouched', () => {
    const bad = { anchor: new Uint8Array([9]), head: new Uint8Array([8]) };
    expect(mapCursor(bad, (pos) => pos + 1)).toBe(bad);
  });
});

describe('text remapping (remote edits)', () => {
  it('flattens a document with the position of every text boundary', () => {
    const projection = projectDoc(paragraphs('ab', 'cd'));
    expect(projection.text).toBe('ab\ncd');
    // Paragraph one is 1..3, the newline boundary is the start of paragraph two
    // (4), whose text starts at 5.
    expect(projection.positions).toEqual([0, 2, 3, 5, 6, 7]);
    expect(offsetForPos(projection, 2)).toBe(1);
    expect(posForOffset(projection, 1)).toBe(2);
    expect(posForOffset(projection, 5)).toBe(7);
  });

  it('keeps the unchanged prefix and suffix of an insertion', () => {
    expect(remapTextOffset('abcd', 'XXabcd', 2)).toBe(4);
    expect(remapTextOffset('abcd', 'abcdYY', 2)).toBe(2);
    expect(remapTextOffset('abcd', 'abYYcd', 2)).toBe(2);
    expect(remapTextOffset('abcd', 'abYYcd', 3)).toBe(5);
    expect(remapTextOffset('abcd', 'abcd', 2)).toBe(2);
  });

  it('moves a peer caret onto the same text after a paragraph is inserted above', () => {
    const before = documentWithLine('第一行');
    const after = paragraphs('第零行', '第一行');
    // Between the first two characters: the same gap in the second line.
    expect(docRemapper(before, after)(3)).toBe(8);
    // The end of the line stays the end of that line, not the document start.
    expect(docRemapper(before, after)(4)).toBe(9);
  });

  it('clamps a caret whose text was deleted to the edit boundary', () => {
    const before = paragraphs('keep', 'gone');
    const after = paragraphs('keep');
    const map = docRemapper(before, after);
    expect(map(after.content.size + 1)).toBeLessThanOrEqual(after.content.size);
    expect(map(9999)).toBeLessThanOrEqual(after.content.size);
  });
});

function documentWithLine(text: string): PMNode {
  return editorSchema.node('doc', null, [
    editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []),
  ]);
}

describe('sectionForPos', () => {
  it('names the paragraph that contains the caret', () => {
    const doc = paragraph('第二段的内容');
    expect(sectionForPos(doc, 1)).toBe('第二段的内容');
    // A position past the end clamps instead of throwing.
    expect(sectionForPos(doc, 999)).toBe('第二段的内容');
  });

  it('falls back to the body label for a position that cannot resolve', () => {
    const doc = paragraph('x');
    expect(sectionForPos(doc, -10)).toBe('x');
  });
});


