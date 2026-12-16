import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';
import { editorDocToMarkdown, markdownToEditorDoc } from './toEditor';

const here = dirname(fileURLToPath(import.meta.url));
// .../apps/desktop/src/lib/features/editor/md -> repo root is 7 levels up.
const fixturesDir = resolve(here, '../../../../../../../fixtures/md');
const fixtures = readdirSync(fixturesDir)
  .filter((name) => name.endsWith('.md'))
  .sort();

describe('markdown round-trip fixtures', () => {
  it('ships at least 100 fixed fixtures', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(100);
  });

  it('covers the required categories', () => {
    const has = (prefix: string): boolean => fixtures.some((name) => name.startsWith(prefix));
    for (const prefix of ['para-', 'head-', 'inline-', 'link-', 'quote-', 'ulist-', 'olist-', 'task-', 'fence-', 'hr-', 'table-', 'html-', 'foot-', 'zh-', 'mix-', 'attach-']) {
      expect(has(prefix), `missing category ${prefix}`).toBe(true);
    }
  });

  for (const name of fixtures) {
    it(`round-trips ${name} byte-for-byte`, () => {
      const input = readFileSync(join(fixturesDir, name), 'utf8');
      const output = serializeMarkdown(parseMarkdown(input));
      expect(output).toBe(input);
    });
  }
});

describe('markdown line-ending policy', () => {
  it('preserves LF input', () => {
    const input = '# Title\n\nA paragraph with **bold**.\n\n- a\n- b\n';
    expect(serializeMarkdown(parseMarkdown(input))).toBe(input);
  });

  it('preserves CRLF input byte-for-byte', () => {
    const lf = '# Title\n\nA paragraph with **bold**.\n\n- a\n- b\n\n```js\nconst x = 1;\n```\n';
    const crlf = lf.replace(/\n/g, '\r\n');
    expect(serializeMarkdown(parseMarkdown(crlf))).toBe(crlf);
  });

  it('preserves lone CR input', () => {
    const lf = 'Line one\n\nLine two\n';
    const cr = lf.replace(/\n/g, '\r');
    expect(serializeMarkdown(parseMarkdown(cr))).toBe(cr);
  });
});

