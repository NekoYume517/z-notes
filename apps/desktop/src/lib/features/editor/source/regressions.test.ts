/**
 * Lossless source-mode round-trip regressions (node N15 rework).
 *
 * Every case here failed before the rework: switching rich -> source -> rich
 * silently changed the document even when the user typed nothing. The bridge
 * (`./convert`) is the only fallback for constructs the shared N12 parser /
 * serializer cannot spell, so these tests pin the behaviour down at that layer:
 *
 * * a list item holding two paragraphs must keep both paragraphs;
 * * a code block whose content contains a backtick fence must pick a longer
 *   fence instead of being split into two blocks;
 * * a table cell's inline code may contain backslashes and a link title may
 *   contain escaped quotes without the cell degrading to literal Markdown;
 * * an image alt with escaped brackets must not grow backslashes per switch;
 * * leaving source mode untouched hands back the exact same document object.
 */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from '../schema';
import { editorDocToSourceMarkdown, sourceMarkdownToEditorDoc } from './convert';
import { createSourceSession } from './session';

const BS = String.fromCharCode(92);
const bt = '`';
const bs = (count = 1): string => BS.repeat(count);

function markdownOf(input: string): string {
  return editorDocToSourceMarkdown(sourceMarkdownToEditorDoc(input).doc).markdown;
}

function docOf(input: string): PMNode {
  return sourceMarkdownToEditorDoc(input).doc;
}

describe('list items keep every block', () => {
  const input = `- first para\n\n  second para\n`;

  it('round-trips a two-paragraph list item byte-for-byte', () => {
    expect(markdownOf(input)).toBe(input);
    expect(markdownOf(markdownOf(input))).toBe(input);
  });

  it('keeps two paragraphs in the parsed document', () => {
    const doc = docOf(input);
    const item = doc.child(0).child(0);
    expect(item.childCount).toBe(2);
    expect(item.child(0).type.name).toBe('paragraph');
    expect(item.child(1).type.name).toBe('paragraph');
    expect(docOf(markdownOf(input)).eq(doc)).toBe(true);
  });

  it('leaving source mode untouched returns the same document object', () => {
    const doc = docOf(input);
    const session = createSourceSession();
    session.enter(doc);
    const result = session.exit();
    expect(result.doc).toBe(doc);
  });
});

describe('code blocks choose a fence their content cannot close', () => {
  it('grows the fence around a line that is itself a triple-backtick fence', () => {
    const content = `a\n${bt.repeat(3)}\nb\n`;
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.code_block.create({ params: 'js' }, editorSchema.text(content)),
    ]);
    const text = editorDocToSourceMarkdown(doc).markdown;
    expect(text).toBe(`${bt.repeat(4)}js\na\n${bt.repeat(3)}\nb\n${bt.repeat(4)}\n`);

    const back = sourceMarkdownToEditorDoc(text).doc;
    expect(back.eq(doc)).toBe(true);
    expect(editorDocToSourceMarkdown(back).markdown).toBe(text);
  });

  it('keeps a source fence that already wraps a triple-backtick line', () => {
    const input = `${bt.repeat(4)}\na\n${bt.repeat(3)}\nb\n${bt.repeat(4)}\n`;
    expect(markdownOf(input)).toBe(input);
    expect(markdownOf(markdownOf(input))).toBe(input);
  });

  it('never uses a fence shorter than the longest backtick run in the content', () => {
    const content = `${bt.repeat(5)}\nnot a fence\n`;
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.code_block.create(null, editorSchema.text(content)),
    ]);
    const text = editorDocToSourceMarkdown(doc).markdown;
    expect(text.startsWith(bt.repeat(6))).toBe(true);
    expect(sourceMarkdownToEditorDoc(text).doc.eq(doc)).toBe(true);
  });
});

