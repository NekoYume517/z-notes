import { describe, expect, it } from 'vitest';

import { parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';
import { editorDocToMarkdown, markdownToEditorDoc } from './toEditor';

const roundtrip = (markdown: string): string => serializeMarkdown(parseMarkdown(markdown));

describe('Docmost math inline', () => {
  it('parses $...$ into math_inline and round-trips byte-for-byte', () => {
    const source = '质能方程 $E = mc^2$ 成立。\n';
    expect(roundtrip(source)).toBe(source);
    const doc = parseMarkdown(source);
    const paragraph = doc.firstChild!;
    const names: string[] = [];
    paragraph.forEach((child) => names.push(child.type.name));
    expect(names).toEqual(['text', 'math_inline', 'text']);
    const math = paragraph.child(1);
    expect(math.attrs.source).toBe('E = mc^2');
    expect(editorDocToMarkdown(markdownToEditorDoc(source).doc).markdown).toBe(source);
  });

  it('handles adjacent and punctuation-adjacent formulas', () => {
    const source = 'a $x$ + $y$ = $z$.\n';
    expect(roundtrip(source)).toBe(source);
    const names: string[] = [];
    parseMarkdown(source).firstChild!.forEach((child) => names.push(child.type.name));
    expect(names.filter((name) => name === 'math_inline')).toHaveLength(3);
  });

  it('leaves currency, escaped dollars and code spans as ordinary text', () => {
    for (const source of [
      '价格 $5 和 $10。\n',
      '转义的 \\$x\\$ 不是公式。\n',
      '行内代码 `$x$` 不是公式。\n',
      '美元符号 @#$% 混排。\n',
      '$ x$ 不是公式。\n',
      '$x $ 不是公式。\n',
      '$x$2 不是公式。\n',
    ]) {
      const doc = parseMarkdown(source);
      let count = 0;
      doc.descendants((node) => {
        if (node.type.name === 'math_inline') count += 1;
        return true;
      });
      expect(count, source).toBe(0);
      // Escaped dollar signs are unescaped by CommonMark; everything else
      // round-trips as written and never opens a math node.
      const expected = source.replace(/\\\$/g, '$');
      expect(roundtrip(source), source).toBe(expected);
    }
  });

  it('does not parse $ inside fenced code', () => {
    const source = '```md\n$x$ 和 $$y$$\n```\n';
    expect(roundtrip(source)).toBe(source);
    expect(parseMarkdown(source).firstChild!.type.name).toBe('code_block');
  });

  it('keeps inline math inside headings and blockquotes', () => {
    const source = '# 标题 $a+b$\n\n> 引用 $c$\n';
    expect(roundtrip(source)).toBe(source);
    let count = 0;
    parseMarkdown(source).descendants((node) => {
      if (node.type.name === 'math_inline') count += 1;
      return true;
    });
    expect(count).toBe(2);
  });
});

describe('Docmost math block', () => {
  const canonical = '$$\n\\frac{a}{b}\n$$\n';

  it('parses a canonical display block and round-trips exactly', () => {
    expect(roundtrip(canonical)).toBe(canonical);
    const doc = parseMarkdown(canonical);
    const block = doc.firstChild!;
    expect(block.type.name).toBe('math_block');
    expect(block.attrs.source).toBe('\\frac{a}{b}');
    expect(editorDocToMarkdown(markdownToEditorDoc(canonical).doc).markdown).toBe(canonical);
  });

  it('supports multi-line sources with internal blank lines', () => {
    const source = '$$\na^2 + b^2 = c^2\n\n\\int_0^1 x\\,dx\n$$\n';
    expect(roundtrip(source)).toBe(source);
    expect(parseMarkdown(source).firstChild!.attrs.source).toBe(
      'a^2 + b^2 = c^2\n\n\\int_0^1 x\\,dx',
    );
  });

  it('accepts single-line $$...$$ and normalizes to the canonical block', () => {
    expect(roundtrip('$$x^2$$\n')).toBe('$$\nx^2\n$$\n');
    const doc = parseMarkdown('$$x^2$$\n');
    expect(doc.firstChild!.type.name).toBe('math_block');
    expect(doc.firstChild!.attrs.source).toBe('x^2');
  });

  it('keeps blank-line spacing and empty paragraphs around blocks', () => {
    const source = '前文\n\n$$\nx\n$$\n\n后文\n';
    expect(roundtrip(source)).toBe(source);
    const doc = parseMarkdown(source);
    expect(doc.child(0).type.name).toBe('paragraph');
    expect(doc.child(1).type.name).toBe('math_block');
    expect(doc.child(1).attrs.blankBefore).toBe(true);
    expect(doc.child(2).type.name).toBe('paragraph');
  });

  it('ignores $$ inside code fences', () => {
    const source = '```\n$$\nx\n$$\n```\n';
    expect(roundtrip(source)).toBe(source);
    expect(parseMarkdown(source).firstChild!.type.name).toBe('code_block');
  });

  it('works inside callout and details bodies', () => {
    const source = ':::note\n公式\n\n$$\na+b\n$$\n:::\n\n<details markdown="1">\n<summary>展开</summary>\n\n$$\nc\n$$\n\n</details>\n';
    expect(roundtrip(source)).toBe(source);
    const doc = parseMarkdown(source);
    expect(doc.firstChild!.type.name).toBe('callout');
    expect(doc.firstChild!.lastChild!.type.name).toBe('math_block');
    expect(doc.child(1).type.name).toBe('details');
    expect(doc.child(1).child(1).firstChild!.type.name).toBe('math_block');
  });

  it('round-trips mixed inline and block math through source conversion', () => {
    const source = '公式 $a$ 与\n\n$$\nb\n$$\n';
    expect(roundtrip(source)).toBe(source);
    const editorDoc = markdownToEditorDoc(source).doc;
    expect(editorDocToMarkdown(editorDoc).markdown).toBe(source);
  });
});