describe('data-loss regressions (N58)', () => {
  it('round-trips a multi-line footnote definition without leaking the mask', () => {
    const input = 'Text with a note[^1]\n\n[^1]: first line\n    continuation line\n';
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);
    expect(output).toBe(input);
    expect(output).not.toContain('ZNOTESFOOTDEF');

    // The whole definition, continuation included, is one verbatim raw block.
    const raw: string[] = [];
    doc.descendants((node) => {
      if (node.type.name === 'raw_block') raw.push(String(node.attrs.value));
      return true;
    });
    expect(raw).toEqual(['[^1]: first line\n    continuation line']);
  });

  it('round-trips a footnote definition with an indented second paragraph', () => {
    const input = 'Note[^a]\n\n[^a]: first paragraph\n\n    second paragraph\n';
    expect(serializeMarkdown(parseMarkdown(input))).toBe(input);
  });

  it('keeps two paragraphs inside one list item separate', () => {
    // The regression: the blank line was dropped, so a re-parse merged the two
    // paragraphs and the second one's content changed on every save.
    const input = '- first\n\n  second\n';
    const doc = parseMarkdown(input);
    expect(serializeMarkdown(doc)).toBe(input);

    const list = doc.child(0);
    const item = list.child(0);
    expect(item.type.name).toBe('list_item');
    expect(item.childCount).toBe(2);
    expect([item.child(0).type.name, item.child(1).type.name]).toEqual([
      'paragraph',
      'paragraph',
    ]);
  });

  it('keeps a nested list tight against its parent paragraph', () => {
    // The blank-line rule must be conditional: a nested list written without a
    // blank line must not gain one (which would make the list loose).
    const input = '- first\n  - nested\n';
    expect(serializeMarkdown(parseMarkdown(input))).toBe(input);
  });

  it('does not grow backslashes in an escaped-bracket image alt', () => {
    // Each save used to escape the raw label again: `a\[b\]` -> `a\\\[b\\\]`
    // -> `a\\\\\\[b\\\\\\]`. The alt is now unescaped at parse time.
    const input = '![a\\[b\\]](x.png)\n';
    let text = input;
    for (let i = 0; i < 3; i += 1) text = serializeMarkdown(parseMarkdown(text));
    expect(text).toBe(input);

    let alt = '';
    parseMarkdown(input).descendants((node) => {
      if (node.type.name === 'image') alt = String(node.attrs.alt);
      return true;
    });
    expect(alt).toBe('a[b]');
  });

  it('keeps a literal backslash before punctuation in an image alt', () => {
    // `a\\\[b` is a literal backslash followed by an escaped bracket, so the
    // visible alt is `a\[b`. Unescaping twice dropped the backslash and wrote
    // `a[b]` back on save, changing the visible text.
    const input = '![a\\\\\\[b](x.png)\n';
    expect(serializeMarkdown(parseMarkdown(input))).toBe(input);

    let alt = '';
    parseMarkdown(input).descendants((node) => {
      if (node.type.name === 'image') alt = String(node.attrs.alt);
      return true;
    });
    expect(alt).toBe('a\\[b');
  });

  it('keeps a literal backslash before a non-bracket punctuator', () => {
    const input = '![a\\\\!b](x.png)\n';
    expect(serializeMarkdown(parseMarkdown(input))).toBe(input);

    let alt = '';
    parseMarkdown(input).descendants((node) => {
      if (node.type.name === 'image') alt = String(node.attrs.alt);
      return true;
    });
    expect(alt).toBe('a\\!b');
  });

  it('masks a footnote definition with a lazy continuation line', () => {
    const input = 'Note[^1].\n\n[^1]: first line\nlazy continuation\n';
    const doc = parseMarkdown(input);
    expect(serializeMarkdown(doc)).toBe(input);
    expect(serializeMarkdown(doc)).not.toContain('ZNOTESFOOTDEF');

    const raw: string[] = [];
    doc.descendants((node) => {
      if (node.type.name === 'raw_block') raw.push(String(node.attrs.value));
      return true;
    });
    expect(raw).toEqual(['[^1]: first line\nlazy continuation']);
  });

  it('masks adjacent footnote definitions as independent blocks', () => {
    const input = 'Notes[^1][^2].\n\n[^1]: one\n[^2]: two\n';
    const doc = parseMarkdown(input);
    expect(serializeMarkdown(doc)).toBe(input);
    expect(serializeMarkdown(doc)).not.toContain('ZNOTESFOOTDEF');

    const raw: string[] = [];
    doc.descendants((node) => {
      if (node.type.name === 'raw_block') raw.push(String(node.attrs.value));
      return true;
    });
    expect(raw).toEqual(['[^1]: one', '[^2]: two']);
  });

  it('stops a lazy continuation at a new block', () => {
    const input = 'Note[^1].\n\n[^1]: definition\n# Heading\n';
    const doc = parseMarkdown(input);
    expect(serializeMarkdown(doc)).toBe(input);

    const raw: string[] = [];
    const types: string[] = [];
    doc.forEach((node) => {
      types.push(node.type.name);
      if (node.type.name === 'raw_block') raw.push(String(node.attrs.value));
    });
    expect(raw).toEqual(['[^1]: definition']);
    expect(types).toEqual(['paragraph', 'raw_block', 'heading']);
  });
});