describe('table cells escape only what a cell needs', () => {
  it('keeps inline code containing a backslash stable', () => {
    const input = `| A |\n| --- |\n| ${bt}a${bs()}b${bt} |\n`;
    expect(markdownOf(input)).toBe(input);
    expect(markdownOf(markdownOf(input))).toBe(input);
    const doc = docOf(input);
    const cell = doc.child(0).child(1).child(0);
    expect(cell.textContent).toBe(`a${bs()}b`);
  });

  it('keeps a quoted link title inside a cell as a link', () => {
    const input = `| A |\n| --- |\n| [x](y "say ${bs()}"hi${bs()}"") |\n`;
    expect(markdownOf(input)).toBe(input);
    expect(markdownOf(markdownOf(input))).toBe(input);

    const doc = docOf(input);
    const cell = doc.child(0).child(1).child(0);
    const link = cell.firstChild?.firstChild;
    expect(link?.type.name).toBe('text');
    expect(link?.marks.map((mark) => mark.type.name)).toContain('link');
    expect(link?.marks.find((mark) => mark.type.name === 'link')?.attrs.title).toBe('say "hi"');
  });

  it('is idempotent for a cell that needs a pipe escaped', () => {
    const cell = editorSchema.nodes.table_cell.create(null, [
      editorSchema.nodes.paragraph.create(null, [editorSchema.text('a|b')]),
    ]);
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.table.create(null, [editorSchema.nodes.table_row.create(null, [cell])]),
    ]);
    const once = editorDocToSourceMarkdown(doc).markdown;
    expect(once).toContain(`a${bs()}|b`);
    expect(markdownOf(once)).toBe(once);
  });

  it('does not escape block markers inside a cell', () => {
    // A cell is an inline context: `# foo` and `1. foo` are literal text
    // there, not a heading or a list, so block escaping would corrupt them.
    const input = `| # foo | 1. foo |\n| --- | --- |\n`;
    const parsed = sourceMarkdownToEditorDoc(input);
    expect(parsed.issues).toEqual([]);

    const result = editorDocToSourceMarkdown(parsed.doc);
    expect(result.issues).toEqual([]);
    expect(result.markdown).toBe(input);
    expect(result.markdown).not.toContain(bs());
    expect(markdownOf(input)).toBe(input);
    expect(markdownOf(markdownOf(input))).toBe(input);
  });

  it('keeps a manually built cell literal', () => {
    const header = (text: string): PMNode =>
      editorSchema.nodes.table_header.create(null, [
        editorSchema.nodes.paragraph.create(null, [editorSchema.text(text)]),
      ]);
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.table.create(null, [
        editorSchema.nodes.table_row.create(null, [header('# foo'), header('1. foo')]),
      ]),
    ]);
    const text = editorDocToSourceMarkdown(doc).markdown;
    expect(text).toBe(`| # foo | 1. foo |\n| --- | --- |\n`);
    expect(sourceMarkdownToEditorDoc(text).doc.eq(doc)).toBe(true);
  });
});

/** Build a one-cell table document whose cell is a single paragraph of `text`. */
function singleCellDoc(text: string): PMNode {
  const cell = editorSchema.nodes.table_cell.create(null, [
    editorSchema.nodes.paragraph.create(null, [editorSchema.text(text)]),
  ]);
  return editorSchema.nodes.doc.create(null, [
    editorSchema.nodes.table.create(null, [
      editorSchema.nodes.table_row.create(null, [cell]),
    ]),
  ]);
}

/** Visible text of the first cell of a one-row table document. */
function firstCellText(doc: PMNode): string {
  return doc.child(0).child(0).child(0).textContent;
}

