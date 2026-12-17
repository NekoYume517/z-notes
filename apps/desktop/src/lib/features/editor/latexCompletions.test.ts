import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MATH_BLOCK_SOURCE,
  DEFAULT_MATH_INLINE_SOURCE,
  LATEX_COMPLETIONS,
  applyLatexCompletion,
  filterLatexCompletions,
  latexCompletionQueryAt,
} from './latexCompletions';

describe('LaTeX completion catalog', () => {
  it('covers common fractions, roots, sums, greek letters and environments', () => {
    const labels = new Set(LATEX_COMPLETIONS.map((entry) => entry.label));
    for (const label of [
      '\\frac',
      '\\sqrt',
      '\\sum',
      '\\int',
      '\\alpha',
      '\\omega',
      '\\times',
      '\\le',
      '\\infty',
      '\\partial',
      '\\begin{matrix}',
      '\\begin{cases}',
      '\\text',
      '\\vec',
      '\\sin',
      '\\log',
    ]) {
      expect(labels.has(label), label).toBe(true);
    }
  });

  it('places the caret inside plain-brace templates', () => {
    const frac = LATEX_COMPLETIONS.find((entry) => entry.label === '\\frac')!;
    expect(frac.insert).toBe('\\frac{}{}');
    expect(frac.insert.slice(0, frac.cursorOffset)).toBe('\\frac{');
    const sqrt = LATEX_COMPLETIONS.find((entry) => entry.label === '\\sqrt')!;
    expect(sqrt.insert).toBe('\\sqrt{}');
    expect(sqrt.cursorOffset).toBe('\\sqrt{'.length);
  });
});

describe('LaTeX completion query and filtering', () => {
  it('detects a backslash command prefix at the caret', () => {
    expect(latexCompletionQueryAt('\\fr', 3)).toEqual({ from: 0, to: 3, query: 'fr' });
    expect(latexCompletionQueryAt('a + \\frac{x}{', 11)).toBeNull();
    expect(latexCompletionQueryAt('\\', 1)).toEqual({ from: 0, to: 1, query: '' });
    expect(latexCompletionQueryAt('a \\\\ b', 6)).toBeNull();
  });

  it('supports Chinese keyword association', () => {
    expect(latexCompletionQueryAt('分数', 2)).toEqual({ from: 0, to: 2, query: '分数' });
    const matches = filterLatexCompletions('分数');
    expect(matches[0]?.label).toBe('\\frac');
    expect(filterLatexCompletions('根号')[0]?.label).toBe('\\sqrt');
  });

  it('ranks prefix matches before substring matches and respects the limit', () => {
    const matches = filterLatexCompletions('fr');
    expect(matches[0]?.label).toBe('\\frac');
    expect(matches.some((entry) => entry.label === '\\frac')).toBe(true);
    expect(filterLatexCompletions('', 5)).toHaveLength(5);
    expect(filterLatexCompletions('zzz-no-such-command')).toEqual([]);
  });

  it('accepts a completion and replaces the active command token', () => {
    const frac = LATEX_COMPLETIONS.find((entry) => entry.label === '\\frac')!;
    const accepted = applyLatexCompletion('a + \\fr + b', 7, frac)!;
    expect(accepted.value).toBe('a + \\frac{}{} + b');
    expect(accepted.start).toBe('a + \\frac{'.length);
    expect(accepted.end).toBe(accepted.start);
  });

  it('inserts at the middle of a longer formula', () => {
    const alpha = LATEX_COMPLETIONS.find((entry) => entry.label === '\\alpha')!;
    const result = applyLatexCompletion('\\al + 1', 3, alpha)!;
    expect(result.value).toBe('\\alpha + 1');
    expect(result.start).toBe('\\alpha'.length);
  });

  it('provides default templates for insertion commands', () => {
    expect(DEFAULT_MATH_BLOCK_SOURCE.length).toBeGreaterThan(0);
    expect(DEFAULT_MATH_INLINE_SOURCE.length).toBeGreaterThan(0);
  });
});