describe('footnote mask boundaries (N58 rework 2)', () => {
  function rawBlocks(doc: PMNode): string[] {
    const raw: string[] = [];
    doc.descendants((node) => {
      if (node.type.name === 'raw_block') raw.push(String(node.attrs.value));
      return true;
    });
    return raw;
  }

  it('does not mask a footnote-looking line inside a fenced code block', () => {
    // A note that documents the syntax: the example definition and the lines
    // after it are code, so the mask must leave the whole fence untouched.
    const input = [
      'Here is the footnote syntax:',
      '',
      '```js',
      '[^1]: example line',
      'const a = 1;',
      'console.log(a);',
      '```',
      '',
    ].join('\n');
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);

    expect(output).toBe(input);
    expect(output).not.toContain('ZNOTESFOOTDEF');
    expect(rawBlocks(doc)).toEqual([]);

    let code = '';
    doc.descendants((node) => {
      if (node.type.name === 'code_block') code = node.textContent;
      return true;
    });
    expect(code).toBe('[^1]: example line\nconst a = 1;\nconsole.log(a);\n');
  });

  it('preserves an HTML comment that contains a footnote-looking line', () => {
    // The comment body and its closing `-->` must survive; only the real
    // definition above the comment is masked.
    const input = [
      'Text with a note[^1].',
      '',
      '[^1]: real definition',
      '',
      '<!--',
      '[^1]: not a definition',
      'still inside the comment',
      '-->',
      '',
    ].join('\n');
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);

    expect(output).toBe(input);
    expect(output).toContain('-->');
    expect(output).not.toContain('ZNOTESFOOTDEF');
    expect(rawBlocks(doc)).toEqual(['[^1]: real definition']);
  });

  it('keeps a literal placeholder line even when the document defines footnotes', () => {
    // Fill-back matches the definition's source line, not the marker text, so
    // a body line that happens to spell the marker is not overwritten.
    const input = [
      'Body stays.',
      '',
      '<!--ZNOTESFOOTDEF0Z-->',
      '',
      'Note[^1].',
      '',
      '[^1]: secret definition',
      '',
    ].join('\n');
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);

    expect(output).toBe(input);
    expect(output.match(/ZNOTESFOOTDEF0Z/g)).toHaveLength(1);
    expect(rawBlocks(doc)).toEqual(['[^1]: secret definition']);
  });
});

describe('footnote mask boundaries (N58 rework 3)', () => {
  function rawBlocks(doc: PMNode): string[] {
    const raw: string[] = [];
    doc.descendants((node) => {
      if (node.type.name === 'raw_block') raw.push(String(node.attrs.value));
      return true;
    });
    return raw;
  }

  it('masks a definition after a bare inline `<!--` (minimal repro)', () => {
    // A line scanner that only looks for `<!--` treats this inline comment as an
    // unterminated HTML block running to the end of the document, so the real
    // definition is never masked and markdown-it eats it as a link-reference
    // definition: `见脚注[^1](这是脚注内容说明。)。`.
    const input = [
      'HTML 注释以 <!-- 开头。',
      '',
      '见脚注[^1]。',
      '',
      '[^1]: 这是脚注内容说明。',
      '',
    ].join('\n');
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);

    expect(output).toBe(input);
    expect(output).not.toContain('ZNOTESFOOTDEF');
    expect(output).not.toContain('[^1](');
    expect(rawBlocks(doc)).toEqual(['[^1]: 这是脚注内容说明。']);
  });

  it('masks a definition after an inline `<!--` inside a list item', () => {
    const input = ['- 列表项 <!--', '- 第二项', '', '[^1]: 脚注定义内容。', ''].join('\n');
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);

    expect(output).toBe(input);
    expect(output).not.toContain('ZNOTESFOOTDEF');
    expect(rawBlocks(doc)).toEqual(['[^1]: 脚注定义内容。']);
  });

  it('masks a definition after a `<!--` in an indented code block', () => {
    const input = ['    <!--', '    const a = 1;', '', '[^1]: 脚注定义内容。', ''].join('\n');
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);

    expect(output).not.toContain('ZNOTESFOOTDEF');
    expect(output).not.toContain('[^1](');
    expect(output).toContain('[^1]: 脚注定义内容。');
    expect(output).toContain('<!--');
    expect(rawBlocks(doc)).toEqual(['[^1]: 脚注定义内容。']);
  });

  it('masks a definition after an unclosed fence inside a list item', () => {
    const input = [
      '- item',
      '  ```js',
      '  const a = 1;',
      '',
      '[^1]: 脚注定义内容。',
      '',
    ].join('\n');
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);

    expect(output).not.toContain('ZNOTESFOOTDEF');
    expect(output).not.toContain('[^1](');
    expect(output).toContain('[^1]: 脚注定义内容。');
    expect(rawBlocks(doc)).toEqual(['[^1]: 脚注定义内容。']);
  });

  it('does not let a ``` line inside an HTML block protect the rest of the document', () => {
    const input = [
      '<div>',
      '```',
      '[^1]: 不是定义。',
      '</div>',
      '',
      '[^1]: 脚注定义内容。',
      '',
    ].join('\n');
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);

    expect(output).toBe(input);
    expect(output).not.toContain('ZNOTESFOOTDEF');
    expect(output).not.toContain('[^1](');
    expect(output).toContain('[^1]: 不是定义。');
    expect(output).toContain('[^1]: 脚注定义内容。');
    expect(rawBlocks(doc)).toEqual(['[^1]: 脚注定义内容。']);
  });
});

