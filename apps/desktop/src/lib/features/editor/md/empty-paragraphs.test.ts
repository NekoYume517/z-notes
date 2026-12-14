/**
 * 连续空段落往返契约。
 *
 * 富文本编辑器里的空段落用 Markdown 的额外空白行表示：
 *  - 两个非空块之间：1 个空行是块间分隔，多出的每个空行代表 1 个空段落；
 *  - 文档开头 / 结尾：每个空行代表 1 个空段落；
 *  - 整篇只有空段落：K 个空段落写成 K 个换行。
 *
 * 这些测试确保 1 / 2 / 3+ 个空段落（开头、中间、结尾）都能经由
 * `mdSchema` 和 `toEditor` 保存路径往返，同时不破坏原有字节级往返与
 * code / html 块内部的空行。
 */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from '../schema';
import { mdSchema, parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';
import {
  editorDocToMarkdown,
  markdownToEditorDoc,
  mdDocToEditorDoc,
} from './toEditor';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function mdParagraph(...content: PMNode[]): PMNode {
  return mdSchema.nodes.paragraph.create(null, content);
}

function mdText(text: string): PMNode {
  return mdSchema.text(text);
}

function mdEmpty(): PMNode {
  return mdParagraph();
}

function mdDoc(...blocks: PMNode[]): PMNode {
  return mdSchema.nodes.doc.create(null, blocks);
}

function editorParagraph(...content: PMNode[]): PMNode {
  return editorSchema.nodes.paragraph.create(null, content);
}

function editorDoc(...blocks: PMNode[]): PMNode {
  return editorSchema.nodes.doc.create(null, blocks);
}

/** 顶层块摘要：`类型:文本`，空段落表现为 `paragraph:`。 */
function shape(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((child) => {
    const text =
      child.type.name === 'raw_block' || child.type.name === 'html_block'
        ? String(child.attrs.value ?? '')
        : child.textContent;
    out.push(`${child.type.name}:${text}`);
  });
  return out;
}

/* -------------------------------------------------------------------------- */
/* mdSchema 往返                                                               */
/* -------------------------------------------------------------------------- */

describe('empty paragraph round-trip in mdSchema', () => {
  const cases: Array<{ name: string; blocks: PMNode[]; markdown: string; shape: string[] }> = [
    {
      name: '1 个空段落位于两个段落之间',
      blocks: [mdParagraph(mdText('A')), mdEmpty(), mdParagraph(mdText('B'))],
      markdown: 'A\n\n\nB\n',
      shape: ['paragraph:A', 'paragraph:', 'paragraph:B'],
    },
    {
      name: '2 个空段落位于两个段落之间',
      blocks: [mdParagraph(mdText('A')), mdEmpty(), mdEmpty(), mdParagraph(mdText('B'))],
      markdown: 'A\n\n\n\nB\n',
      shape: ['paragraph:A', 'paragraph:', 'paragraph:', 'paragraph:B'],
    },
    {
      name: '3 个空段落位于两个段落之间',
      blocks: [
        mdParagraph(mdText('A')),
        mdEmpty(),
        mdEmpty(),
        mdEmpty(),
        mdParagraph(mdText('B')),
      ],
      markdown: 'A\n\n\n\n\nB\n',
      shape: ['paragraph:A', 'paragraph:', 'paragraph:', 'paragraph:', 'paragraph:B'],
    },
    {
      name: '1 个空段落位于文档开头',
      blocks: [mdEmpty(), mdParagraph(mdText('A'))],
      markdown: '\nA\n',
      shape: ['paragraph:', 'paragraph:A'],
    },
    {
      name: '2 个空段落位于文档开头',
      blocks: [mdEmpty(), mdEmpty(), mdParagraph(mdText('A'))],
      markdown: '\n\nA\n',
      shape: ['paragraph:', 'paragraph:', 'paragraph:A'],
    },
    {
      name: '3 个空段落位于文档开头',
      blocks: [mdEmpty(), mdEmpty(), mdEmpty(), mdParagraph(mdText('A'))],
      markdown: '\n\n\nA\n',
      shape: ['paragraph:', 'paragraph:', 'paragraph:', 'paragraph:A'],
    },
    {
      name: '1 个空段落位于文档结尾',
      blocks: [mdParagraph(mdText('A')), mdEmpty()],
      markdown: 'A\n\n',
      shape: ['paragraph:A', 'paragraph:'],
    },
    {
      name: '2 个空段落位于文档结尾',
      blocks: [mdParagraph(mdText('A')), mdEmpty(), mdEmpty()],
      markdown: 'A\n\n\n',
      shape: ['paragraph:A', 'paragraph:', 'paragraph:'],
    },
    {
      name: '3 个空段落位于文档结尾',
      blocks: [mdParagraph(mdText('A')), mdEmpty(), mdEmpty(), mdEmpty()],
      markdown: 'A\n\n\n\n',
      shape: ['paragraph:A', 'paragraph:', 'paragraph:', 'paragraph:'],
    },
    {
      name: '开头、中间、结尾同时存在空段落',
      blocks: [
        mdEmpty(),
        mdParagraph(mdText('A')),
        mdEmpty(),
        mdEmpty(),
        mdParagraph(mdText('B')),
        mdEmpty(),
      ],
      markdown: '\nA\n\n\n\nB\n\n',
      shape: ['paragraph:', 'paragraph:A', 'paragraph:', 'paragraph:', 'paragraph:B', 'paragraph:'],
    },
    {
      name: '只有 1 个空段落（空文档）',
      blocks: [mdEmpty()],
      markdown: '\n',
      shape: ['paragraph:'],
    },
    {
      name: '只有 2 个空段落',
      blocks: [mdEmpty(), mdEmpty()],
      markdown: '\n\n',
      shape: ['paragraph:', 'paragraph:'],
    },
    {
      name: '只有 3 个空段落',
      blocks: [mdEmpty(), mdEmpty(), mdEmpty()],
      markdown: '\n\n\n',
      shape: ['paragraph:', 'paragraph:', 'paragraph:'],
    },
  ];

  for (const { name, blocks, markdown, shape: expectedShape } of cases) {
    it(`往返 ${name}`, () => {
      const serialized = serializeMarkdown(mdDoc(...blocks));
      expect(serialized).toBe(markdown);

      const parsed = parseMarkdown(serialized);
      expect(shape(parsed)).toEqual(expectedShape);

      // 幂等：再保存一次字节不变，再解析 JSON 不变。
      const serializedAgain = serializeMarkdown(parsed);
      expect(serializedAgain).toBe(serialized);
      expect(parseMarkdown(serializedAgain).toJSON()).toEqual(parsed.toJSON());
    });
  }

  it('空段落不会改变非空块的 blankBefore 语义', () => {
    const parsed = parseMarkdown('A\n\n\nB\n');
    expect(shape(parsed)).toEqual(['paragraph:A', 'paragraph:', 'paragraph:B']);
    expect(parsed.child(0).attrs.blankBefore).toBe(false);
    expect(parsed.child(1).attrs.blankBefore).toBe(true);
    expect(parsed.child(2).attrs.blankBefore).toBe(true);

    // 普通块间 1 个空行仍然只是 blankBefore，不被当成空段落。
    const ordinary = parseMarkdown('A\n\nB\n');
    expect(shape(ordinary)).toEqual(['paragraph:A', 'paragraph:B']);
    expect(ordinary.child(1).attrs.blankBefore).toBe(true);

    // 紧邻块（没有空行）时 blankBefore 为 false。
    const compact = parseMarkdown('# H\nA\n');
    expect(shape(compact)).toEqual(['heading:H', 'paragraph:A']);
    expect(compact.child(1).attrs.blankBefore).toBe(false);
  });

  it('保留普通文档的字节级往返', () => {
    const sources = [
      'A\n\nB\n',
      '# 标题\n\n正文 **加粗**。\n\n- 甲\n- 乙\n',
      '- first\n  - nested\n\n  second\n',
      '> 引用\n>\n> 第二段\n',
      '<div>原样 HTML</div>\n',
      '| A | B |\n| --- | --- |\n| 1 | 2 |\n',
    ];
    for (const source of sources) {
      expect(serializeMarkdown(parseMarkdown(source)), source).toBe(source);
    }
  });

  it('列表后的空段落不会被 markdown-it 的容器行范围吞掉', () => {
    const source = '- a\n\n\nB\n';
    const parsed = parseMarkdown(source);
    expect(shape(parsed)).toEqual(['bullet_list:a', 'paragraph:', 'paragraph:B']);
    expect(serializeMarkdown(parsed)).toBe(source);

    // 列表后的空段落经过编辑器保存路径同样保留。
    const viaEditor = editorDocToMarkdown(mdDocToEditorDoc(parsed).doc).markdown;
    expect(viaEditor).toBe(source);
  });
});

/* -------------------------------------------------------------------------- */
/* raw / code / HTML 块内部的空行                                             */
/* -------------------------------------------------------------------------- */

describe('blank lines inside code and html blocks are not empty paragraphs', () => {
  it('keeps fenced code internal blank lines as code, not empty paragraphs', () => {
    const source = 'Intro.\n\n```js\na\n\n\nb\n```\n\nOutro.\n';
    const parsed = parseMarkdown(source);
    expect(shape(parsed)).toEqual(['paragraph:Intro.', 'code_block:a\n\n\nb\n', 'paragraph:Outro.']);
    expect(serializeMarkdown(parsed)).toBe(source);
  });

  it('keeps code internal blank lines alongside real empty paragraphs', () => {
    const code = mdSchema.nodes.code_block.create(
      { params: 'ts', fence: '```' },
      [mdSchema.text('const a = 1;\n\n\nconst b = 2;\n')],
    );
    const doc = mdDoc(
      mdParagraph(mdText('前')),
      mdEmpty(),
      code,
      mdEmpty(),
      mdEmpty(),
      mdParagraph(mdText('后')),
    );
    const text = serializeMarkdown(doc);
    const parsed = parseMarkdown(text);
    expect(shape(parsed)).toEqual([
      'paragraph:前',
      'paragraph:',
      'code_block:const a = 1;\n\n\nconst b = 2;\n',
      'paragraph:',
      'paragraph:',
      'paragraph:后',
    ]);
    expect(serializeMarkdown(parsed)).toBe(text);
  });

  it('keeps html_block internal blank lines verbatim and counts only the separating blanks', () => {
    const source = [
      '<pre>',
      '',
      '',
      '</pre>',
      '',
      '',
      'After',
      '',
    ].join('\n');
    const parsed = parseMarkdown(source);
    expect(shape(parsed)).toEqual([
      'html_block:<pre>\n\n\n</pre>',
      'paragraph:',
      'paragraph:After',
    ]);
    expect(serializeMarkdown(parsed)).toBe(source);
  });

  it('does not count blank lines inside a multi-paragraph footnote definition', () => {
    const source = '[^1]: 第一段。\n    续行缩进。\n\n    第二段。\n\n见脚注[^1]。\n';
    const parsed = parseMarkdown(source);
    expect(shape(parsed)).toEqual([
      'raw_block:[^1]: 第一段。\n    续行缩进。\n\n    第二段。',
      'paragraph:见脚注[^1]。',
    ]);
    expect(serializeMarkdown(parsed)).toBe(source);
  });

  it('keeps GFM table rows intact while recognizing an empty paragraph after it', () => {
    const source = '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n\nAfter\n';
    const parsed = parseMarkdown(source);
    expect(shape(parsed)).toEqual([
      'raw_block:| A | B |\n| --- | --- |\n| 1 | 2 |',
      'paragraph:',
      'paragraph:After',
    ]);
    expect(serializeMarkdown(parsed)).toBe(source);
  });
});

/* -------------------------------------------------------------------------- */
/* toEditor 保存路径（模拟编辑器保存再打开）                                   */
/* -------------------------------------------------------------------------- */

describe('empty paragraph round-trip through toEditor', () => {
  it('mdSchema -> editorSchema -> markdown -> editorSchema preserves empty paragraphs', () => {
    const sourceDoc = mdDoc(
      mdEmpty(),
      mdParagraph(mdText('A')),
      mdEmpty(),
      mdEmpty(),
      mdParagraph(mdText('B')),
      mdEmpty(),
    );

    const { doc: editorConverted, issues: toEditorIssues } = mdDocToEditorDoc(sourceDoc);
    expect(toEditorIssues).toEqual([]);
    expect(shape(editorConverted)).toEqual([
      'paragraph:',
      'paragraph:A',
      'paragraph:',
      'paragraph:',
      'paragraph:B',
      'paragraph:',
    ]);

    const { markdown, issues: toMdIssues } = editorDocToMarkdown(editorConverted);
    expect(toMdIssues).toEqual([]);
    expect(markdown).toBe('\nA\n\n\n\nB\n\n');

    const { doc: reopened, issues } = markdownToEditorDoc(markdown);
    expect(issues).toEqual([]);
    expect(shape(reopened)).toEqual(shape(editorConverted));
    expect(reopened.toJSON()).toEqual(editorConverted.toJSON());
    expect(editorDocToMarkdown(reopened).markdown).toBe(markdown);
  });

  it('editorSchema documents with 1 / 2 / 3 empty paragraphs save and reopen unchanged', () => {
    for (const count of [1, 2, 3]) {
      const empties = Array.from({ length: count }, () => editorParagraph());
      const doc = editorDoc(
        editorParagraph(editorSchema.text('开头')),
        ...empties,
        editorParagraph(editorSchema.text('结尾')),
      );
      const saved = editorDocToMarkdown(doc).markdown;
      const reopened = markdownToEditorDoc(saved).doc;
      expect(shape(reopened), `count ${count}`).toEqual(shape(doc));
      expect(reopened.toJSON(), `count ${count}`).toEqual(doc.toJSON());
      expect(editorDocToMarkdown(reopened).markdown, `count ${count}`).toBe(saved);
    }
  });

  it('keeps leading and trailing empty paragraphs through repeated editor saves', () => {
    const doc = editorDoc(
      editorParagraph(),
      editorParagraph(),
      editorParagraph(editorSchema.text('正文')),
      editorParagraph(),
      editorParagraph(),
      editorParagraph(),
    );
    let markdown = editorDocToMarkdown(doc).markdown;
    expect(markdown).toBe('\n\n正文\n\n\n\n');

    for (let pass = 0; pass < 3; pass += 1) {
      const { doc: reopened, issues } = markdownToEditorDoc(markdown);
      expect(issues, `pass ${pass}`).toEqual([]);
      expect(reopened.toJSON(), `pass ${pass}`).toEqual(doc.toJSON());
      const next = editorDocToMarkdown(reopened).markdown;
      expect(next, `pass ${pass}`).toBe(markdown);
      markdown = next;
    }
  });

  it('converts an empty editor document to a single newline and back', () => {
    const empty = editorDoc(editorParagraph());
    const markdown = editorDocToMarkdown(empty).markdown;
    expect(markdown).toBe('\n');
    const reopened = markdownToEditorDoc(markdown).doc;
    expect(reopened.toJSON()).toEqual(empty.toJSON());
  });

  it('keeps code blocks with internal blank lines through the editor save path', () => {
    const doc = editorDoc(
      editorParagraph(editorSchema.text('前')),
      editorParagraph(),
      editorSchema.nodes.code_block.create(
        { params: 'js', fence: '```' },
        [editorSchema.text('a\n\n\nb\n')],
      ),
      editorParagraph(),
      editorParagraph(editorSchema.text('后')),
    );
    const saved = editorDocToMarkdown(doc).markdown;
    expect(saved).toBe('前\n\n\n```js\na\n\n\nb\n```\n\n\n后\n');
    const reopened = markdownToEditorDoc(saved).doc;
    expect(shape(reopened)).toEqual(shape(doc));
    expect(reopened.toJSON()).toEqual(doc.toJSON());
  });
});
