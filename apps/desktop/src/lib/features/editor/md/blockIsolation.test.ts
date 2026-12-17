import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';
import { editorDocToMarkdown, markdownToEditorDoc } from './toEditor';

const ATTACH_A = '[a.pdf](assets/a.pdf "application/pdf")';
const ATTACH_B = '[b.pdf](assets/b.pdf "application/pdf")';

function blockNames(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((child) => out.push(child.type.name));
  return out;
}

describe('following line never re-formats the previous line', () => {
  it('a $$ block right after a paragraph starts its own math block', () => {
    const source = '说明\n$$\nx^2\n$$\n';
    const doc = parseMarkdown(source);
    expect(blockNames(doc)).toEqual(['paragraph', 'math_block']);
    expect(doc.child(0).textContent).toBe('说明');
    expect(doc.child(1).attrs.source).toBe('x^2');
    expect(doc.child(1).attrs.blankBefore).toBe(false);
    expect(serializeMarkdown(doc)).toBe(source);

    const single = parseMarkdown('说明\n$$x$$\n');
    expect(blockNames(single)).toEqual(['paragraph', 'math_block']);
    expect(single.child(0).textContent).toBe('说明');
    expect(single.child(1).attrs.source).toBe('x');
  });

  it('a single-line paragraph followed by a MathJax-style $$...$$ line keeps the line', () => {
    const doc = parseMarkdown('第一行\n$$\n\\frac{a}{b}\n$$\n第二行\n');
    expect(blockNames(doc)).toEqual(['paragraph', 'math_block', 'paragraph']);
    doc.forEach((child) => {
      if (child.type.name === 'paragraph') expect(child.textContent).not.toContain('$$');
    });
  });

  it('a callout right after a paragraph does not merge into it', () => {
    const source = '说明\n:::info\n提醒\n:::\n';
    const doc = parseMarkdown(source);
    expect(blockNames(doc)).toEqual(['paragraph', 'callout']);
    expect(doc.child(0).textContent).toBe('说明');
    expect(doc.child(1).attrs.type).toBe('info');
    expect(doc.child(1).attrs.blankBefore).toBe(false);
    expect(doc.child(1).textContent).toBe('提醒');
    expect(serializeMarkdown(doc)).toBe(source);
  });

  it('a details toggle right after a paragraph does not merge into it', () => {
    const source =
      '说明\n<details markdown="1">\n<summary>标题</summary>\n\n正文\n\n</details>\n';
    const doc = parseMarkdown(source);
    expect(blockNames(doc)).toEqual(['paragraph', 'details']);
    expect(doc.child(0).textContent).toBe('说明');
    expect(doc.child(1).firstChild?.textContent).toBe('标题');
    expect(serializeMarkdown(doc)).toBe(source);
  });

  it('a code fence right after a paragraph starts its own code block', () => {
    const source = '说明\n```js\nx\n```\n';
    const doc = parseMarkdown(source);
    expect(blockNames(doc)).toEqual(['paragraph', 'code_block']);
    expect(doc.child(0).textContent).toBe('说明');
    expect(serializeMarkdown(doc)).toBe(source);
  });

  it('a --- line after a paragraph becomes a horizontal rule, not a heading', () => {
    const source = '说明\n---\n';
    const doc = parseMarkdown(source);
    expect(blockNames(doc)).toEqual(['paragraph', 'hr']);
    expect(doc.child(0).type.name).toBe('paragraph');
    expect(doc.child(0).textContent).toBe('说明');
    expect(serializeMarkdown(doc)).toBe(source);
  });

  it('an === line after a paragraph leaves the paragraph alone', () => {
    const doc = parseMarkdown('说明\n===\n');
    expect(doc.firstChild?.type.name).toBe('paragraph');
    expect(doc.firstChild?.textContent).toContain('说明');
    expect(blockNames(doc)).toEqual(['paragraph']);
  });

  it('keeps consecutive special blocks separate without blank lines between them', () => {
    const math = parseMarkdown('$$x$$\n$$y$$\n');
    expect(blockNames(math)).toEqual(['math_block', 'math_block']);
    expect(serializeMarkdown(math)).toBe('$$\nx\n$$\n$$\ny\n$$\n');

    const callouts = parseMarkdown(':::info\n甲\n:::\n:::note\n乙\n:::\n');
    expect(blockNames(callouts)).toEqual(['callout', 'callout']);
    expect(callouts.child(0).textContent).toBe('甲');
    expect(callouts.child(1).textContent).toBe('乙');

    const toggles = parseMarkdown(
      '<details markdown="1">\n<summary>a</summary>\n\nx\n\n</details>\n<details markdown="1">\n<summary>b</summary>\n\ny\n\n</details>\n',
    );
    expect(blockNames(toggles)).toEqual(['details', 'details']);
    expect(toggles.child(1).firstChild?.textContent).toBe('b');
  });

  it('an attachment link right after a paragraph becomes its own editor block', () => {
    const source = `第一行\n${ATTACH_A}\n`;
    // Markdown round-trip stays byte-exact.
    expect(serializeMarkdown(parseMarkdown(source))).toBe(source);
    const editor = markdownToEditorDoc(source).doc;
    expect(blockNames(editor)).toEqual(['paragraph', 'paragraph']);
    expect(editor.child(0).textContent).toBe('第一行');
    expect(editor.child(1).firstChild?.type.name).toBe('attachment');
    expect(editorDocToMarkdown(editor).markdown).toBe(`第一行\n\n${ATTACH_A}\n`);
  });
});

