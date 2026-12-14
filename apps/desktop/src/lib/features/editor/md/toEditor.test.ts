/**
 * Markdown <-> editor schema adapter (node N54).
 *
 * The contract: converting a Markdown document into the editor schema keeps
 * every attachment attribute — including the `caption` that N48 added to the
 * Markdown layer — and converting back keeps it too. MIME/caption precedence
 * stays exactly the Markdown layer's rule (the MIME type wins the title slot),
 * and a document without a caption serializes byte-identically to before.
 *
 * Unknown nodes are degraded to text *and recorded*, never silently dropped.
 */
import { describe, expect, it } from 'vitest';
import { DOMSerializer, Schema, type Node as PMNode } from 'prosemirror-model';

import { editorSchema } from '../schema';
import { mdSchema, parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';
import {
  editorDocToMarkdown,
  editorDocToMdDoc,
  markdownToEditorDoc,
  mdDocToEditorDoc,
  type ConversionIssue,
} from './toEditor';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function nodesOfType(doc: PMNode, name: string): PMNode[] {
  const out: PMNode[] = [];
  doc.descendants((node) => {
    if (node.type.name === name) out.push(node);
    return true;
  });
  return out;
}

function attachments(doc: PMNode): PMNode[] {
  return nodesOfType(doc, 'attachment');
}

/** md source -> editor doc -> md text, keeping the issues for inspection. */
function roundtrip(source: string): {
  editorDoc: PMNode;
  markdown: string;
  issues: ConversionIssue[];
} {
  const { doc: editorDoc, issues: toEditor } = markdownToEditorDoc(source);
  const { markdown, issues: toMarkdown } = editorDocToMarkdown(editorDoc);
  return { editorDoc, markdown, issues: [...toEditor, ...toMarkdown] };
}

/** One full md -> editor -> md pass over an already-built Markdown document. */
function roundtripMdDoc(doc: PMNode): string {
  return editorDocToMarkdown(mdDocToEditorDoc(doc).doc).markdown;
}

/* -------------------------------------------------------------------------- */
/* Attachment metadata                                                         */
/* -------------------------------------------------------------------------- */

describe('md -> editor attachment conversion', () => {
  it('keeps href, filename, mime and caption', () => {
    const { doc, issues } = markdownToEditorDoc(
      '[报告.pdf](assets/报告.pdf "第一周进展")\n',
    );
    expect(issues).toEqual([]);
    expect(() => doc.check()).not.toThrow();

    const [node] = attachments(doc);
    expect(node.type).toBe(editorSchema.nodes.attachment);
    expect(node.attrs).toEqual({
      href: 'assets/报告.pdf',
      filename: '报告.pdf',
      mime: '',
      caption: '第一周进展',
      size: null,
    });
  });

  it('classifies a MIME title into mime, not caption', () => {
    const { doc } = markdownToEditorDoc(
      '[报告.pdf](assets/报告.pdf "application/pdf")\n',
    );
    const [node] = attachments(doc);
    expect(node.attrs).toMatchObject({ mime: 'application/pdf', caption: '' });
  });

  it('declares caption on the editor attachment node with an empty default', () => {
    const node = editorSchema.nodes.attachment.create({});
    expect(node.attrs.caption).toBe('');
  });

  it('renders the caption from the static toDOM fallback', () => {
    const node = editorSchema.nodes.attachment.create({
      filename: 'report.pdf',
      caption: 'Weekly report',
    });
    const dom = DOMSerializer.fromSchema(editorSchema).serializeNode(
      node,
    ) as HTMLElement;
    expect(dom.getAttribute('data-caption')).toBe('Weekly report');

    const plain = editorSchema.nodes.attachment.create({ filename: 'a.zip' });
    const plainDom = DOMSerializer.fromSchema(editorSchema).serializeNode(
      plain,
    ) as HTMLElement;
    expect(plainDom.hasAttribute('data-caption')).toBe(false);
  });
});

describe('md -> editor -> md round-trip', () => {
  it('preserves a caption', () => {
    const source = '[report.pdf](assets/report.pdf "Weekly report")\n';
    const { markdown, issues } = roundtrip(source);
    expect(issues).toEqual([]);
    expect(markdown).toBe(source);

    const [back] = attachments(parseMarkdown(markdown));
    expect(back.attrs.caption).toBe('Weekly report');
  });

  it('preserves a stored display width on images and video cards', () => {
    const image = roundtrip('![x](assets/a.jpg#znotes-w=420)\n');
    expect(image.issues).toEqual([]);
    expect(image.markdown).toBe('![x](assets/a.jpg#znotes-w=420)\n');
    // The width rides on the ordinary src/href attribute, so it survives the
    // editor schema without a dedicated width attribute.
    const [imageNode] = nodesOfType(image.editorDoc, 'image');
    expect(imageNode.attrs.src).toBe('assets/a.jpg#znotes-w=420');

    const video = roundtrip('[clip.mp4](assets/clip.mp4#znotes-w=600 "video/mp4")\n');
    expect(video.issues).toEqual([]);
    expect(video.markdown).toBe('[clip.mp4](assets/clip.mp4#znotes-w=600 "video/mp4")\n');
    const [videoNode] = attachments(video.editorDoc);
    expect(videoNode.attrs.href).toBe('assets/clip.mp4#znotes-w=600');
    expect(videoNode.attrs.filename).toBe('clip.mp4');
  });

  it('preserves a CJK caption and a MIME type', () => {
    const cases = [
      '[周报.pdf](assets/周报.pdf "第一周进展")\n',
      '[报告.pdf](assets/报告.pdf "application/pdf")\n',
      '[bundle.zip](assets/bundle.zip)\n',
      '![图](assets/图.png)\n',
      '[季度 报告.pdf](<assets/季度 报告.pdf> "application/pdf")\n',
    ];
    for (const source of cases) {
      const { markdown, issues } = roundtrip(source);
      expect(issues).toEqual([]);
      expect(markdown).toBe(source);
    }
  });

  it('leaves output unchanged when there is no caption', () => {
    const source = '[bundle.zip](assets/bundle.zip)\n';
    const { editorDoc, markdown } = roundtrip(source);
    const [node] = attachments(editorDoc);
    expect(node.attrs.caption).toBe('');
    expect(markdown).toBe(source);
  });

  it('normalises the caption line ending the Markdown layer uses', () => {
    // The editor schema has no `blankBefore`; structural spacing comes back as
    // one blank line, which is also what conventional source uses.
    const source = [
      '# 附件',
      '',
      '[report.pdf](assets/report.pdf "Weekly report")',
      '',
      '正文与 [外链](https://example.com)。',
      '',
    ].join('\n');
    expect(roundtrip(source).markdown).toBe(source);
  });

  it('round-trips ordinary structure and marks', () => {
    const source = [
      '正文 **加粗**、*斜体*、~~删除~~ 与 [链接](https://example.com)。',
      '',
      '- 甲',
      '- 乙',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      '> 引用',
      '',
    ].join('\n');
    expect(roundtrip(source).markdown).toBe(source);
  });
});

describe('mime and caption coexistence', () => {
  it('prefers mime over caption when the editor document has both', () => {
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.paragraph.create(null, [
        editorSchema.nodes.attachment.create({
          href: 'assets/report.pdf',
          filename: 'report.pdf',
          mime: 'application/pdf',
          caption: 'Weekly report',
          size: null,
        }),
      ]),
    ]);

    const { markdown, issues } = editorDocToMarkdown(doc);
    expect(issues).toEqual([]);
    // Same rule as the Markdown layer: one title slot, MIME wins.
    expect(markdown).toBe('[report.pdf](assets/report.pdf "application/pdf")\n');

    const [back] = attachments(parseMarkdown(markdown));
    expect(back.attrs).toMatchObject({ mime: 'application/pdf', caption: '' });
  });

  it('writes the caption when there is no mime type', () => {
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.paragraph.create(null, [
        editorSchema.nodes.attachment.create({
          href: 'assets/report.pdf',
          filename: 'report.pdf',
          caption: 'Weekly report',
          size: null,
        }),
      ]),
    ]);
    expect(editorDocToMarkdown(doc).markdown).toBe(
      '[report.pdf](assets/report.pdf "Weekly report")\n',
    );
  });

  it('keeps size inside the editor schema and follows the Markdown save rule', () => {
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.paragraph.create(null, [
        editorSchema.nodes.attachment.create({
          href: 'assets/report.pdf',
          filename: 'report.pdf',
          mime: 'application/pdf',
          caption: '',
          size: 2048,
        }),
      ]),
    ]);

    const { doc: mdDoc, issues } = editorDocToMdDoc(doc);
    expect(issues).toEqual([]);
    const [mdAttachment] = attachments(mdDoc);
    expect(mdAttachment.attrs.size).toBe(2048);

    // N48 never writes size into Markdown; the save text stays terse.
    expect(serializeMarkdown(mdDoc)).toBe(
      '[report.pdf](assets/report.pdf "application/pdf")\n',
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Code fences                                                                 */
/* -------------------------------------------------------------------------- */

describe('code fence fidelity', () => {
  it('keeps a four-backtick fence around content holding three backticks', () => {
    const source = '````\n```\ninner\n```\n````\n';
    const { editorDoc, markdown, issues } = roundtrip(source);

    expect(issues).toEqual([]);
    expect(markdown).toBe(source);
    const [code] = nodesOfType(editorDoc, 'code_block');
    expect(code.attrs.fence).toBe('````');
  });

  it('lengthens the fence when the body holds a longer backtick run', () => {
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.code_block.create({ params: '', fence: '```' }, [
        editorSchema.text('```'),
      ]),
    ]);

    // `serializeMarkdown` appends the document's trailing newline.
    expect(editorDocToMarkdown(doc).markdown).toBe('````\n```\n````\n');
  });
});

