import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';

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
