import { afterEach, describe, expect, it } from 'vitest';
import { clearAiHighlightCache, highlightAiCode, peekAiHighlight } from './aiHighlight';

afterEach(() => {
  clearAiHighlightCache();
});

describe('highlightAiCode range scanning', () => {
  it('maps highlight.js tokens back to exact UTF-16 ranges across HTML entities', () => {
    const code = 'const html = "<tag>&"; // 注释\nfunction greet(name) { return `hi ${name}`; }';
    const ranges = highlightAiCode(code, 'js');
    expect(ranges.length).toBeGreaterThan(0);
    // Ranges are sorted, non-overlapping and within the source bounds.
    let cursor = 0;
    for (const range of ranges) {
      expect(range.from).toBeGreaterThanOrEqual(cursor);
      expect(range.to).toBeGreaterThan(range.from);
      expect(range.to).toBeLessThanOrEqual(code.length);
      cursor = range.to;
    }
    const keyword = ranges.find((range) => range.classes.includes('hljs-keyword'));
    expect(keyword).toBeTruthy();
    expect(code.slice(keyword!.from, keyword!.to)).toBe('const');
    // The escaped string literal still maps to the original source slice.
    const stringRange = ranges.find(
      (range) => range.classes.includes('hljs-string') && code.slice(range.from, range.to).includes('<tag>'),
    );
    expect(stringRange).toBeTruthy();
    expect(code.slice(stringRange!.from, stringRange!.to)).toBe('"<tag>&"');
    const comment = ranges.find((range) => range.classes.includes('hljs-comment'));
    expect(comment && code.slice(comment.from, comment.to)).toContain('注释');
  });

  it('keeps nested function-title scopes and caches results', () => {
    const code = 'function hello() { return 1; }';
    const ranges = highlightAiCode(code, 'javascript');
    const title = ranges.find((range) => range.classes.includes('hljs-title'));
    expect(title).toBeTruthy();
    expect(code.slice(title!.from, title!.to)).toBe('hello');
    expect(title!.classes).toContain('hljs-title');
    expect(peekAiHighlight(code, 'javascript')).toBe(ranges);
    expect(highlightAiCode(code, 'javascript')).toBe(ranges);
  });

  it('returns no ranges for plain text, unknown languages or empty code', () => {
    expect(highlightAiCode('', 'js')).toEqual([]);
    expect(highlightAiCode('plain text', '')).toEqual([]);
    expect(highlightAiCode('plain text', null)).toEqual([]);
    expect(highlightAiCode('some code', 'definitely-not-a-language')).toEqual([]);
    expect(peekAiHighlight('plain text', '')).toEqual([]);
    expect(peekAiHighlight('const x = 1;', 'js')).toBeNull();
  });
});