/* -------------------------------------------------------------------------- */
/* Mark-name mapping                                                           */
/* -------------------------------------------------------------------------- */

describe('mark mapping', () => {
  it('maps md strikethrough to editor strike and back', () => {
    const { doc } = markdownToEditorDoc('~~旧~~\n');
    const text = doc.firstChild?.firstChild;
    expect(text?.marks.map((mark) => mark.type.name)).toEqual(['strike']);

    expect(editorDocToMarkdown(doc).markdown).toBe('~~旧~~\n');
  });

  it('records an unknown mark instead of dropping it silently', () => {
    // A third schema with an extra mark stands in for a future extension.
    const extraSchema = new Schema({
      nodes: mdSchema.spec.nodes,
      marks: mdSchema.spec.marks.addToEnd('highlight', {}),
    });
    const doc = extraSchema.nodes.doc.create(null, [
      extraSchema.nodes.paragraph.create(null, [
        extraSchema.text('高亮', [extraSchema.marks.highlight.create()]),
      ]),
    ]);

    const { doc: editorDoc, issues } = mdDocToEditorDoc(doc);
    expect(issues).toEqual([{ kind: 'unknown_mark', name: 'highlight', text: '高亮' }]);
    expect(editorDoc.textContent).toBe('高亮');
    expect(editorDoc.firstChild?.firstChild?.marks).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Unknown nodes degrade to text, visibly                                      */
/* -------------------------------------------------------------------------- */

describe('unknown nodes', () => {
  it('opens a GFM table as an editable table', () => {
    const source = '| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    const mdDoc = parseMarkdown(source);
    expect(nodesOfType(mdDoc, 'raw_block')).toHaveLength(1);

    const { doc: editorDoc, issues } = mdDocToEditorDoc(mdDoc);
    expect(issues).toEqual([]);
    expect(() => editorDoc.check()).not.toThrow();
    expect(editorDoc.firstChild?.type.name).toBe('table');
    expect(editorDocToMarkdown(editorDoc).markdown).toBe(source);
  });

  it('carries an md html block through as a verbatim node', () => {
    // Raw HTML is not modelled by the editor, but it must not be degraded:
    // the editor keeps the source in an opaque block and writes it back
    // unchanged (escaping a line of it would corrupt the HTML).
    const { doc, issues } = markdownToEditorDoc('<div>原样 HTML</div>\n');
    expect(issues).toEqual([]);
    expect(doc.firstChild?.type.name).toBe('html_block');
    expect(doc.firstChild?.attrs.value).toBe('<div>原样 HTML</div>');
    expect(roundtrip('<div>原样 HTML</div>\n').markdown).toBe(
      '<div>原样 HTML</div>\n',
    );
  });

  it('writes raw HTML byte-for-byte, including whitespace inside <pre>', () => {
    const source = '<pre>\n# heading\n- item  \n\tcode\t\n</pre>\n';
    let text = source;
    for (let pass = 0; pass < 3; pass += 1) {
      const { markdown, issues } = roundtrip(text);
      expect(markdown, `pass ${pass}`).toBe(source);
      expect(issues, `pass ${pass}`).toEqual([]);
      text = markdown;
    }

    // The inner lines must not gain a block escape: they are HTML text.
    expect(text).not.toContain('\\#');
    expect(text).not.toContain('\\-');
  });

  it('writes raw_block content verbatim in the serializer', () => {
    // Source-mode tables arrive as raw_block nodes; the serializer must not
    // escape or rstrip them (that is the degradation path's job, not the
    // Markdown layer's).
    const value = '| A | B |  \n| --- | --- |';
    const doc = mdSchema.nodes.doc.create(null, [
      mdSchema.nodes.raw_block.create({ value }),
    ]);
    expect(serializeMarkdown(doc)).toBe(`${value}\n`);
  });

  it('saves edited task items without dropping their checked state', () => {
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.paragraph.create(null, [editorSchema.text('正文')]),
      editorSchema.nodes.task_list.create(null, [
        editorSchema.nodes.task_item.create({ checked: true }, [
          editorSchema.nodes.paragraph.create(null, [editorSchema.text('待办事项')]),
        ]),
      ]),
    ]);

    const { doc: mdDoc, issues } = editorDocToMdDoc(doc);
    expect(issues).toEqual([]);
    expect(() => mdDoc.check()).not.toThrow();
    const markdown = serializeMarkdown(mdDoc);
    expect(markdown).toBe('正文\n\n- [x] 待办事项\n');
    expect(nodesOfType(markdownToEditorDoc(markdown).doc, 'task_item')[0].attrs.checked).toBe(true);
  });

  it('keeps a GFM table a fixed point across saves', () => {
    const source = '| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    const first = roundtrip(source).markdown;
    const second = roundtrip(first).markdown;

    expect(first).toBe(source);
    expect(second).toBe(first);
  });

  it('strips trailing whitespace instead of accumulating it per save', () => {
    // A hard break serializes as two trailing spaces; a raw block line that
    // already ends in spaces must not grow on every open/save cycle.
    const source = '| A | B |  \n| --- | --- |  \n| 1 | 2 |  \n| 3 | 4 |  \n';
    const first = roundtrip(source).markdown;
    const second = roundtrip(first).markdown;

    expect(first).not.toMatch(/[ \t]+\n/);
    expect(second).toBe(first);
  });

  it('escapes a degraded line so it cannot become block syntax again', () => {
    // An unknown block whose lines would each open a different construct.
    const raw = mdSchema.nodes.raw_block.create({
      value: '# b\n- c\n> d\n1. e\n```',
    });
    const mdDoc = mdSchema.nodes.doc.create(null, [raw]);

    const { doc: editorDoc, issues } = mdDocToEditorDoc(mdDoc);
    expect(issues.map((issue) => issue.name)).toEqual(['raw_block']);

    const { markdown } = editorDocToMarkdown(editorDoc);
    expect(markdown).toContain('\\# b');
    expect(markdown).toContain('\\- c');
    expect(markdown).toContain('\\> d');
    // An ordered marker is escaped at its delimiter, the only CommonMark
    // escape: `1\.` reads back as `1.`, while `\1.` would show a backslash.
    expect(markdown).toContain('1\\. e');

    const reparsed = parseMarkdown(markdown);
    expect(reparsed.firstChild?.type.name).toBe('paragraph');
    expect(reparsed.textContent).toContain('# b');
    for (const name of ['heading', 'bullet_list', 'ordered_list', 'blockquote', 'code_block']) {
      expect(nodesOfType(reparsed, name), name).toHaveLength(0);
    }
  });

  it('keeps degraded text a single paragraph across three saves', () => {
    // Regression: the old escape lived in the degradation path and was lost
    // when markdown-it consumed the backslash, so the second save wrote the
    // bare marker and it became a real heading. The serializer now escapes
    // every paragraph line, which survives the parse and repeats byte-for-byte.
    const raw = mdSchema.nodes.raw_block.create({
      value: 'a\n# b\n- c\n+ c\n* c\n> d\n1. e\n1) f\n```\n~~~',
    });
    const first = roundtripMdDoc(mdSchema.nodes.doc.create(null, [raw]));
    let current = first;
    for (let pass = 0; pass < 2; pass += 1) {
      const { doc } = markdownToEditorDoc(current);
      expect(doc.childCount, `pass ${pass}`).toBe(1);
      expect(doc.firstChild?.type.name, `pass ${pass}`).toBe('paragraph');
      current = editorDocToMarkdown(doc).markdown;
      expect(current, `pass ${pass}`).toBe(first);
    }
    // Every marker the contract lists is escaped; an ordered item is escaped
    // at its delimiter (`1\.`), never at its digit.
    expect(first).toBe(
      'a\n\\# b\n\\- c\n\\+ c\n\\* c\n\\> d\n1\\. e\n1\\) f\n\\```\n\\~~~\n',
    );
  });

  it('escapes an ordered-list delimiter, not its digit, across five saves', () => {
    // A paragraph the user typed as `1. e` must stay a paragraph with exactly
    // that visible text. Escaping the digit (`\1. e`) is not a CommonMark
    // escape, so the backslash would leak into the note; the delimiter escape
    // (`1\. e`) is consumed on the next parse and the spelling repeats.
    for (const [text, escaped] of [
      ['1. e', '1\\. e'],
      ['1) f', '1\\) f'],
      ['10. g', '10\\. g'],
    ] as const) {
      let current = roundtripMdDoc(
        mdSchema.nodes.doc.create(null, [
          mdSchema.nodes.paragraph.create(null, [mdSchema.text(text)]),
        ]),
      );
      expect(current, text).toBe(`${escaped}\n`);

      for (let pass = 0; pass < 5; pass += 1) {
        const { doc: editorDoc } = markdownToEditorDoc(current);
        expect(editorDoc.childCount, `${text} pass ${pass}`).toBe(1);
        expect(editorDoc.firstChild?.type.name, `${text} pass ${pass}`).toBe('paragraph');
        expect(editorDoc.textContent, `${text} pass ${pass}`).toBe(text);
        expect(editorDoc.textContent, `${text} pass ${pass}`).not.toContain('\\');
        current = editorDocToMarkdown(editorDoc).markdown;
        expect(current, `${text} pass ${pass}`).toBe(`${escaped}\n`);
      }
    }
  });

  it('escapes block markers behind 0-3 leading spaces without becoming blocks', () => {
    const raw = mdSchema.nodes.raw_block.create({
      value: '  # b\n - c\n   > d\n  ```',
    });
    const first = roundtripMdDoc(mdSchema.nodes.doc.create(null, [raw]));
    // The backslash is inserted after the indent, immediately before the marker.
    expect(first).toContain('  \\# b');
    expect(first).toContain(' \\- c');
    expect(first).toContain('   \\> d');
    expect(first).toContain('  \\```');

    // markdown-it discards up to three leading spaces from paragraph text, so
    // the indent normalises away on the first re-parse. From then on the bytes
    // repeat exactly, and every pass is still one paragraph.
    const second = roundtrip(first).markdown;
    const third = roundtrip(second).markdown;
    expect(second).toBe(third);
    for (const text of [first, second, third]) {
      const doc = parseMarkdown(text);
      expect(doc.childCount).toBe(1);
      expect(doc.firstChild?.type.name).toBe('paragraph');
      for (const name of [
        'heading',
        'bullet_list',
        'ordered_list',
        'blockquote',
        'code_block',
      ]) {
        expect(nodesOfType(doc, name), name).toHaveLength(0);
      }
    }
  });

  it('escapes setext and thematic-break lines in a degraded block', () => {
    const raw = mdSchema.nodes.raw_block.create({
      value: 'title\n---\n---\n* * *',
    });
    const first = roundtripMdDoc(mdSchema.nodes.doc.create(null, [raw]));
    // Without the escape the first `---` turns `title` into a setext heading
    // and the others become thematic breaks.
    expect(first).toBe('title\n\\---\n\\---\n\\* * *\n');
    expect(roundtrip(first).markdown).toBe(first);
    expect(parseMarkdown(first).firstChild?.type.name).toBe('paragraph');
  });

  it('does not add backslashes to ordinary text', () => {
    // `1.5.2` is not an ordered item, `- 不是列表` really is a list (so it is
    // written as a list, not an escaped paragraph), and `#tag` is not a
    // heading: none may gain a backslash.
    for (const source of ['1.5.2\n', '- 不是列表\n', '#tag\n']) {
      expect(roundtrip(source).markdown, source).toBe(source);
    }
  });

  it('does not escape a code span whose ticks start the line', () => {
    // A code span holding three backticks is written with a four-tick
    // delimiter. Its line starts with backticks but is not a fence (the fence
    // info string cannot contain a backtick), so it must be left alone.
    const doc = mdSchema.nodes.doc.create(null, [
      mdSchema.nodes.paragraph.create(null, [
        mdSchema.text('```', [mdSchema.marks.code.create()]),
      ]),
    ]);
    const markdown = serializeMarkdown(doc);
    expect(markdown).toBe('```` ``` ````\n');
    expect(serializeMarkdown(parseMarkdown(markdown))).toBe(markdown);
  });

  it('keeps an attachment inside a table cell', () => {
    const cell = (children: PMNode[]) =>
      editorSchema.nodes.table_cell.create(null, [
        editorSchema.nodes.paragraph.create(null, children),
      ]);
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.table.create(null, [
        editorSchema.nodes.table_row.create(null, [
          cell([
            editorSchema.nodes.attachment.create({
              href: 'assets/report.pdf',
              filename: 'report.pdf',
              mime: '',
              caption: '',
            }),
          ]),
        ]),
      ]),
    ]);

    const { doc: mdDoc, issues } = editorDocToMdDoc(doc);
    expect(issues).toEqual([]);
    const markdown = serializeMarkdown(mdDoc);
    expect(markdown).toBe('| [report.pdf](assets/report.pdf) |\n| --- |\n');

    // The text spells the atom again, so a re-parse restores the card.
    expect(attachments(markdownToEditorDoc(markdown).doc)).toHaveLength(1);
  });

  it('keeps an image inside a task item', () => {
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.task_list.create(null, [
        editorSchema.nodes.task_item.create({ checked: false }, [
          editorSchema.nodes.paragraph.create(null, [
            editorSchema.text('图：'),
            editorSchema.nodes.image.create({ src: 'assets/图.png', alt: '图' }),
          ]),
        ]),
      ]),
    ]);

    const { doc: mdDoc, issues } = editorDocToMdDoc(doc);
    expect(issues).toEqual([]);
    const markdown = serializeMarkdown(mdDoc);
    expect(markdown).toContain('![图](assets/图.png)');

    expect(nodesOfType(parseMarkdown(markdown), 'image')).toHaveLength(1);
  });

  it('writes table columns and line breaks in cells', () => {
    const cell = (text: string) =>
      editorSchema.nodes.table_cell.create(null, [
        editorSchema.nodes.paragraph.create(null, [editorSchema.text(text)]),
      ]);
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.table.create(null, [
        editorSchema.nodes.table_row.create(null, [
          editorSchema.nodes.table_header.create(null, [
            editorSchema.nodes.paragraph.create(null, [editorSchema.text('列甲')]),
          ]),
          editorSchema.nodes.table_header.create(null, [
            editorSchema.nodes.paragraph.create(null, [editorSchema.text('列乙')]),
          ]),
        ]),
        editorSchema.nodes.table_row.create(null, [cell('1'), cell('2')]),
      ]),
    ]);

    const { doc: mdDoc, issues } = editorDocToMdDoc(doc);
    expect(issues).toEqual([]);
    expect(mdDoc.childCount).toBe(1);
    expect(serializeMarkdown(mdDoc)).toBe('| 列甲 | 列乙 |\n| --- | --- |\n| 1 | 2 |\n');
  });
});

it('preserves table alignment, inline marks and cell breaks across ordinary saves', () => {
  const source = '| 项目 | 备注 |\n| :--- | ---: |\n| **计划**<br>确认 | # **内容** |\n';
  const { doc } = markdownToEditorDoc(source);
  const cells = nodesOfType(doc, 'table_cell');
  expect(cells.map((cell) => cell.attrs.align)).toEqual(['left', 'right']);
  expect(nodesOfType(doc, 'hard_break')).toHaveLength(1);
  expect(cells[1].firstChild?.lastChild?.marks[0].type.name).toBe('strong');
  expect(editorDocToMarkdown(doc).markdown).toBe(source);
});