describe('footnote definitions across blank lines (N58 rework 4)', () => {
  function rawBlocks(doc: PMNode): string[] {
    const raw: string[] = [];
    doc.descendants((node) => {
      if (node.type.name === 'raw_block') raw.push(String(node.attrs.value));
      return true;
    });
    return raw;
  }

  it('keeps both indented paragraphs in one definition (minimal repro)', () => {
    // The unmasked parse turns "indented line, blank, indented line" into a
    // single indented code_block whose map spans the blank line, so charging
    // protection before the blank-line rule cut the definition at the blank.
    const input = '[^1]: 第一段。\n    续行缩进。\n\n    第二段。\n\n见脚注[^1]。\n';
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);

    expect(output).toBe(input);
    expect(output).not.toContain('ZNOTESFOOTDEF');
    expect(rawBlocks(doc)).toEqual(['[^1]: 第一段。\n    续行缩进。\n\n    第二段。']);
  });

  it('keeps three indented paragraphs in one definition', () => {
    const input =
      '[^1]: 第一段。\n    续行缩进。\n\n    第二段。\n\n    第三段。\n\n见脚注[^1]。\n';
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);

    expect(output).toBe(input);
    expect(output).not.toContain('ZNOTESFOOTDEF');
    expect(rawBlocks(doc)).toEqual([
      '[^1]: 第一段。\n    续行缩进。\n\n    第二段。\n\n    第三段。',
    ]);
  });
});

describe('save-path list item spacing (N58 rework)', () => {
  /** md -> editor -> md, the path the production save uses. */
  function saveRoundtrip(source: string): string {
    return editorDocToMarkdown(markdownToEditorDoc(source).doc).markdown;
  }

  it('keeps two paragraphs inside one list item separate', () => {
    const input = '- first\n\n  second\n';
    const markdown = saveRoundtrip(input);
    expect(markdown).toBe(input);

    const reparsed = parseMarkdown(markdown);
    const item = reparsed.child(0).child(0);
    expect(item.type.name).toBe('list_item');
    expect(item.childCount).toBe(2);
    expect([item.child(0).type.name, item.child(1).type.name]).toEqual([
      'paragraph',
      'paragraph',
    ]);
    expect(item.child(0).textContent).toBe('first');
    expect(item.child(1).textContent).toBe('second');
  });

  it('keeps a nested list tight against its parent paragraph', () => {
    const input = '- first\n  - nested\n';
    expect(saveRoundtrip(input)).toBe(input);
  });

  it('is a fixed point across repeated saves', () => {
    const input = '- first\n\n  second\n\n  third\n';
    const first = saveRoundtrip(input);
    expect(first).toBe(input);
    expect(saveRoundtrip(first)).toBe(first);
  });
});

describe('unknown syntax is preserved as raw', () => {
  it('keeps a GFM table verbatim in a raw_block node', () => {
    const input = '| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    const doc = parseMarkdown(input);
    let sawRaw = false;
    doc.forEach((node) => {
      if (node.type.name === 'raw_block') sawRaw = true;
    });
    expect(sawRaw).toBe(true);
    expect(serializeMarkdown(doc)).toBe(input);
  });
});