describe('table cells keep a literal backslash before a pipe', () => {
  it('round-trips `a\\|b` through the source view and is a fixed point', () => {
    // The visible cell text has one backslash directly before a pipe. The table
    // splitter removes one backslash per `\|` and the inline parser halves a
    // backslash run, so the escaped spelling is an odd run of `2r + 1 = 3`.
    const text = `a${bs()}|b`;
    const once = editorDocToSourceMarkdown(singleCellDoc(text)).markdown;
    expect(once).toBe(`| a${bs(3)}|b |\n| --- |\n`);

    const back = sourceMarkdownToEditorDoc(once).doc;
    expect(firstCellText(back)).toBe(text);
    expect(editorDocToSourceMarkdown(back).markdown).toBe(once);
  });

  it('keeps two literal backslashes before the pipe', () => {
    const text = `a${bs(2)}|b`;
    const once = editorDocToSourceMarkdown(singleCellDoc(text)).markdown;
    const back = sourceMarkdownToEditorDoc(once).doc;
    expect(firstCellText(back)).toBe(text);
    expect(editorDocToSourceMarkdown(back).markdown).toBe(once);
  });

  it('keeps an escaped pipe stable when reading source text', () => {
    const input = `| A |\n| --- |\n| a${bs()}|b |\n`;
    expect(markdownOf(input)).toBe(input);
    expect(markdownOf(markdownOf(input))).toBe(input);
  });
});

describe('table cells keep a literal <br>', () => {
  it('round-trips a cell whose text is literally `<br>` instead of a break', () => {
    const text = 'a<br>b';
    const once = editorDocToSourceMarkdown(singleCellDoc(text)).markdown;
    // Escaped with one backslash so the reader does not split on it.
    expect(once).toBe(`| a${bs()}<br>b |\n| --- |\n`);

    const back = sourceMarkdownToEditorDoc(once).doc;
    expect(firstCellText(back)).toBe(text);
    expect(editorDocToSourceMarkdown(back).markdown).toBe(once);
  });

  it('escapes self-closing and upper-case variants too', () => {
    for (const br of ['<br/>', '<br />', '<BR>']) {
      const text = `a${br}b`;
      const once = editorDocToSourceMarkdown(singleCellDoc(text)).markdown;
      const back = sourceMarkdownToEditorDoc(once).doc;
      expect(firstCellText(back), br).toBe(text);
      expect(editorDocToSourceMarkdown(back).markdown, br).toBe(once);
    }
  });

  it('keeps a literal backslash in front of a literal <br>', () => {
    const text = `a${bs()}<br>b`;
    const once = editorDocToSourceMarkdown(singleCellDoc(text)).markdown;
    const back = sourceMarkdownToEditorDoc(once).doc;
    expect(firstCellText(back)).toBe(text);
    expect(editorDocToSourceMarkdown(back).markdown).toBe(once);
  });

  it('still turns an unescaped <br> into the block separator', () => {
    const input = `| a<br>b |\n| --- |\n`;
    const cell = sourceMarkdownToEditorDoc(input).doc.child(0).child(0).child(0);
    // One paragraph: text `a`, a hard break, text `b`.
    expect(cell.childCount).toBe(1);
    const paragraph = cell.child(0);
    expect(paragraph.childCount).toBe(3);
    expect(paragraph.child(0).textContent).toBe('a');
    expect(paragraph.child(1).type.name).toBe('hard_break');
    expect(paragraph.child(2).textContent).toBe('b');
  });
});

describe('table cells keep a pipe inside inline code', () => {
  it('round-trips `a|b` written as an escaped pipe inside code', () => {
    const input = `| A |\n| --- |\n| ${bt}a${bs()}|b${bt} |\n`;
    expect(markdownOf(input)).toBe(input);
    expect(markdownOf(markdownOf(input))).toBe(input);

    const cell = docOf(input).child(0).child(1).child(0);
    expect(cell.textContent).toBe('a|b');
  });
});

/** Build a one-cell table document whose cell is one paragraph of *code* text. */
function codeCellDoc(codeText: string): PMNode {
  const cell = editorSchema.nodes.table_cell.create(null, [
    editorSchema.nodes.paragraph.create(null, [
      editorSchema.text(codeText, [editorSchema.marks.code.create()]),
    ]),
  ]);
  return editorSchema.nodes.doc.create(null, [
    editorSchema.nodes.table.create(null, [
      editorSchema.nodes.table_row.create(null, [cell]),
    ]),
  ]);
}

