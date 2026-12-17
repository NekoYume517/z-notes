import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { CompletionContext } from '@codemirror/autocomplete';

import {
  CHINESE_LATEX_ALIASES,
  DEFAULT_MATH_BLOCK_SOURCE,
  DEFAULT_MATH_INLINE_SOURCE,
  applyLatexTemplate,
  mathCompletionSource,
} from './mathCompletion';

function completionsAt(doc: string, pos = doc.length) {
  const state = EditorState.create({ doc });
  return mathCompletionSource()(new CompletionContext(state, pos, false));
}

describe('OSS-backed LaTeX completion source', () => {
  it('returns command completions from codemirror-lang-latex after a backslash', () => {
    const result = completionsAt('\\fr');
    expect(result).not.toBeNull();
    expect(result!.from).toBe(0);
    const labels = result!.options.map((option) => option.label);
    expect(labels).toContain('\\frac');
    const frac = result!.options.find((option) => option.label === '\\frac')!;
    expect(frac.apply).toBeTypeOf('function');
    const alpha = result!.options.find((option) => option.label === '\\alpha');
    expect(alpha?.detail).toBeTruthy();
  });

  it('merges the math-only symbol commands the OSS base source omits outside math mode', () => {
    const result = completionsAt('\\pm');
    expect(result).not.toBeNull();
    const labels = new Set(result!.options.map((option) => option.label));
    expect(labels.has('\\pm')).toBe(true);
    expect(labels.has('\\times')).toBe(true);
    expect(labels.has('\\frac')).toBe(true);
  });

  it('completes environment names from the OSS environment table', () => {
    const result = completionsAt('\\begin{mat');
    expect(result).not.toBeNull();
    const labels = result!.options.map((option) => option.label);
    expect(labels).toContain('matrix');
    expect(labels).toContain('pmatrix');
  });

  it('associates Chinese keywords with OSS commands and templates', () => {
    const result = completionsAt('分数');
    expect(result).not.toBeNull();
    expect(result!.from).toBe(0);
    expect(result!.options[0]?.label).toBe('\\frac');
    expect(result!.options[0]?.detail).toBe('分数');
    expect(result!.options[0]?.apply).toBeTypeOf('function');

    const sqrt = completionsAt('根号');
    expect(sqrt!.options[0]?.label).toBe('\\sqrt');
    expect(completionsAt('不存在的词')).toBeNull();
  });

  it('keeps the alias table small and maps every alias to a real OSS command', async () => {
    const { commandIndex } = await import('codemirror-lang-latex');
    expect(CHINESE_LATEX_ALIASES.length).toBeLessThan(60);
    for (const alias of CHINESE_LATEX_ALIASES) {
      expect(
        commandIndex.has(alias.label) ||
          alias.label.startsWith('\\begin{') ||
          alias.label === '\\sqrt[n]',
        alias.label,
      ).toBe(true);
    }
  });

  it('places the caret inside the first braces when applying a template', () => {
    const dispatched: unknown[] = [];
    const fakeView = {
      dispatch: (spec: unknown) => dispatched.push(spec),
    };
    const apply = applyLatexTemplate('\\frac{}{}') as (
      view: unknown,
      completion: unknown,
      from: number,
      to: number,
    ) => void;
    apply(fakeView, null, 2, 4);
    expect(dispatched).toEqual([
      {
        changes: { from: 2, to: 4, insert: '\\frac{}{}' },
        selection: { anchor: 2 + '\\frac{'.length },
      },
    ]);
  });

  it('provides default templates for insertion commands', () => {
    expect(DEFAULT_MATH_BLOCK_SOURCE.length).toBeGreaterThan(0);
    expect(DEFAULT_MATH_INLINE_SOURCE.length).toBeGreaterThan(0);
  });
});