describe('list-nested footnote definitions (N74)', () => {
  function rawBlocks(doc: PMNode): string[] {
    const raw: string[] = [];
    doc.descendants((node) => {
      if (node.type.name === 'raw_block') raw.push(String(node.attrs.value));
      return true;
    });
    return raw;
  }

  it('masks a definition paragraph inside a list item (minimal repro)', () => {
    // Before N74 the definition line was not masked and markdown-it ate it as a
    // link-reference definition: `- item\n\n  [^1]: def` saved back as `- item`.
    const input = '- item\n\n  [^1]: def\n';
    const doc = parseMarkdown(input);
    const output = serializeMarkdown(doc);
    expect(output).toBe(input);
    expect(output).not.toContain('ZNOTESFOOTDEF');

    // The definition is a raw_block *child of the list item*, not a top-level one.
    const list = doc.child(0);
    expect(list.type.name).toBe('bullet_list');
    const item = list.child(0);
    expect(item.childCount).toBe(2);
    expect([item.child(0).type.name, item.child(1).type.name]).toEqual([
      'paragraph',
      'raw_block',
    ]);
    expect(rawBlocks(doc)).toEqual(['[^1]: def']);
  });

  it('masks a four-space-indented definition inside a list item', () => {
    // The definition is indented deeper than the item's content column; the
    // extra indent has to survive the save.
    const input = '- item\n\n    [^1]: def\n';
    const doc = parseMarkdown(input);
    expect(serializeMarkdown(doc)).toBe(input);
    expect(rawBlocks(doc)).toEqual(['  [^1]: def']);
  });

  it('masks a definition inside a nested list item', () => {
    const input = '- a\n  - b\n\n    [^1]: def\n';
    expect(serializeMarkdown(parseMarkdown(input))).toBe(input);
  });

  it('keeps a definition continuation line (indented paragraph body)', () => {
    const input = '- item\n\n  [^1]: first\n    second\n';
    const doc = parseMarkdown(input);
    expect(serializeMarkdown(doc)).toBe(input);
    // Stored relative to the item's content column; the item serializer re-adds it.
    expect(rawBlocks(doc)).toEqual(['[^1]: first\n  second']);
  });

  it('masks adjacent definitions inside one list item independently', () => {
    const input = '- item\n\n  [^1]: one\n  [^2]: two\n';
    const doc = parseMarkdown(input);
    expect(serializeMarkdown(doc)).toBe(input);
    expect(rawBlocks(doc)).toEqual(['[^1]: one', '[^2]: two']);
  });

  it('masks a definition inside an ordered list item', () => {
    const input = '1. item\n\n   [^1]: def\n';
    expect(serializeMarkdown(parseMarkdown(input))).toBe(input);
  });

  it('masks a definition indented past four absolute spaces inside a list item', () => {
    // The definition-line pattern must not cap leading spaces: indentation is
    // decided by the guards (`contentIndent` + `paragraphStartAt`), not by a
    // fixed 0..4 window. A first-level item's content column is 2, so absolute
    // pads 2..5 are all "paragraph inside that item" — including 4 and 5, which
    // the old `{0,4}` window already mis-handled for 5.
    for (const pad of [2, 3, 4, 5]) {
      const input = `- item\n\n${' '.repeat(pad)}[^1]: def\n`;
      const doc = parseMarkdown(input);
      expect(serializeMarkdown(doc), `pad ${pad}`).toBe(input);
      expect(serializeMarkdown(doc)).not.toContain('ZNOTESFOOTDEF');
      expect(rawBlocks(doc), `pad ${pad}`).toEqual([
        `${' '.repeat(pad - 2)}[^1]: def`,
      ]);
    }
  });

  it('keeps a definition line that is an indented code block inside the item', () => {
    // Four spaces past the item's content column (absolute 6+) is a *code
    // block* inside the item, so the line is not a definition at all: the
    // existing indented-code -> fence normalisation applies, and no mask is made.
    for (const pad of [6, 7]) {
      const input = `- item\n\n${' '.repeat(pad)}[^1]: def\n`;
      const doc = parseMarkdown(input);
      expect(rawBlocks(doc), `pad ${pad}`).toEqual([]);
      expect(serializeMarkdown(doc), `pad ${pad}`).toBe(
        '- item\n\n  ```\n' + `${' '.repeat(pad - 4)}[^1]: def\n` + '  ```\n',
      );
    }
  });

  it('masks a definition inside a three-level nested list', () => {
    // Item content columns: 2, 4, 6 — the definition sits at 6 spaces, i.e. at
    // the deepest item's content column, which the old absolute `{0,4}` cap
    // swallowed whole.
    const input = '- a\n  - b\n    - c\n\n      [^1]: def\n';
    const doc = parseMarkdown(input);
    expect(serializeMarkdown(doc)).toBe(input);
    expect(serializeMarkdown(doc)).not.toContain('ZNOTESFOOTDEF');
    // Stored relative to the deepest item's content column (6), so verbatim.
    expect(rawBlocks(doc)).toEqual(['[^1]: def']);
  });

  it('keeps a top-level indented definition-shaped line as an indented paragraph', () => {
    // Top-level even indentation is the block-indent convention (two spaces per
    // level), so the line is an indented paragraph, never a definition record.
    for (const pad of [4, 6]) {
      const input = `Intro.\n\n${' '.repeat(pad)}[^1]: not a definition\n`;
      const doc = parseMarkdown(input);
      expect(rawBlocks(doc), `pad ${pad}`).toEqual([]);
      expect(doc.child(1).type.name, `pad ${pad}`).toBe('paragraph');
      expect(doc.child(1).attrs.indent, `pad ${pad}`).toBe(pad / 2);
      expect(doc.child(1).textContent, `pad ${pad}`).toBe('[^1]: not a definition');
      expect(serializeMarkdown(doc), `pad ${pad}`).toBe(input);
    }
  });

  it('does NOT mask a deeply indented body line inside a list item paragraph', () => {
    // Same guard as `- item\n  [^1]: def`, one indent level deeper: no blank
    // line means the line continues the item's paragraph, not a definition.
    // (The continuation indent itself is re-spelled at the item's content
    // column — the pre-existing soft-break normalisation, unrelated to the mask.)
    const input = '- item\n     [^1]: def\n';
    const doc = parseMarkdown(input);
    expect(rawBlocks(doc)).toEqual([]);
    expect(serializeMarkdown(doc)).toBe('- item\n  [^1]: def\n');
  });

  it('masks adjacent definitions indented past four spaces inside an item', () => {
    const input = '- a\n  - b\n    - c\n\n      [^1]: one\n      [^2]: two\n';
    const doc = parseMarkdown(input);
    expect(serializeMarkdown(doc)).toBe(input);
    expect(rawBlocks(doc)).toEqual(['[^1]: one', '[^2]: two']);
  });

  it('does NOT mask list body text that only looks like a definition', () => {
    // `- item` followed directly by `  [^1]: def` (no blank line) is a lazy
    // continuation of the item's own paragraph, not a definition. Masking it
    // would split "item" from "[^1]: def"; it must round-trip unchanged.
    const input = '- item\n  [^1]: def\n';
    const doc = parseMarkdown(input);
    expect(serializeMarkdown(doc)).toBe(input);
    expect(rawBlocks(doc)).toEqual([]);
    const item = doc.child(0).child(0);
    expect(item.childCount).toBe(1);
    expect(item.child(0).type.name).toBe('paragraph');
  });
});

describe('normalisation contracts (N74)', () => {
  it('treats top-level even indentation as block indentation with two spaces per level', () => {
    // Our editor writes paragraphs/headings indented by two spaces per level, so
    // a top-level 4-space block is an indentation level-2 paragraph; the bytes
    // survive unchanged. (Indented code inside lists/quotes keeps normal handling.)
    const input = '    const a = 1;\n    let b = 2;\n';
    const doc = parseMarkdown(input);
    expect(serializeMarkdown(doc)).toBe(input);
    expect(doc.firstChild?.type.name).toBe('paragraph');
    expect(doc.firstChild?.attrs.indent).toBe(2);
    expect(doc.firstChild?.textContent).toBe('const a = 1;\nlet b = 2;');
    const code: string[] = [];
    doc.descendants((node) => {
      if (node.type.name === 'code_block') code.push(node.textContent);
      return true;
    });
    expect(code).toEqual([]);
  });

  it('normalises an empty document to a single newline', () => {
    expect(serializeMarkdown(parseMarkdown(''))).toBe('\n');
    // ... and the newline itself is a fixed point.
    expect(serializeMarkdown(parseMarkdown('\n'))).toBe('\n');
  });
});