describe('table cells keep a literal <br> inside inline code', () => {
  it('does not escape a <br> that is code text, and is a fixed point', () => {
    // Rich -> source: the code span's `<br>` must stay literal (escaping it
    // would leave `a\<br>b` in the code, since code spans do not unescape).
    const doc = codeCellDoc('a<br>b');
    const once = editorDocToSourceMarkdown(doc).markdown;
    expect(once).toBe(`| ${bt}a<br>b${bt} |\n| --- |\n`);

    // ...and the reader must not split the cell on it either.
    const back = sourceMarkdownToEditorDoc(once).doc;
    expect(firstCellText(back)).toBe('a<br>b');
    expect(editorDocToSourceMarkdown(back).markdown).toBe(once);
  });

  it('is a fixed point when read from source text', () => {
    const input = `| A |\n| --- |\n| ${bt}a<br>b${bt} |\n`;
    expect(markdownOf(input)).toBe(input);
    expect(markdownOf(markdownOf(input))).toBe(input);
    const cell = docOf(input).child(0).child(1).child(0);
    expect(cell.textContent).toBe('a<br>b');
  });

  it('keeps a literal backslash before the <br> in code stable', () => {
    const text = `a${bs()}<br>b`;
    const doc = codeCellDoc(text);
    const once = editorDocToSourceMarkdown(doc).markdown;
    const back = sourceMarkdownToEditorDoc(once).doc;
    expect(firstCellText(back)).toBe(text);
    expect(editorDocToSourceMarkdown(back).markdown).toBe(once);
  });

  it('keeps a pipe and a <br> together inside code', () => {
    const text = 'a|b<br>c';
    const doc = codeCellDoc(text);
    const once = editorDocToSourceMarkdown(doc).markdown;
    const back = sourceMarkdownToEditorDoc(once).doc;
    expect(firstCellText(back)).toBe(text);
    expect(editorDocToSourceMarkdown(back).markdown).toBe(once);
  });

  it('still splits an unescaped <br> that is the block separator', () => {
    // A code span elsewhere in the cell must not disable the separator.
    const input = `| ${bt}a<br>b${bt}<br>tail |\n| --- |\n`;
    const cell = sourceMarkdownToEditorDoc(input).doc.child(0).child(0).child(0);
    const paragraph = cell.child(0);
    // code(`a<br>b`), hard break, text `tail`
    expect(paragraph.childCount).toBe(3);
    expect(paragraph.child(0).marks.some((m) => m.type.name === 'code')).toBe(true);
    expect(paragraph.child(0).textContent).toBe('a<br>b');
    expect(paragraph.child(1).type.name).toBe('hard_break');
    expect(paragraph.child(2).textContent).toBe('tail');
  });
});


describe('raw HTML survives the source bridge', () => {
  it('writes an html block back verbatim instead of dropping it', () => {
    const input = `<div class="note">\n  <p>Hello</p>\n</div>\n`;
    const doc = docOf(input);
    expect(doc.firstChild?.type.name).toBe('html_block');

    const result = editorDocToSourceMarkdown(doc);
    expect(result.issues).toEqual([]);
    expect(result.markdown).toBe(input);
    expect(markdownOf(input)).toBe(input);
    expect(markdownOf(markdownOf(input))).toBe(input);
  });
});

describe('image alt text is a fixed point', () => {
  it('does not grow backslashes around escaped brackets', () => {
    const input = `![a ${bs()}[b${bs()}]](x.png)\n`;
    const once = markdownOf(input);
    expect(once).toBe(input);
    expect(markdownOf(once)).toBe(input);
  });

  it('keeps a literal backslash in the alt text', () => {
    const input = `![a ${bs(2)}b](x.png)\n`;
    expect(markdownOf(input)).toBe(input);
  });

  it('does not unescape the alt twice when a literal backslash meets punctuation', () => {
    // `parseMarkdown` already turned `a\\\[b` into the visible `a\[b`; the
    // bridge used to run its own unescape on top, which consumed that literal
    // backslash and saved `a\[b` (visible `a[b`) — the note changed.
    const inputs = [`![a${bs(3)}[b](x.png)\n`, `![a${bs(2)}!b](x.png)\n`];
    for (const input of inputs) {
      expect(markdownOf(input), input).toBe(input);
      expect(markdownOf(markdownOf(input)), input).toBe(input);
    }
  });
});

