/**
 * Word / character count tests (node N15, contract item 3).
 *
 * The rules under test: CJK counts one per character, Latin counts one per
 * word, `characters` is every non-whitespace code point, and code blocks are
 * excluded from both totals but reported separately.
 */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from '../schema';
import { countDocument, countText, formatNumber, formatWordCount } from './word-count';

function paragraph(text: string): PMNode {
  return editorSchema.nodes.paragraph.create(
    null,
    text.length > 0 ? [editorSchema.text(text)] : [],
  );
}

function codeBlock(text: string): PMNode {
  return editorSchema.nodes.code_block.create(null, [editorSchema.text(text)]);
}

function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.nodes.doc.create(null, blocks);
}

describe('countText', () => {
  it('counts Latin by word and characters without whitespace', () => {
    expect(countText('Hello world')).toEqual({
      characters: 10,
      words: 2,
      cjkCharacters: 0,
      latinWords: 2,
    });
  });

  it('counts CJK by character and includes punctuation as characters only', () => {
    expect(countText('你好，世界！')).toEqual({
      characters: 6,
      words: 4,
      cjkCharacters: 4,
      latinWords: 0,
    });
  });

  it('counts mixed CJK and Latin separately', () => {
    expect(countText('Hello 世界！')).toEqual({
      characters: 8,
      words: 3,
      cjkCharacters: 2,
      latinWords: 1,
    });
  });

  it('keeps apostrophes and hyphens inside a word', () => {
    expect(countText("don't well-known 2026").words).toBe(3);
    expect(countText("don't").latinWords).toBe(1);
  });

  it('does not fuse words across punctuation', () => {
    expect(countText('one,two;three').latinWords).toBe(3);
  });

  it('counts an astral character once', () => {
    const count = countText('🙂');
    expect(count.characters).toBe(1);
    expect(count.words).toBe(0);
  });

  it('ignores whitespace entirely', () => {
    expect(countText(' \n\t ')).toEqual({
      characters: 0,
      words: 0,
      cjkCharacters: 0,
      latinWords: 0,
    });
  });
});

describe('countDocument', () => {
  it('does not fuse the last word of a block with the next block', () => {
    const count = countDocument(doc(paragraph('foo'), paragraph('bar')));
    expect(count.latinWords).toBe(2);
    expect(count.words).toBe(2);
    expect(count.characters).toBe(6);
  });

  it('excludes code blocks and reports them separately', () => {
    const count = countDocument(
      doc(paragraph('one two'), codeBlock('x y z'), paragraph('中文')),
    );
    expect(count.characters).toBe(8); // one two + 中文
    expect(count.words).toBe(2 + 2);
    expect(count.cjkCharacters).toBe(2);
    expect(count.latinWords).toBe(2);
    expect(count.codeCharacters).toBe(3);
    expect(count.codeWords).toBe(3);
  });

  it('counts inline code as prose', () => {
    const paragraphWithCode = editorSchema.nodes.paragraph.create(null, [
      editorSchema.text('run '),
      editorSchema.text('npm', [editorSchema.marks.code.create()]),
    ]);
    const count = countDocument(doc(paragraphWithCode));
    expect(count.latinWords).toBe(2);
    expect(count.codeCharacters).toBe(0);
  });

  it('counts table cell text and separated cells', () => {
    const cell = (text: string): PMNode =>
      editorSchema.nodes.table_cell.create(null, [paragraph(text)]);
    const table = editorSchema.nodes.table.create(null, [
      editorSchema.nodes.table_row.create(null, [cell('alpha'), cell('beta')]),
    ]);
    const count = countDocument(doc(table));
    expect(count.latinWords).toBe(2);
  });

  it('reports zero for an empty document', () => {
    const count = countDocument(doc(paragraph('')));
    expect(count).toEqual({
      characters: 0,
      words: 0,
      cjkCharacters: 0,
      latinWords: 0,
      codeCharacters: 0,
      codeWords: 0,
    });
  });
});

describe('formatting', () => {
  it('groups thousands deterministically', () => {
    expect(formatNumber(0)).toBe('0');
    expect(formatNumber(999)).toBe('999');
    expect(formatNumber(1234)).toBe('1,234');
    expect(formatNumber(1234567)).toBe('1,234,567');
  });

  it('renders the one-line summary', () => {
    expect(
      formatWordCount({
        characters: 1234,
        words: 567,
        cjkCharacters: 500,
        latinWords: 67,
        codeCharacters: 0,
        codeWords: 0,
      }),
    ).toBe('1,234 字符 · 567 词');
  });
});
