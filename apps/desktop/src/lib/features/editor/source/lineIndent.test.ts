import { describe, expect, it } from 'vitest';
import { computeLineIndentEdits, type LineIndentEdit } from './lineIndent';

function apply(doc: string, edits: readonly LineIndentEdit[]): string {
  let out = doc;
  for (const edit of [...edits].sort((a, b) => b.from - a.from)) {
    out = out.slice(0, edit.from) + edit.insert + out.slice(edit.to);
  }
  return out;
}

describe('computeLineIndentEdits', () => {
  it('indents the next bullet item by the previous item content column', () => {
    const doc = '- a\n- b\n';
    const atB = doc.indexOf('- b');
    const edits = computeLineIndentEdits(doc, atB, atB, 1);
    expect(apply(doc, edits)).toBe('- a\n  - b\n');
  });

  it('indents ordered list items by the ordered marker content column', () => {
    const doc = '1. a\n1. b\n';
    const atB = doc.indexOf('1. b');
    const edits = computeLineIndentEdits(doc, atB, atB, 1);
    expect(apply(doc, edits)).toBe('1. a\n   1. b\n');
  });

  it('moves a multi-line selection together and preserves its nested levels', () => {
    const doc = '- a\n- b\n  - c\n';
    const from = doc.indexOf('- b');
    const to = doc.indexOf('  - c') + 2;
    const edits = computeLineIndentEdits(doc, from, to, 1);
    expect(apply(doc, edits)).toBe('- a\n  - b\n    - c\n');
  });

  it('outdents nested items one level while keeping their relative hierarchy', () => {
    const doc = '- a\n  - b\n    - c\n';
    const from = doc.indexOf('  - b');
    const to = doc.indexOf('    - c') + 4;
    const edits = computeLineIndentEdits(doc, from, to, -1);
    expect(apply(doc, edits)).toBe('- a\n- b\n  - c\n');
  });

  it('outdents an ordered child back to the parent level', () => {
    const doc = '1. a\n   - b\n';
    const atB = doc.indexOf('   - b');
    const edits = computeLineIndentEdits(doc, atB, atB, -1);
    expect(apply(doc, edits)).toBe('1. a\n- b\n');
  });

  it('does nothing for paragraphs, top-level items and blank selections', () => {
    expect(computeLineIndentEdits('hello\nworld\n', 0, 0, 1)).toEqual([]);
    expect(computeLineIndentEdits('hello\n', 0, 0, -1)).toEqual([]);
    expect(computeLineIndentEdits('- a\n- b\n', 0, 0, -1)).toEqual([]);
    expect(computeLineIndentEdits('- a\n\n- b\n', 4, 4, 1)).toEqual([]);
  });

  it('preserves CRLF line endings', () => {
    const doc = '- a\r\n- b\r\n';
    const atB = doc.indexOf('- b');
    const edits = computeLineIndentEdits(doc, atB, atB, 1);
    expect(apply(doc, edits)).toBe('- a\r\n  - b\r\n');
  });
});
