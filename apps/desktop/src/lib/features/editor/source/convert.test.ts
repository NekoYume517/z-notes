/**
 * Source-mode conversion tests (node N15).
 *
 * The contract is: the editor document and the Markdown source are one
 * document. These tests pin that down from both sides:
 *
 * * every Markdown fixture survives `Markdown -> editor -> Markdown` with the
 *   same *document* (task lists and GFM tables included, which `mdSchema` has
 *   no nodes for);
 * * the resulting text is a fixed point (a second round-trip changes nothing);
 * * N48 attachment / link spelling (angle destinations, MIME titles, captions,
 *   escaped brackets) is reused rather than re-implemented.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { createEmptyDoc, editorSchema } from '../schema';
import { mdSchema, parseMarkdown } from '../md/parse';
import { serializeMarkdown } from '../md/serialize';
import {
  docToSourceMarkdown,
  editorDocToSourceMarkdown,
  sourceMarkdownToEditorDoc,
} from './convert';

const here = dirname(fileURLToPath(import.meta.url));
// .../apps/desktop/src/lib/features/editor/source -> repo root is 7 levels up.
const fixturesDir = resolve(here, '../../../../../../../fixtures/md');
const fixtures = readdirSync(fixturesDir)
  .filter((name) => name.endsWith('.md'))
  .sort();

function markdownOf(input: string): string {
  return editorDocToSourceMarkdown(sourceMarkdownToEditorDoc(input).doc).markdown;
}

function editorDoc(input: string) {
  return sourceMarkdownToEditorDoc(input).doc;
}

function nodesNamed(doc: PMNode, name: string): PMNode[] {
  const out: PMNode[] = [];
  doc.descendants((node) => {
    if (node.type.name === name) out.push(node);
    return true;
  });
  return out;
}

describe('document -> source -> document', () => {
  it('ships the Markdown fixture corpus', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(100);
  });

  it('round-trips every fixture to the same document and a fixed source text', () => {
    for (const name of fixtures) {
      const input = readFileSync(join(fixturesDir, name), 'utf8');
      const first = sourceMarkdownToEditorDoc(input);
      const text = editorDocToSourceMarkdown(first.doc).markdown;
      const second = sourceMarkdownToEditorDoc(text);
      const again = editorDocToSourceMarkdown(second.doc).markdown;

      expect(again, `${name}: source text is not stable`).toBe(text);
      expect(second.doc.eq(first.doc), `${name}: document changed`).toBe(true);
    }
  });

  it('normalises an empty document to one blank line and back', () => {
    const empty = createEmptyDoc();
    const text = editorDocToSourceMarkdown(empty).markdown;
    expect(text).toBe('\n');
    expect(sourceMarkdownToEditorDoc(text).doc.eq(empty)).toBe(true);
  });

});

describe('rich constructs the Markdown schema cannot model', () => {
  it('keeps a task list through a source round-trip', () => {
    const input = '- [ ] todo one\n- [x] done one\n';
    const doc = editorDoc(input);
    const tasks = nodesNamed(doc, 'task_item');
    expect(tasks.map((item) => item.attrs.checked)).toEqual([false, true]);
    expect(markdownOf(input)).toBe(input);
  });

  it('keeps nested task lists', () => {
    const input = '- [ ] first\n  - [ ] nested\n- [x] second\n';
    const doc = editorDoc(input);
    expect(nodesNamed(doc, 'task_list').length).toBe(2);
    expect(markdownOf(input)).toBe(input);
  });

  it('leaves an ordered list with literal markers as a plain ordered list', () => {
    const input = '1. [ ] ordered task\n2. [x] done\n';
    const doc = editorDoc(input);
    expect(nodesNamed(doc, 'task_list').length).toBe(0);
    expect(nodesNamed(doc, 'ordered_list').length).toBe(1);
    expect(markdownOf(input)).toBe(input);
  });

  it('does not turn a mixed bullet list into a task list', () => {
    const input = '- [ ] task\n- plain bullet\n';
    const doc = editorDoc(input);
    expect(nodesNamed(doc, 'task_list').length).toBe(0);
    expect(markdownOf(input)).toBe(input);
  });

  it('keeps a table through a source round-trip', () => {
    const input = '| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    const doc = editorDoc(input);
    expect(nodesNamed(doc, 'table').length).toBe(1);
    expect(nodesNamed(doc, 'table_header').length).toBe(2);
    expect(nodesNamed(doc, 'table_cell').length).toBe(2);
    expect(markdownOf(input)).toBe(input);
  });

  it('keeps inline marks inside table cells', () => {
    const input = '| A | B |\n| --- | --- |\n| **bold** | *em* |\n';
    const doc = editorDoc(input);
    expect(markdownOf(input)).toBe(input);
    const strong = nodesNamed(doc, 'table_cell')[0].firstChild?.firstChild;
    expect(strong?.marks.map((mark) => mark.type.name)).toContain('strong');
  });

  it('keeps a registered compact/aliased table spelling byte-for-byte', () => {
    // The source view shows the bytes the note was read from, not the
    // serializer's preferred spelling: a compact delimiter row must not be
    // rewritten just because the source view was opened (N73). Both spellings
    // parse to the same table document, so no degradation is reported.
    const input = '| K | V |\n|---|---|\n| a | b |\n';
    const text = markdownOf(input);
    expect(text).toBe(input);
    expect(markdownOf(text)).toBe(text);

    // Without a known original text (a programmatically built document) the
    // canonical spelling is still produced.
    const doc = sourceMarkdownToEditorDoc(input).doc;
    const unseen = editorSchema.nodes.doc.create(null, doc.content);
    expect(editorDocToSourceMarkdown(unseen).markdown).toBe(
      '| K | V |\n| --- | --- |\n| a | b |\n',
    );
  });

  it('escapes a pipe inside a cell', () => {
    const cell = editorSchema.nodes.table_cell.create(null, [
      editorSchema.nodes.paragraph.create(null, [editorSchema.text('a|b')]),
    ]);
    const table = editorSchema.nodes.table.create(null, [
      editorSchema.nodes.table_row.create(null, [cell]),
    ]);
    const doc = editorSchema.nodes.doc.create(null, [table]);
    const text = editorDocToSourceMarkdown(doc).markdown;
    expect(text).toContain('a\\|b');
    const back = sourceMarkdownToEditorDoc(text).doc;
    expect(nodesNamed(back, 'table')[0].textContent).toBe('a|b');
  });

  it('writes strikethrough with the Markdown mark name', () => {
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.paragraph.create(null, [
        editorSchema.text('gone', [editorSchema.marks.strike.create()]),
      ]),
    ]);
    expect(editorDocToSourceMarkdown(doc).markdown).toBe('~~gone~~\n');
    const back = sourceMarkdownToEditorDoc('~~gone~~\n').doc;
    expect(nodesNamed(back, 'paragraph')[0].firstChild?.marks[0].type.name).toBe('strike');
  });
});

describe('N48 attachment and link rules are shared with the save path', () => {
  const attachmentFixtures = fixtures.filter((name) => name.startsWith('attach-'));

  it('round-trips every attachment fixture byte-for-byte', () => {
    for (const name of attachmentFixtures) {
      const input = readFileSync(join(fixturesDir, name), 'utf8');
      expect(markdownOf(input), name).toBe(input);
    }
  });

  it('keeps MIME, caption and href across the bridge', () => {
    const mime = editorDoc('[报告.pdf](assets/报告.pdf "application/pdf")\n');
    const mimeNode = nodesNamed(mime, 'attachment')[0];
    expect(mimeNode.attrs.mime).toBe('application/pdf');
    expect(mimeNode.attrs.caption).toBe('');
    expect(mimeNode.attrs.href).toBe('assets/报告.pdf');

    const caption = editorDoc('[report.pdf](assets/report.pdf "Weekly report")\n');
    const captionNode = nodesNamed(caption, 'attachment')[0];
    expect(captionNode.attrs.caption).toBe('Weekly report');
    expect(captionNode.attrs.mime).toBe('');
    expect(editorDocToSourceMarkdown(caption).markdown).toBe(
      '[report.pdf](assets/report.pdf "Weekly report")\n',
    );
  });

  it('uses angle destinations for paths with spaces', () => {
    const input = '[季度 报告.pdf](<assets/季度 报告.pdf> "application/pdf")\n';
    const doc = editorDoc(input);
    expect(nodesNamed(doc, 'attachment')[0].attrs.href).toBe('assets/季度 报告.pdf');
    expect(editorDocToSourceMarkdown(doc).markdown).toBe(input);
  });

  it('keeps ordinary links as link marks (not attachment cards)', () => {
    const input = '[说明](notes/readme) 和 [章节](#intro)\n';
    const doc = editorDoc(input);
    expect(nodesNamed(doc, 'attachment').length).toBe(0);
    const paragraph = nodesNamed(doc, 'paragraph')[0];
    const links = paragraph.firstChild?.marks.filter((mark) => mark.type.name === 'link') ?? [];
    expect(links.map((mark) => mark.attrs.href)).toEqual(['notes/readme']);
    expect(markdownOf(input)).toBe(input);
  });
});

describe('known degradations are reported', () => {
  it('keeps a raw HTML block as an opaque node instead of degrading it', () => {
    const input = '<div class="note">\n  <p>Hello</p>\n</div>\n';
    const result = sourceMarkdownToEditorDoc(input);
    expect(result.issues).toEqual([]);
    expect(result.doc.firstChild?.type.name).toBe('html_block');

    const text = editorDocToSourceMarkdown(result.doc).markdown;
    expect(text).toBe(input);
    expect(sourceMarkdownToEditorDoc(text).doc.eq(result.doc)).toBe(true);
  });

  it('keeps a footnote definition as text and stable', () => {
    const input = 'Text[^1].\n\n[^1]: Note.\n';
    const text = markdownOf(input);
    expect(text).toBe(input);
  });

  it('returns no issues for ordinary prose', () => {
    expect(sourceMarkdownToEditorDoc('# H\n\nbody\n').issues).toEqual([]);
  });
});

describe('schema identity', () => {
  it('produces editor-schema documents', () => {
    const doc = editorDoc('# H\n');
    expect(doc.type.schema).toBe(editorSchema);
    expect(doc.type.schema).not.toBe(mdSchema);
  });

  it('serializes Markdown-schema documents with serializeMarkdown', () => {
    const input = '# T\n\n- a\n- b\n';
    const mdDoc = parseMarkdown(input);
    const result = docToSourceMarkdown(mdDoc);
    expect(result.markdown).toBe(serializeMarkdown(mdDoc));
    expect(result.markdown).toBe(input);
    expect(result.issues).toEqual([]);
  });
});
