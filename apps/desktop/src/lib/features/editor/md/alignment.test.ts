import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from '../schema';
import { parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';
import { editorDocToMarkdown, markdownToEditorDoc } from './toEditor';
import { parseTableSidecar, tableSidecarFor } from '../tableLayout';
import {
  editorDocToSourceMarkdown,
  sourceMarkdownToEditorDoc,
} from '../source/convert';
import { stripTrailingPlaceholder } from '../trailingParagraph';

function paragraph(text: string, align: 'center' | 'right' | null = null): PMNode {
  return editorSchema.node('paragraph', { align }, text ? [editorSchema.text(text)] : []);
}

function heading(text: string, level: number, align: 'center' | 'right' | null = null): PMNode {
  return editorSchema.node('heading', { level, align }, [editorSchema.text(text)]);
}

type VAlign = 'top' | 'bottom' | null;

function cell(
  text: string,
  header: boolean,
  align: 'left' | 'center' | 'right' | null = null,
  valign: VAlign = null,
): PMNode {
  return editorSchema.node(
    header ? 'table_header' : 'table_cell',
    { align, valign },
    [editorSchema.nodes.paragraph.create(null, [editorSchema.text(text)])],
  );
}

function table(
  header: Array<PMNode>,
  rows: Array<Array<PMNode>>,
  attrs: Record<string, unknown> = {},
): PMNode {
  return editorSchema.node('table', attrs, [
    editorSchema.node('table_row', null, header),
    ...rows.map((cells) => editorSchema.node('table_row', null, cells)),
  ]);
}

function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

function blockSummary(document: PMNode): string[] {
  const out: string[] = [];
  document.forEach((child) => {
    const text =
      child.type.name === 'raw_block' || child.type.name === 'html_block'
        ? String(child.attrs.value ?? '')
        : child.textContent;
    out.push(`${child.type.name}:${text}:${String(child.attrs.align ?? '')}`);
  });
  return out;
}

describe('body alignment markdown sidecar', () => {
  it('round-trips a centered paragraph and a right heading through save + reopen', () => {
    const source = doc(paragraph('居中段落', 'center'), heading('右对齐标题', 2, 'right'));
    const { markdown, issues } = editorDocToMarkdown(source);
    expect(issues).toEqual([]);
    expect(markdown).toBe(
      '居中段落\n<!-- znotes-align center -->\n\n## 右对齐标题\n<!-- znotes-align right -->\n',
    );
    const mdDoc = parseMarkdown(markdown);
    expect(serializeMarkdown(mdDoc)).toBe(markdown);
    const reopened = markdownToEditorDoc(markdown);
    expect(reopened.issues).toEqual([]);
    expect(reopened.doc.toJSON()).toEqual(source.toJSON());
    // The sidecar is consumed: no html_block leaks into the editor document.
    expect(reopened.doc.childCount).toBe(2);
    expect(editorDocToMarkdown(reopened.doc).markdown).toBe(markdown);
  });

  it('writes no sidecar for default (left) blocks: existing notes stay byte-identical', () => {
    const plain = '普通段落\n\n## 标题\n\n> 引用\n';
    const { doc: parsed, issues } = markdownToEditorDoc(plain);
    expect(issues).toEqual([]);
    expect(editorDocToMarkdown(parsed).markdown).toBe(plain);
  });

  it('supports alignment inside blockquote, callout and details bodies', () => {
    const inner = paragraph('引用居中', 'center');
    const source = doc(
      editorSchema.node('blockquote', null, [inner]),
      editorSchema.node('callout', { type: 'info' }, [paragraph('提示右对齐', 'right')]),
      editorSchema.node('details', { open: true }, [
        editorSchema.node('details_summary', null, [editorSchema.text('标题')]),
        editorSchema.node('details_content', null, [paragraph('折叠居中', 'center')]),
      ]),
    );
    const { markdown, issues } = editorDocToMarkdown(source);
    expect(issues).toEqual([]);
    expect(markdown).toContain('> 引用居中\n> <!-- znotes-align center -->');
    expect(markdown).toContain(':::info\n提示右对齐\n<!-- znotes-align right -->\n:::');
    expect(markdown).toContain('<details markdown="1" open>');
    expect(markdown).toContain('折叠居中\n<!-- znotes-align center -->');
    const reopened = markdownToEditorDoc(markdown);
    expect(reopened.doc.toJSON()).toEqual(source.toJSON());
    expect(editorDocToMarkdown(reopened.doc).markdown).toBe(markdown);
  });

  it('treats an alignment sidecar without a preceding text block as an ordinary HTML block', () => {
    const source = '<!-- znotes-align center -->\n\n正文\n';
    const { doc: parsed } = markdownToEditorDoc(source);
    expect(parsed.firstChild?.type.name).toBe('html_block');
    expect(editorDocToMarkdown(parsed).markdown).toBe(
      '<!-- znotes-align center -->\n\n正文\n',
    );
  });

  it('keeps empty-paragraph spacing intact around aligned blocks', () => {
    const source = '前文\n\n\n居中段落\n<!-- znotes-align center -->\n\n后文\n';
    const { doc: parsed, issues } = markdownToEditorDoc(source);
    expect(issues).toEqual([]);
    expect(blockSummary(parsed)).toEqual([
      'paragraph:前文:',
      'paragraph::',
      'paragraph:居中段落:center',
      'paragraph:后文:',
    ]);
    expect(editorDocToMarkdown(parsed).markdown).toBe(source);
  });

  it('keeps aligned notes lossless through the source-mode bridge', () => {
    const source = '居中段落\n<!-- znotes-align right -->\n';
    const parsed = sourceMarkdownToEditorDoc(source);
    expect(parsed.issues).toEqual([]);
    expect(parsed.doc.firstChild?.attrs.align).toBe('right');
    const saved = editorDocToSourceMarkdown(parsed.doc);
    expect(saved.markdown).toBe(source);
    expect(saved.issues).toEqual([]);

    const alignedDoc = doc(paragraph('居中段落', 'center'));
    const canonical = editorDocToSourceMarkdown(alignedDoc);
    expect(canonical.markdown).toBe('居中段落\n<!-- znotes-align center -->\n');
    expect(sourceMarkdownToEditorDoc(canonical.markdown).doc.eq(alignedDoc)).toBe(true);
  });
});

describe('table cell alignment sidecar (9 combinations)', () => {
  it('encodes column horizontal alignment in GFM delimiters without a sidecar', () => {
    const source = doc(
      table(
        [cell('A', true, 'center'), cell('B', true, 'right')],
        [
          [cell('1', false, 'center'), cell('2', false, 'right')],
          [cell('3', false, 'center'), cell('4', false, 'right')],
        ],
      ),
    );
    const { markdown, issues } = editorDocToMarkdown(source);
    expect(issues).toEqual([]);
    expect(markdown).toBe('| A | B |\n| :---: | ---: |\n| 1 | 2 |\n| 3 | 4 |\n');
    expect(markdownToEditorDoc(markdown).doc.toJSON()).toEqual(source.toJSON());
  });

  it('writes valign and per-cell horizontal overrides in the sidecar and round-trips all nine modes', () => {
    const source = doc(
      table(
        [cell('A', true, null, 'top'), cell('B', true, null, null)],
        [
          [cell('1', false, 'center', 'top'), cell('2', false, 'right', 'bottom')],
          [cell('3', false, 'left', null), cell('4', false, null, 'bottom')],
        ],
      ),
    );
    const { markdown, issues } = editorDocToMarkdown(source);
    expect(issues).toEqual([]);
    const lines = markdown.trimEnd().split('\n');
    expect(lines.slice(0, 4)).toEqual([
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '| 3 | 4 |',
    ]);
    expect(lines[4]).toBe(
      '<!-- znotes-table {"align":[[null,null],["center","right"],["left",null]],"valign":[["top",null],["top","bottom"],[null,"bottom"]]} -->',
    );
    const reopened = markdownToEditorDoc(markdown);
    expect(reopened.issues).toEqual([]);
    expect(reopened.doc.toJSON()).toEqual(source.toJSON());
    expect(editorDocToMarkdown(reopened.doc).markdown).toBe(markdown);
  });

  it('combines layout dimensions and cell alignment in one sidecar in fixed key order', () => {
    const source = doc(
      table(
        [cell('A', true), cell('B', true)],
        [[cell('1', false, null, 'bottom'), cell('2', false)]],
        { colWidths: [120, 200], rowHeights: [44] },
      ),
    );
    const markdown = editorDocToMarkdown(source).markdown;
    expect(markdown).toContain(
      '<!-- znotes-table {"cols":[120,200],"rows":[44],"valign":[[null,null],["bottom",null]]} -->',
    );
    const reopened = markdownToEditorDoc(markdown).doc;
    expect(reopened.toJSON()).toEqual(source.toJSON());
    expect(editorDocToMarkdown(reopened).markdown).toBe(markdown);
  });

  it('keeps a plain table byte-identical and accepts old sidecars', () => {
    const plain = doc(
      table([cell('A', true), cell('B', true)], [[cell('1', false), cell('2', false)]]),
    );
    expect(editorDocToMarkdown(plain).markdown).toBe('| A | B |\n| --- | --- |\n| 1 | 2 |\n');
    expect(tableSidecarFor([120, 200], [44])).toBe(
      '<!-- znotes-table {"cols":[120,200],"rows":[44]} -->',
    );
    expect(parseTableSidecar('<!-- znotes-table {"cols":[120,200],"rows":[44]} -->')).toEqual({
      colWidths: [120, 200],
      rowHeights: [44],
    });
    expect(parseTableSidecar('<!-- znotes-table {"align":"bad"} -->')).toBeNull();
    expect(parseTableSidecar('<!-- znotes-table {"valign":[["middle","x"]]} -->')).toBeNull();
    // 'middle' is accepted and normalised to the default (null) in the grid.
    expect(
      parseTableSidecar('<!-- znotes-table {"valign":[["middle","top"]]} -->'),
    ).toEqual({
      colWidths: null,
      rowHeights: null,
      cellValigns: [[null, 'top']],
    });
  });

  it('round-trips table alignments through the source-mode bridge', () => {
    const source = doc(
      table(
        [cell('A', true, null, null), cell('B', true, null, null)],
        [[cell('1', false, 'center', 'top'), cell('2', false, 'right', 'bottom')]],
      ),
    );
    const markdown = editorDocToSourceMarkdown(source);
    const parsed = sourceMarkdownToEditorDoc(markdown.markdown);
    expect(parsed.issues).toEqual([]);
    expect(parsed.doc.eq(source)).toBe(true);
    expect(editorDocToSourceMarkdown(source).markdown).toBe(markdown.markdown);
  });
});

describe('trailing placeholder paragraph is never written to Markdown', () => {
  const placeholder = (): PMNode =>
    editorSchema.nodes.paragraph.create({ placeholder: true });

  it('omits only the auto-added placeholder paragraph', () => {
    const withPlaceholder = doc(paragraph('A'), placeholder());
    expect(editorDocToMarkdown(withPlaceholder).markdown).toBe('A\n');
    const source = editorDocToSourceMarkdown(withPlaceholder);
    expect(source.markdown).toBe('A\n');
    expect(stripTrailingPlaceholder(withPlaceholder).eq(doc(paragraph('A')))).toBe(true);
  });

  it('keeps user-authored trailing empty paragraphs byte-identical', () => {
    const intentional = doc(paragraph('A'), editorSchema.nodes.paragraph.create());
    expect(editorDocToMarkdown(intentional).markdown).toBe('A\n\n');
    expect(editorDocToSourceMarkdown(intentional).markdown).toBe('A\n\n');
  });

  it('writes the same bytes for a note ending in a table, code block or list', () => {
    const notes = [
      '| A | B |\n| --- | --- |\n| 1 | 2 |\n',
      '```js\nconst a = 1;\n```\n',
      '- one\n- two\n',
      '![图](assets/p.png "图")\n',
    ];
    for (const note of notes) {
      const { doc: parsed } = markdownToEditorDoc(note);
      const withBlank = doc(...childArray(parsed), placeholder());
      expect(editorDocToMarkdown(withBlank).markdown).toBe(note);
      expect(editorDocToSourceMarkdown(withBlank).markdown).toBe(note);
      // The placeholder is not part of Markdown: the stripped doc parses back
      // to the same blocks.
      expect(
        sourceMarkdownToEditorDoc(note).doc.eq(stripTrailingPlaceholder(withBlank)),
      ).toBe(true);
    }
  });
});

function childArray(document: PMNode): PMNode[] {
  const out: PMNode[] = [];
  document.forEach((child) => out.push(child));
  return out;
}

describe('images become their own paragraphs (Docmost export sample)', () => {
  it('splits ![image](...)（附图） into an image paragraph and a text paragraph', () => {
    const source =
      '![image-3ec3118a.png](assets/image-3ec3118a.png "image-3ec3118a.png")（附图）\n';
    // The Markdown layer keeps the original inline spelling byte-for-byte.
    expect(serializeMarkdown(parseMarkdown(source))).toBe(source);
    const { doc: parsed, issues } = markdownToEditorDoc(source);
    expect(issues).toEqual([]);
    expect(parsed.childCount).toBe(2);
    expect(parsed.child(0).childCount).toBe(1);
    const image = parsed.child(0).firstChild!;
    expect(image.type.name).toBe('image');
    expect(image.attrs.src).toBe('assets/image-3ec3118a.png');
    expect(image.attrs.alt).toBe('image-3ec3118a.png');
    expect(image.attrs.title).toBe('image-3ec3118a.png');
    expect(parsed.child(1).textContent).toBe('（附图）');
    // Canonical save: one image per line, each in its own paragraph.
    expect(editorDocToMarkdown(parsed).markdown).toBe(
      '![image-3ec3118a.png](assets/image-3ec3118a.png "image-3ec3118a.png")\n\n（附图）\n',
    );
  });

  it('splits consecutive images, text around images, and image + attachment mixes', () => {
    const source =
      '开头 ![一](assets/a.png#znotes-w=320 "一") 中间 ![二](assets/b.png) 结尾\n';
    const { doc: parsed } = markdownToEditorDoc(source);
    expect(parsed.childCount).toBe(5);
    expect(parsed.child(0).textContent).toBe('开头');
    expect(parsed.child(1).firstChild?.attrs.src).toBe('assets/a.png#znotes-w=320');
    expect(parsed.child(2).textContent).toBe('中间');
    expect(parsed.child(3).firstChild?.attrs.src).toBe('assets/b.png');
    expect(parsed.child(4).textContent).toBe('结尾');
    expect(editorDocToMarkdown(parsed).markdown).toBe(
      '开头\n\n![一](assets/a.png#znotes-w=320 "一")\n\n中间\n\n![二](assets/b.png)\n\n结尾\n',
    );

    const consecutive = '![a](assets/a.png)\n![b](assets/b.png)\n';
    const two = markdownToEditorDoc(consecutive).doc;
    expect(two.childCount).toBe(2);
    expect(two.child(0).firstChild?.type.name).toBe('image');
    expect(two.child(1).firstChild?.type.name).toBe('image');
    expect(editorDocToMarkdown(two).markdown).toBe(
      '![a](assets/a.png)\n\n![b](assets/b.png)\n',
    );

    const mixed =
      '[a.pdf](assets/a.pdf "application/pdf") ![图](assets/p.png "图")\n';
    const mixDoc = markdownToEditorDoc(mixed).doc;
    expect(mixDoc.childCount).toBe(2);
    expect(mixDoc.child(0).firstChild?.type.name).toBe('attachment');
    expect(mixDoc.child(1).firstChild?.type.name).toBe('image');
  });

  it('splits image paragraphs through the source-mode bridge while keeping width fragments', () => {
    const source = '文字 ![图](assets/p.png#znotes-w=280 "图") 说明\n';
    const parsed = sourceMarkdownToEditorDoc(source);
    expect(parsed.issues).toEqual([]);
    expect(parsed.doc.childCount).toBe(3);
    expect(parsed.doc.child(1).firstChild?.attrs.src).toBe('assets/p.png#znotes-w=280');
    // The untouched source spelling stays byte-identical (N73); the canonical
    // rich-editor save writes one image per paragraph.
    const untouched = editorDocToSourceMarkdown(parsed.doc);
    expect(untouched.markdown).toBe(source);
    expect(untouched.issues).toEqual([]);
    expect(editorDocToMarkdown(parsed.doc).markdown).toBe(
      '文字\n\n![图](assets/p.png#znotes-w=280 "图")\n\n说明\n',
    );
  });
});
