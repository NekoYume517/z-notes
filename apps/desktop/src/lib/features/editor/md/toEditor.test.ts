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
  it('degrades an md raw block (GFM table) to a paragraph and records it', () => {
    const source = '| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    const mdDoc = parseMarkdown(source);
    expect(nodesOfType(mdDoc, 'raw_block')).toHaveLength(1);

    const { doc: editorDoc, issues } = mdDocToEditorDoc(mdDoc);
    expect(issues.map((issue) => issue.name)).toEqual(['raw_block']);
    expect(issues[0].kind).toBe('unknown_node');
    expect(issues[0].text).toContain('| A | B |');

    expect(() => editorDoc.check()).not.toThrow();
    expect(editorDoc.childCount).toBe(1);
    expect(editorDoc.firstChild?.type.name).toBe('paragraph');
    expect(editorDoc.textContent).toContain('| 1 | 2 |');
  });

  it('degrades an md html block to text and records it', () => {
    const { doc, issues } = markdownToEditorDoc('<div>原样 HTML</div>\n');
    expect(issues.map((issue) => issue.name)).toEqual(['html_block']);
    expect(issues[0].text).toBe('<div>原样 HTML</div>');
    expect(doc.textContent).toBe('<div>原样 HTML</div>');
  });

  it('degrades editor-only task lists to paragraphs and records them', () => {
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.paragraph.create(null, [editorSchema.text('正文')]),
      editorSchema.nodes.task_list.create(null, [
        editorSchema.nodes.task_item.create({ checked: false }, [
          editorSchema.nodes.paragraph.create(null, [editorSchema.text('待办事项')]),
        ]),
      ]),
    ]);

    const { doc: mdDoc, issues } = editorDocToMdDoc(doc);
    expect(issues).toEqual([
      { kind: 'unknown_node', name: 'task_list', text: '待办事项' },
    ]);
    expect(() => mdDoc.check()).not.toThrow();
    expect(serializeMarkdown(mdDoc)).toBe('正文\n\n待办事项\n');
  });

  it('keeps a degraded raw block a fixed point across saves', () => {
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
    expect(markdown).toContain('1\\. e');

    const reparsed = parseMarkdown(markdown);
    expect(reparsed.firstChild?.type.name).toBe('paragraph');
    expect(reparsed.textContent).toContain('# b');
    for (const name of ['heading', 'bullet_list', 'ordered_list', 'blockquote', 'code_block']) {
      expect(nodesOfType(reparsed, name), name).toHaveLength(0);
    }
  });

  it('carries a nested attachment out of a degraded table as text', () => {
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
    expect(issues.map((issue) => issue.name)).toEqual(['table', 'attachment']);
    const markdown = serializeMarkdown(mdDoc);
    expect(markdown).toBe('[report.pdf](assets/report.pdf)\n');

    // The text spells the atom again, so a re-parse restores the card.
    expect(attachments(parseMarkdown(markdown))).toHaveLength(1);
  });

  it('carries a nested image out of a degraded task item as text', () => {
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
    expect(issues.map((issue) => issue.name)).toEqual(['task_list', 'image']);
    const markdown = serializeMarkdown(mdDoc);
    expect(markdown).toContain('![图](assets/图.png)');

    expect(nodesOfType(parseMarkdown(markdown), 'image')).toHaveLength(1);
  });

  it('degrades editor tables to one text paragraph and records them', () => {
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
    expect(issues.map((issue) => issue.name)).toEqual(['table']);
    expect(mdDoc.childCount).toBe(1);
    expect(mdDoc.textContent).toBe('列甲列乙12');
  });
});