describe('one attachment per line', () => {
  it('splits consecutive attachment lines into one paragraph each', () => {
    const source = `${ATTACH_A}\n${ATTACH_B}\n`;
    // The Markdown layer still round-trips the author's bytes exactly.
    expect(serializeMarkdown(parseMarkdown(source))).toBe(source);

    const editor = markdownToEditorDoc(source).doc;
    expect(blockNames(editor)).toEqual(['paragraph', 'paragraph']);
    editor.forEach((paragraph) => {
      expect(paragraph.childCount).toBe(1);
      expect(paragraph.firstChild?.type.name).toBe('attachment');
    });
    // Saved Markdown is canonical: one attachment link per paragraph.
    expect(editorDocToMarkdown(editor).markdown).toBe(`${ATTACH_A}\n\n${ATTACH_B}\n`);
  });

  it('splits text and attachments on the same line into isolated paragraphs', () => {
    const editor = markdownToEditorDoc(`开头 ${ATTACH_A} 结尾\n`).doc;
    expect(blockNames(editor)).toEqual(['paragraph', 'paragraph', 'paragraph']);
    expect(editor.child(0).textContent).toBe('开头');
    expect(editor.child(1).firstChild?.type.name).toBe('attachment');
    expect(editor.child(2).textContent).toBe('结尾');
  });

  it('keeps marks on surrounding text and trims boundary line breaks', () => {
    const source = `**重点**\n${ATTACH_A}\n尾段\n`;
    const editor = markdownToEditorDoc(source).doc;
    expect(blockNames(editor)).toEqual(['paragraph', 'paragraph', 'paragraph']);
    const first = editor.child(0);
    expect(first.textContent).toBe('重点');
    expect(first.firstChild?.marks.map((mark) => mark.type.name)).toContain('strong');
    expect(editor.child(2).textContent).toBe('尾段');
    expect(editorDocToMarkdown(editor).markdown).toBe(`**重点**\n\n${ATTACH_A}\n\n尾段\n`);
  });

  it('splits attachments inside a blockquote without breaking the quote', () => {
    const doc = markdownToEditorDoc(`> ${ATTACH_A} ${ATTACH_B}\n`).doc;
    const quote = doc.firstChild!;
    expect(quote.type.name).toBe('blockquote');
    expect(quote.childCount).toBe(2);
    quote.forEach((paragraph) => {
      expect(paragraph.type.name).toBe('paragraph');
      expect(paragraph.childCount).toBe(1);
      expect(paragraph.firstChild?.type.name).toBe('attachment');
    });
  });

  it('splits images and attachments each into their own paragraph with surrounding text', () => {
    const doc = markdownToEditorDoc(`见图 ![图](assets/p.png) 与 ${ATTACH_A} 说明
`).doc;
    // One image / attachment per line: text runs stay in their own paragraphs
    // in order, boundary whitespace is trimmed and inline atoms get a paragraph each.
    expect(blockNames(doc)).toEqual([
      'paragraph',
      'paragraph',
      'paragraph',
      'paragraph',
      'paragraph',
    ]);
    expect(doc.child(0).textContent).toBe('见图');
    expect(doc.child(1).childCount).toBe(1);
    expect(doc.child(1).firstChild?.type.name).toBe('image');
    expect(doc.child(2).textContent).toBe('与');
    expect(doc.child(3).firstChild?.type.name).toBe('attachment');
    expect(doc.child(4).textContent).toBe('说明');
  });
});