describe('defensive bridge checks', () => {
  it('keeps the original text and reports a genuinely lossy round-trip', () => {
    // N12's serializer writes paragraph text verbatim, so inline markers that
    // were escaped in the source (here `\*`) come back as live
    // formatting on the next parse. That makes the serialized spelling a
    // non-fixed-point. Rebuilding the document object makes one the bridge has
    // never seen, so asking it for Markdown shows the unguarded serializer output.
    const input = `${bs()}*not em*\n`;
    const doc = docOf(input);
    const unguarded = editorDocToSourceMarkdown(editorSchema.nodes.doc.create(null, doc.content));
    const isFaithful = docOf(unguarded.markdown).eq(doc);
    const guarded = editorDocToSourceMarkdown(doc);

    if (isFaithful) {
      // The shared serializer learned to spell this construct: nothing to
      // guard, nothing to report.
      expect(guarded.issues).toEqual([]);
    } else {
      expect(guarded.markdown).toBe(input);
      expect(guarded.issues.some((issue) => issue.kind === 'lossy_roundtrip')).toBe(true);
    }

    // A plainly faithful document never reports a round-trip issue.
    expect(editorDocToSourceMarkdown(docOf('# real heading\n')).issues).toEqual([]);
  });
});

/**
 * The lossy guard now fires on the *first* entry when the host supplies the
 * original text (N73). The production open path uses `md/toEditor.ts`'s
 * `markdownToEditorDoc` and therefore does not register the document in
 * `sourceByDoc`; the shell passes the stored bytes to the session instead, and
 * the session forwards them to {@link editorDocToSourceMarkdown}. This keeps
 * the warning from depending on a second entry.
 */
describe('lossy guard reachability', () => {
  // `\*not em*` parses to the literal text `*not em*`; re-serializing drops the
  // escape, so the spelling re-parses to live emphasis — a genuine loss.
  const input = `${bs()}*not em*\n`;

  it('reports a lossy round-trip for a document the source parser produced', () => {
    const registered = docOf(input);
    const result = editorDocToSourceMarkdown(registered);
    // The guard keeps the original bytes and reports the degradation.
    expect(result.markdown).toBe(input);
    expect(result.issues.some((issue) => issue.kind === 'lossy_roundtrip')).toBe(true);
  });

  it('reports it on the first entry when the original text is supplied', () => {
    // Rebuild the document object so it is one the bridge has never registered
    // — exactly what the first entry into source mode sees after the
    // production save adapter opened the note. The original bytes now come
    // from the host, so the guard fires immediately.
    const registered = docOf(input);
    const unseen = editorSchema.nodes.doc.create(null, registered.content);
    const result = editorDocToSourceMarkdown(unseen, input);
    expect(result.markdown).toBe(input);
    expect(result.issues.some((issue) => issue.kind === 'lossy_roundtrip')).toBe(true);
  });

  it('still cannot compare against text it has never been given', () => {
    // Residual, documented fallback: with neither a registered document nor a
    // host-supplied original there is nothing to preserve, so the canonical
    // spelling is returned without a warning. The shell always supplies the
    // original for a normally opened note, so this path is not the first-entry
    // experience anymore.
    const registered = docOf(input);
    const unseen = editorSchema.nodes.doc.create(null, registered.content);
    const result = editorDocToSourceMarkdown(unseen);
    expect(result.issues.some((issue) => issue.kind === 'lossy_roundtrip')).toBe(false);
    expect(result.markdown).toBe('*not em*\n');
  });
});
