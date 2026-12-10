import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
