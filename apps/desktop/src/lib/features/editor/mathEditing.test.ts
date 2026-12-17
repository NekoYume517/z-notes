import { describe, expect, it } from 'vitest';

import {
  applyLatexBackspace,
  applyLatexPairInput,
  insertLatexText,
} from './mathEditing';

describe('LaTeX bracket pairing', () => {
  it('auto-pairs braces, parentheses and brackets and places the caret inside', () => {
    expect(applyLatexPairInput({ value: '', start: 0, end: 0 }, '{')).toEqual({
      value: '{}',
      start: 1,
      end: 1,
    });
    expect(applyLatexPairInput({ value: '\\frac', start: 5, end: 5 }, '{')).toEqual({
      value: '\\frac{}',
      start: 6,
      end: 6,
    });
    expect(applyLatexPairInput({ value: '', start: 0, end: 0 }, '(')?.value).toBe('()');
    expect(applyLatexPairInput({ value: '', start: 0, end: 0 }, '[')?.value).toBe('[]');
  });

  it('wraps selected text and keeps it selected', () => {
    expect(applyLatexPairInput({ value: 'x + y', start: 0, end: 5 }, '{')).toEqual({
      value: '{x + y}',
      start: 1,
      end: 6,
    });
  });

  it('skips over an existing closer instead of duplicating it', () => {
    // caret between { and } in "\frac{}"
    expect(applyLatexPairInput({ value: '\\frac{}', start: 6, end: 6 }, '}')).toEqual({
      value: '\\frac{}',
      start: 7,
      end: 7,
    });
    expect(applyLatexPairInput({ value: '()', start: 1, end: 1 }, ')')?.start).toBe(2);
  });

  it('returns null for ordinary characters', () => {
    expect(applyLatexPairInput({ value: '', start: 0, end: 0 }, 'x')).toBeNull();
    expect(applyLatexPairInput({ value: '', start: 0, end: 0 }, '\\')).toBeNull();
    expect(applyLatexPairInput({ value: '', start: 0, end: 0 }, '}')).toBeNull();
  });

  it('deletes an empty pair with one Backspace', () => {
    expect(applyLatexBackspace({ value: '{}', start: 1, end: 1 })).toEqual({
      value: '',
      start: 0,
      end: 0,
    });
    expect(applyLatexBackspace({ value: 'a()', start: 2, end: 2 })).toEqual({
      value: 'a',
      start: 1,
      end: 1,
    });
    expect(applyLatexBackspace({ value: '{}', start: 2, end: 2 })).toBeNull();
    expect(applyLatexBackspace({ value: 'ab', start: 1, end: 1 })).toBeNull();
  });

  it('inserts plain text at the selection (Tab indentation)', () => {
    expect(insertLatexText({ value: 'ab', start: 1, end: 1 }, '  ')).toEqual({
      value: 'a  b',
      start: 3,
      end: 3,
    });
    expect(insertLatexText({ value: 'abcd', start: 1, end: 3 }, '  ')).toEqual({
      value: 'a  d',
      start: 3,
      end: 3,
    });
  });
});
