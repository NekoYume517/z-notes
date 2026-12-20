import { describe, expect, it } from 'vitest';
import { splitMarkdownChunks } from './aiMarkdownChunks';

describe('splitMarkdownChunks', () => {
  it('splits at safe top-level blank lines and preserves the exact text', () => {
    const text = '# 标题\n\n第一段。\n\n第二段。\n\n## 下一节\n\n结尾';
    const chunks = splitMarkdownChunks(text);
    expect(chunks.join('')).toBe(text);
    expect(chunks).toEqual([
      '# 标题\n\n',
      '第一段。\n\n',
      '第二段。\n\n',
      '## 下一节\n\n',
      '结尾',
    ]);
  });

  it('never splits inside fenced code blocks, even across blank lines', () => {
    const text = '介绍\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n结尾';
    const chunks = splitMarkdownChunks(text);
    expect(chunks.join('')).toBe(text);
    expect(chunks).toHaveLength(3);
    expect(chunks[1]).toContain('const a = 1;');
    expect(chunks[1]).toContain('const b = 2;');
    expect(chunks.some((chunk) => chunk.includes('```js') && !chunk.includes('```\n\n'))).toBe(false);
  });

  it('keeps lists together across blank lines and cuts before the next block', () => {
    const text = '- 第一项\n\n- 第二项\n\n1. 有序\n\n> 引用\n\n## 之后';
    const chunks = splitMarkdownChunks(text);
    expect(chunks.join('')).toBe(text);
    // A list marker / blockquote right after a blank line is treated as a
    // continuation, so only the heading starts a new chunk.
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toBe('- 第一项\n\n- 第二项\n\n1. 有序\n\n> 引用\n\n');
    expect(chunks[1]).toBe('## 之后');
  });

  it('does not split indented code blocks or tables from a preceding blank line', () => {
    const indented = '段落\n\n    code line\n\n    code line 2\n\n结尾';
    const chunks = splitMarkdownChunks(indented);
    expect(chunks.join('')).toBe(indented);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toContain('code line 2');
    expect(chunks[1]).toBe('结尾');

    const table = '说明\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n结尾';
    const tableChunks = splitMarkdownChunks(table);
    expect(tableChunks.join('')).toBe(table);
    expect(tableChunks).toHaveLength(2);
    expect(tableChunks[0]).toContain('| 1 | 2 |');
  });

  it('keeps documents with link reference definitions as a single chunk', () => {
    const text = '见 [文档][ref]\n\n[ref]: https://example.com\n\n后续段落';
    expect(splitMarkdownChunks(text)).toEqual([text]);
  });

  it('preserves CRLF line endings and handles empty or unbroken text', () => {
    const crlf = '# 标题\r\n\r\n第一段\r\n\r\n第二段';
    const chunks = splitMarkdownChunks(crlf);
    expect(chunks.join('')).toBe(crlf);
    expect(chunks).toEqual(['# 标题\r\n\r\n', '第一段\r\n\r\n', '第二段']);

    expect(splitMarkdownChunks('')).toEqual(['']);
    expect(splitMarkdownChunks('一行没有空行的文本')).toEqual(['一行没有空行的文本']);
  });
});
