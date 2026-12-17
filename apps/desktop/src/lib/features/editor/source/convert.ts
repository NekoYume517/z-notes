/**
 * Editor document <-> Markdown source conversion (node N15).
 *
 * The source view shares one document with the rich editor: entering source
 * mode serializes that document to Markdown, and leaving it parses the text
 * back. The two schemas differ, so this module is the bridge that keeps the
 * round-trip lossless for everything the editor can author:
 *
 * | editor construct | Markdown spelling                    |
 * |------------------|--------------------------------------|
 * | task list        | `- [ ] item` / `- [x] item`          |
 * | table            | GFM pipe table (header + body rows)  |
 * | attachment card  | N48 rule (`[name](href "mime")`)     |
 * | image            | `![alt](src "title")`                |
 * | strikethrough    | `~~text~~` (schema mark is `strike`) |
 *
 * `serializeMarkdown` / `parseMarkdown` (N12) remain the only writer/reader of
 * Markdown bytes, so every N48 attachment and link rule (angle destinations
 * for spaces, bracket escaping, MIME in the title slot, caption fallback) is
 * shared with the save path rather than reimplemented here.
 *
 * The regular editor and source mode share the table and task conversions.
 *
 * | direction        | step                                            |
 * |------------------|-------------------------------------------------|
 * | editor -> source | map editor nodes -> `mdSchema` -> serialize     |
 * | source -> editor | `parseMarkdown` -> map `mdSchema` -> editor     |
 *
 * The reverse direction also recognises the two constructs `mdSchema` has no
 * node for: a bullet list whose every item starts with `[ ]` / `[x]` becomes a
 * task list, and a `raw_block` holding a GFM table becomes table nodes. That is
 * what makes a task list or a table survive a source-mode round-trip instead of
 * degrading to paragraphs.
 *
 * Known normalisations (content preserved, spelling not): block spacing becomes
 * one blank line (including between the blocks of a list item, where the
 * serializer is told explicitly which siblings need one — see
 * {@link spacedListBlocks}), list markers become `-` / `.`, a code block keeps
 * the fence it was read with and grows it when its content would close a
 * shorter one (see {@link fenceFor}). Raw HTML is carried as
 * an opaque `html_block` in both
 * directions, so it survives the switch byte-for-byte; footnote definitions
 * come back as text paragraphs and are reported in `issues`.
 *
 * Module boundary: imported only by the source-mode feature (itself lazily
 * loaded), never by the first-paint bundle.
 */
import type { Mark, Node as PMNode } from 'prosemirror-model';

import { editorSchema } from '../schema';
import { splitIsolatedParagraph } from '../attachmentLayout';
import {
  parseTableSidecar,
  tableSidecarFor,
  type CellAlignValue,
  type CellValignValue,
  type TableLayout,
} from '../tableLayout';
import { mdSchema, parseInlineMarkdown, parseMarkdown } from '../md/parse';
import { serializeMarkdown } from '../md/serialize';
import { stripTrailingPlaceholder } from '../trailingParagraph';
import { editorNodesWithWikiEmbeds } from '../wikiEmbed';

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

export type SourceIssueKind =
  | 'unknown_node'
  | 'unknown_mark'
  | 'raw_block'
  /**
   * Kept for callers that still distinguish raw HTML; the bridge now carries
   * `html_block` in both directions and no longer reports it as a degradation.
   */
  | 'html_block'
  /**
   * The shared N12 serializer produced Markdown that does not re-parse to the
   * same document. The bridge keeps the last known source text (when it has
   * one) and reports this instead of silently saving the degradation.
   */
  | 'lossy_roundtrip'
  /**
   * The document has no known original spelling (N88): it was built
   * programmatically or edited in rich text after the note was opened. The
   * source view can only show the serializer's canonical spelling, which may
   * differ from what is stored (list markers, blank lines, escapes), and
   * parsing it back may turn escaped markers into live formatting. The source
   * view warns about this on entry instead of silently showing it.
   */
  | 'missing_original';

/** A construct the editor schema cannot represent, kept as text instead. */
export interface SourceIssue {
  kind: SourceIssueKind;
  /** Node/mark type name, so a caller can name the degradation. */
  name: string;
  /** Text that was preserved in the fallback (empty for an unknown mark). */
  text: string;
}

export interface MarkdownResult {
  markdown: string;
  issues: SourceIssue[];
}

export interface EditorDocResult {
  doc: PMNode;
  issues: SourceIssue[];
}

type AttrSpec = { attrs?: Record<string, unknown> | null } | null | undefined;

/**
 * The exact source text every editor document in this session was parsed from.
 *
 * ProseMirror documents are immutable, so an edited document is a *new* object
 * and simply misses the map. That makes the mapping a precise "this document
 * still is the one that text described" marker, which the defensive round-trip
 * check below uses to keep the original spelling instead of a lossy rewrite
 * (for a construct the shared N12 serializer cannot spell — see the module
 * docs).
 *
 * {@link sourceMarkdownToEditorDoc} fills this map. The production open path
 * (`md/toEditor.ts`'s `markdownToEditorDoc`) does not go through it, so the
 * host passes that path's original bytes explicitly to
 * {@link docToSourceMarkdown} on the first entry (N73). Either source lets the
 * guard run on the *first* entry instead of only on the second one.
 */
const sourceByDoc = new WeakMap<PMNode, string>();

/* -------------------------------------------------------------------------- */
/* Shared helpers                                                              */
/* -------------------------------------------------------------------------- */

/** Copy the attributes the target node type declares (same rule as N54). */
function filterAttrs(spec: AttrSpec, source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!spec?.attrs) return out;
  for (const name of Object.keys(spec.attrs)) {
    if (Object.prototype.hasOwnProperty.call(source, name)) out[name] = source[name];
  }
  return out;
}

function collectChildren(node: PMNode): PMNode[] {
  const out: PMNode[] = [];
  node.forEach((child) => out.push(child));
  return out;
}

function inlineOf(node: PMNode): PMNode[] {
  const out: PMNode[] = [];
  node.forEach((child) => out.push(...toMdInline(child)));
  return out;
}

/* -------------------------------------------------------------------------- */
/* Editor -> Markdown                                                          */
/* -------------------------------------------------------------------------- */

/** Editor mark name -> mdSchema mark name. */
const MD_MARK_ALIAS: Record<string, string> = { strike: 'strikethrough' };

function toMdMarks(marks: readonly Mark[]): Mark[] {
  const out: Mark[] = [];
  for (const mark of marks) {
    const name = MD_MARK_ALIAS[mark.type.name] ?? mark.type.name;
    const type = mdSchema.marks[name];
    if (!type) continue;
    out.push(type.create(filterAttrs(type.spec, mark.attrs)));
  }
  return out;
}

function toMdInline(node: PMNode): PMNode[] {
  if (node.isText) return [mdSchema.text(node.text ?? '', toMdMarks(node.marks))];
  switch (node.type.name) {
    case 'hard_break':
      return [mdSchema.nodes.hard_break.create({ soft: node.attrs.soft })];
    case 'image':
      return [mdSchema.nodes.image.create(filterAttrs(mdSchema.nodes.image.spec, node.attrs))];
    case 'attachment':
      return [mdSchema.nodes.attachment.create(filterAttrs(mdSchema.nodes.attachment.spec, node.attrs))];
    case 'math_inline':
      return [mdSchema.nodes.math_inline.create({ source: String(node.attrs.source ?? '') })];
    case 'wiki_embed':
      return [mdSchema.text(String(node.attrs.raw ?? ''), toMdMarks(node.marks))];
    default:
      return [];
  }
}

function toMdBlocks(node: PMNode, issues: SourceIssue[]): PMNode[] {
  const out: PMNode[] = [];
  const children = collectChildren(node);
  children.forEach((child, index) => {
    // The auto-added trailing blank line (editor-only placeholder) is skipped
    // so the source view / saved Markdown never gains an extra blank line.
    if (
      node.type.name === 'doc' &&
      index === children.length - 1 &&
      child.type.name === 'paragraph' &&
      child.childCount === 0 &&
      child.attrs.placeholder === true
    ) {
      return;
    }
    out.push(...toMdBlock(child, issues));
  });
  return out;
}

function toMdBlock(node: PMNode, issues: SourceIssue[]): PMNode[] {
  switch (node.type.name) {
    case 'paragraph':
      return [
        mdSchema.nodes.paragraph.create(
          { align: normalizeBlockAlign(node.attrs.align) },
          inlineOf(node),
        ),
      ];
    case 'heading':
      return [
        mdSchema.nodes.heading.create(
          {
            level: clampHeadingLevel(Number(node.attrs.level)),
            align: normalizeBlockAlign(node.attrs.align),
          },
          inlineOf(node),
        ),
      ];
    case 'blockquote':
      return [mdSchema.nodes.blockquote.create(null, nonEmptyMdBlocks(node, issues))];
    case 'callout':
      return [
        mdSchema.nodes.callout.create(
          { type: String(node.attrs.type ?? 'info') || 'info' },
          nonEmptyMdBlocks(node, issues),
        ),
      ];
    case 'details': {
      const children = collectChildren(node);
      const summaryNode = children.find((child) => child.type.name === 'details_summary');
      const contentNode = children.find((child) => child.type.name === 'details_content');
      return [
        mdSchema.nodes.details.create({ open: node.attrs.open === true }, [
          mdSchema.nodes.details_summary.create(
            null,
            summaryNode ? inlineOf(summaryNode) : [],
          ),
          mdSchema.nodes.details_content.create(
            null,
            contentNode ? nonEmptyMdBlocks(contentNode, issues) : [mdSchema.nodes.paragraph.create()],
          ),
        ]),
      ];
    }
    case 'details_summary':
      return [mdSchema.nodes.paragraph.create(null, inlineOf(node))];
    case 'details_content':
      return nonEmptyMdBlocks(node, issues);
    case 'bullet_list':
      return [
        mdSchema.nodes.bullet_list.create({ marker: '-' }, toMdListItems(node, issues)),
      ];
    case 'ordered_list':
      return [
        mdSchema.nodes.ordered_list.create(
          { start: Number(node.attrs.start) || 1, delimiter: '.' },
          toMdListItems(node, issues),
        ),
      ];
    case 'list_item':
      return [mdSchema.nodes.list_item.create({ parsed: true }, spacedListBlocks(node, issues))];
    case 'task_list':
      return [taskListToMd(node, issues)];
    case 'code_block':
      return [codeBlockToMd(node)];
    case 'math_block':
      return [mdSchema.nodes.math_block.create({ source: String(node.attrs.source ?? '') })];
    case 'hr':
      return [mdSchema.nodes.hr.create()];
    case 'table':
      return [mdSchema.nodes.raw_block.create({ value: tableToGfm(node) })];
    case 'html_block':
      // Carried verbatim (N54): the editor keeps raw HTML as an opaque node,
      // and the serializer writes its stored source byte-for-byte. Falling
      // through to the default branch would emit an empty paragraph and drop
      // the HTML from the source view.
      return [mdSchema.nodes.html_block.create({ value: String(node.attrs.value ?? '') })];
    default: {
      // Unknown block: keep its text rather than dropping it silently.
      issues.push({ kind: 'unknown_node', name: node.type.name, text: node.textContent });
      return [mdSchema.nodes.paragraph.create(null, textLines(node.textContent))];
    }
  }
}

function nonEmptyMdBlocks(node: PMNode, issues: SourceIssue[]): PMNode[] {
  const blocks = toMdBlocks(node, issues);
  return blocks.length > 0 ? blocks : [mdSchema.nodes.paragraph.create()];
}

function toMdListItems(node: PMNode, issues: SourceIssue[]): PMNode[] {
  const items: PMNode[] = [];
  node.forEach((item) => {
    items.push(mdSchema.nodes.list_item.create({ parsed: true }, spacedListBlocks(item, issues)));
  });
  return items;
}

/**
 * Blocks of a list item, with the source spacing the serializer needs.
 *
 * The editor schema records no spacing, so the bridge states it explicitly for
 * `md/serialize.ts` (N12): a *parsed* item's blocks are joined using their
 * `blankBefore` attribute. Every block after the first is preceded by a blank
 * line, which CommonMark needs to keep two paragraphs apart (`- first`, blank,
 * `  second`) instead of merging them into one paragraph with a soft break.
 * A nested list is the exception: it conventionally sits directly under the
 * paragraph above it (`- first`, newline, `  - nested`).
 */
function spacedListBlocks(node: PMNode, issues: SourceIssue[]): PMNode[] {
  return nonEmptyMdBlocks(node, issues).map((block, index) => {
    if (index === 0) return block;
    const nestedList =
      block.type === mdSchema.nodes.bullet_list || block.type === mdSchema.nodes.ordered_list;
    return withBlankBefore(block, !nestedList);
  });
}

/** Copy a Markdown block with an explicit `blankBefore` value. */
function withBlankBefore(block: PMNode, blankBefore: boolean): PMNode {
  return block.type.create({ ...block.attrs, blankBefore }, block.content, block.marks);
}

/**
 * A task list is written as a GFM task list: a bullet item whose first
 * paragraph starts with `[ ] ` / `[x] `. Anything after that paragraph keeps
 * its own block structure, so nested lists survive.
 */
export function taskListToMd(node: PMNode, issues: SourceIssue[]): PMNode {
  const items: PMNode[] = [];
  node.forEach((item) => {
    const checked = item.attrs.checked === true;
    const blocks = spacedListBlocks(item, issues);
    const prefix = checked ? '[x] ' : '[ ] ';
    const first = blocks[0];
    if (first.type === mdSchema.nodes.paragraph) {
      blocks[0] = mdSchema.nodes.paragraph.create(null, [
        mdSchema.text(prefix),
        ...collectChildren(first),
      ]);
    } else {
      blocks.unshift(mdSchema.nodes.paragraph.create(null, [mdSchema.text(prefix)]));
    }
    items.push(mdSchema.nodes.list_item.create({ parsed: true }, blocks));
  });
  return mdSchema.nodes.bullet_list.create({ marker: '-' }, items);
}

function codeBlockToMd(node: PMNode): PMNode {
  const text = node.textContent;
  return mdSchema.nodes.code_block.create(
    { params: String(node.attrs.params ?? ''), fence: fenceFor(text) },
    text.length > 0 ? mdSchema.text(text) : undefined,
  );
}

/**
 * The shortest backtick fence that cannot be closed by the content.
 *
 * CommonMark closes a fenced block at the first line holding a run of at least
 * as many backticks as the opening fence. Hard-coding ` ``` ` therefore splits
 * a code block whose content itself contains a ` ``` ` line into two blocks —
 * and an empty one at that. One backtick more than the longest run guarantees
 * the content can never terminate the block; three is the minimum length and
 * keeps ordinary code blocks byte-identical to the old output.
 */
function fenceFor(text: string): string {
  let longest = 0;
  let run = 0;
  for (const ch of text) {
    if (ch === '`') {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

function clampHeadingLevel(level: number): number {
  if (!Number.isFinite(level)) return 1;
  return Math.min(6, Math.max(1, Math.trunc(level)));
}

/** Paragraph/heading alignment carried between the two schemas. */
function normalizeBlockAlign(value: unknown): 'center' | 'right' | null {
  return value === 'center' || value === 'right' ? value : null;
}

function textLines(text: string): PMNode[] {
  if (text.length === 0) return [];
  return [mdSchema.text(text)];
}

/* -------------------------------------------------------------------------- */
/* Table -> GFM                                                                */
/* -------------------------------------------------------------------------- */

/** Render an editor table as a GFM pipe table (header row first). */
export function tableToGfm(table: PMNode): string {
  const rows: string[][] = [];
  const rowAttrs: Array<Array<{ align: CellAlignValue | null; valign: CellValignValue | null }>> =
    [];
  table.forEach((row) => {
    const cells: string[] = [];
    const attrs: Array<{ align: CellAlignValue | null; valign: CellValignValue | null }> = [];
    row.forEach((cell) => {
      cells.push(cellToMarkdown(cell));
      const rawAlign = cell.attrs.align;
      attrs.push({
        align: rawAlign === 'left' || rawAlign === 'center' || rawAlign === 'right' ? rawAlign : null,
        valign: cell.attrs.valign === 'top' || cell.attrs.valign === 'bottom' ? cell.attrs.valign : null,
      });
    });
    rows.push(cells);
    rowAttrs.push(attrs);
  });
  if (rows.length === 0) return '';
  const width = Math.max(1, ...rows.map((row) => row.length));
  const padded = rows.map((row) => {
    const copy = row.slice(0, width);
    while (copy.length < width) copy.push('');
    return copy;
  });
  const header = table.firstChild;
  const separators = padded[0].map((_, column) => {
    const align = header && column < header.childCount ? header.child(column).attrs.align : null;
    if (align === 'left') return ':---';
    if (align === 'right') return '---:';
    if (align === 'center') return ':---:';
    return '---';
  });
  // GFM's delimiter row can only spell one horizontal alignment per column
  // (taken from the header row). Anything a cell stores differently — and any
  // vertical alignment — is carried in the sidecar so the 9 cell alignments
  // round-trip exactly.
  const cellAligns: Array<Array<CellAlignValue | null>> = rowAttrs.map((row) =>
    Array.from({ length: width }, (_, column) => row[column]?.align ?? null),
  );
  const headerAligns = cellAligns[0] ?? [];
  const alignOverrides = cellAligns.some((row) =>
    row.some((align, column) => align !== (headerAligns[column] ?? null)),
  );
  const cellValigns: Array<Array<CellValignValue | null>> = rowAttrs.map((row) =>
    Array.from({ length: width }, (_, column) => row[column]?.valign ?? null),
  );
  const hasValign = cellValigns.some((row) => row.some((value) => value !== null));
  const lines = [
    gfmRow(padded[0]),
    gfmRow(separators),
    ...padded.slice(1).map((row) => gfmRow(row)),
  ];
  const sidecar = tableSidecarFor(
    table.attrs.colWidths,
    table.attrs.rowHeights,
    alignOverrides ? cellAligns : null,
    hasValign ? cellValigns : null,
    table.attrs.headerRow,
  );
  if (sidecar !== null) lines.push(sidecar);
  return lines.join('\n');
}

function gfmRow(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`;
}

/**
 * Serialize one cell's blocks as inline Markdown, joined with `<br>`.
 *
 * A literal `<br>` in a cell is indistinguishable from the `<br>` separator
 * this join writes, so each block's text first escapes its own `<br>` runs (see
 * {@link escapeLiteralBr}); only the join separators reach {@link escapeCell}
 * unescaped and are split back into blocks on the way in.
 */
function cellToMarkdown(cell: PMNode): string {
  const parts: string[] = [];
  cell.forEach((block) => {
    if (block.type.name === 'paragraph') {
      let inline: PMNode[] = [];
      const flush = (): void => {
        const paragraph = mdSchema.nodes.paragraph.create(null, inline);
        const doc = mdSchema.nodes.doc.create(null, [paragraph]);
        parts.push(escapeLiteralBr(serializeMarkdown(doc, { inline: true }).replace(/\n$/, '')));
        inline = [];
      };
      block.forEach((node) => {
        if (node.type.name === 'hard_break') flush();
        else inline.push(...toMdInline(node));
      });
      flush();
    } else {
      parts.push(escapeLiteralBr(block.textContent));
    }
  });
  return escapeCell(parts.join('<br>'));
}

/**
 * Character ranges of the inline code spans in an already-serialized Markdown
 * string, delimiters included.
 *
 * A code span is a run of N backticks, some content, then a matching run of
 * exactly N backticks (CommonMark). The ranges are what let the cell reader tell
 * a `<br>` that is *inside* a code span — which must survive verbatim, as code
 * text, and must not split the cell — from the cell's own `<br>` separators and
 * from a literal `<br>` in ordinary prose. An unmatched backtick run is not a
 * code span and is left as literal text.
 */
function codeSpanRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      i += 1;
      continue;
    }
    let runEnd = i;
    while (runEnd < text.length && text[runEnd] === '`') runEnd += 1;
    const runLength = runEnd - i;
    // Find the closing run of exactly the same length.
    let k = runEnd;
    let close = -1;
    while (k < text.length) {
      if (text[k] !== '`') {
        k += 1;
        continue;
      }
      let m = k;
      while (m < text.length && text[m] === '`') m += 1;
      if (m - k === runLength) {
        close = m;
        break;
      }
      k = m;
    }
    if (close === -1) {
      // No matching closer: these backticks are literal text, not a code span.
      i = runEnd;
      continue;
    }
    ranges.push([i, close]);
    i = close;
  }
  return ranges;
}

/** Whether `index` falls inside one of `ranges` (half-open `[start, end)`). */
function inRanges(index: number, ranges: ReadonlyArray<[number, number]>): boolean {
  for (const [start, end] of ranges) {
    if (index >= start && index < end) return true;
  }
  return false;
}

/**
 * Escape `<br>` sequences that are *text*, not a cell's block separator.
 *
 * A GFM table cell cannot hold a newline, so the bridge joins a cell's blocks
 * with `<br>` and splits on it again on the way back. Text that literally reads
 * `<br>` (e.g. the user typed it) would otherwise be mistaken for that
 * separator and rewritten as a hard break. Prefixing the `<` with a backslash
 * tells {@link splitCellSegments} not to split there, and `parseMarkdown` then
 * resolves `\<` back to a literal `<`, so the visible text is preserved.
 *
 * A `<br>` inside an inline code span is *already* literal: a backslash there
 * would not be removed by the inline parser (code spans do not process escapes),
 * so escaping it corrupted the code text (`a<br>b` became `a\<br>b`). Code
 * spans are therefore left untouched — see {@link codeSpanRanges}.
 *
 * The backslash count follows the same rule as {@link escapeCell}'s pipe case:
 * to keep `r` literal backslashes in front of the `<`, write an odd run of
 * `2r + 1`, which the splitter skips and the inline parser halves back to `r`.
 */
function escapeLiteralBr(value: string): string {
  const codeSpans = codeSpanRanges(value);
  return value.replace(/<br\s*\/?>/gi, (match, offset: number, whole: string) => {
    if (inRanges(offset, codeSpans)) return match;
    let backslashes = 0;
    let i = offset - 1;
    while (i >= 0 && whole[i] === '\\') {
      backslashes += 1;
      i -= 1;
    }
    return `${'\\'.repeat(backslashes + 1)}${match}`;
  });
}

/**
 * Make a cell's already-serialized inline Markdown safe for a GFM table row.
 *
 * Inside a cell the *only* character that must be escaped for the table layer
 * is an unescaped `|` (GFM splits rows before inline parsing, including inside
 * code spans). Backslashes are otherwise left alone: doubling every one rewrote
 * perfectly valid inline Markdown on each pass — `` `a\b` `` became `` `a\\b` ``,
 * and a link title `"say \"hi\""` became `"say \\"hi\\""` and stopped being a
 * link.
 *
 * A literal `\` immediately before a `|` needs care, because two layers remove
 * backslashes: the table splitter turns `\|` into `|`, then the inline parser
 * turns `\\` into one backslash (and `\|` into `|`). To leave `r` literal
 * backslashes in front of the pipe after both layers, write an odd run of
 * `2r + 1`: the splitter removes one, leaving `2r`, and the inline parser
 * halves that to `r` (`floor(2r / 2)`). For an unescaped pipe (`r = 0`) this is
 * the familiar single `\|`. {@link escapeLiteralBr} uses the same parity trick
 * for a literal `<br>`.
 *
 * Newlines separate the cell's blocks and become the `<br>` the reader splits
 * on again.
 */
function escapeCell(value: string): string {
  let out = '';
  let backslashes = 0;
  for (const ch of value.replace(/\r?\n/g, '<br>')) {
    if (ch === '\\') {
      out += ch;
      backslashes += 1;
      continue;
    }
    if (ch === '|') {
      // Emit `backslashes + 1` more so the run before the pipe is `2r + 1`.
      out += `${'\\'.repeat(backslashes + 1)}|`;
      backslashes = 0;
      continue;
    }
    backslashes = 0;
    out += ch;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Markdown -> editor                                                          */
/* -------------------------------------------------------------------------- */

/** mdSchema mark name -> editor mark name. */
const EDITOR_MARK_ALIAS: Record<string, string> = { strikethrough: 'strike' };

function toEditorMarks(marks: readonly Mark[], issues: SourceIssue[]): Mark[] {
  const out: Mark[] = [];
  for (const mark of marks) {
    const name = EDITOR_MARK_ALIAS[mark.type.name] ?? mark.type.name;
    const type = editorSchema.marks[name];
    if (!type) {
      issues.push({ kind: 'unknown_mark', name: mark.type.name, text: '' });
      continue;
    }
    out.push(type.create(filterAttrs(type.spec, mark.attrs)));
  }
  return out;
}

function toEditorInline(node: PMNode, issues: SourceIssue[]): PMNode[] {
  if (node.isText) {
    const text = node.text ?? '';
    const marks = toEditorMarks(node.marks, issues);
    return editorNodesWithWikiEmbeds(editorSchema, text, marks);
  }
  switch (node.type.name) {
    case 'hard_break':
      return [editorSchema.nodes.hard_break.create({ soft: node.attrs.soft })];
    case 'image': {
      // `parseMarkdown` (N12) already resolved CommonMark escapes in the alt
      // label, so the value is the visible text `escapeLinkText` expects.
      // Unescaping again here would consume a *literal* backslash the user
      // wrote (`a\\\[b` renders `a\[b`, not `a[b`).
      return [
        editorSchema.nodes.image.create(filterAttrs(editorSchema.nodes.image.spec, node.attrs)),
      ];
    }
    case 'attachment':
      return [
        editorSchema.nodes.attachment.create(
          filterAttrs(editorSchema.nodes.attachment.spec, node.attrs),
        ),
      ];
    case 'math_inline':
      return [
        editorSchema.nodes.math_inline.create({ source: String(node.attrs.source ?? '') }),
      ];
    default: {
      issues.push({ kind: 'unknown_node', name: node.type.name, text: node.textContent });
      return node.textContent.length > 0 ? [editorSchema.text(node.textContent)] : [];
    }
  }
}

function editorInlineOf(node: PMNode, issues: SourceIssue[]): PMNode[] {
  const out: PMNode[] = [];
  node.forEach((child) => out.push(...toEditorInline(child, issues)));
  return out;
}

function toEditorBlocks(node: PMNode, issues: SourceIssue[]): PMNode[] {
  const out: PMNode[] = [];
  const children = collectChildren(node);
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    // A GFM table followed directly by our layout sidecar comment is one
    // table document; consume both blocks together.
    if (child.type.name === 'raw_block') {
      const next = children[i + 1];
      const layout =
        next && next.type.name === 'html_block'
          ? parseTableSidecar(String(next.attrs.value ?? ''))
          : null;
      if (layout !== null) {
        const table = parseGfmTable(String(child.attrs.value ?? ''), issues, layout);
        if (table !== null) {
          out.push(table);
          i += 1;
          continue;
        }
      }
    }
    out.push(...toEditorBlock(child, issues));
  }
  return out;
}

function toEditorBlock(node: PMNode, issues: SourceIssue[]): PMNode[] {
  switch (node.type.name) {
    case 'paragraph': {
      // A single-row pipe table is still a paragraph to markdown-it (it needs a
      // body row to emit a table token), so recognise it here as well.
      const table = parseGfmTable(paragraphLines(node), issues);
      if (table) return [table];
      const paragraph = editorSchema.nodes.paragraph.create(
        { align: normalizeBlockAlign(node.attrs.align) },
        editorInlineOf(node, issues),
      );
      // One attachment / image per paragraph ("one file, one line").
      return splitIsolatedParagraph(editorSchema, paragraph);
    }
    case 'heading':
      return [
        editorSchema.nodes.heading.create(
          {
            level: clampHeadingLevel(Number(node.attrs.level)),
            align: normalizeBlockAlign(node.attrs.align),
          },
          editorInlineOf(node, issues),
        ),
      ];
    case 'blockquote':
      return [editorSchema.nodes.blockquote.create(null, nonEmptyEditorBlocks(node, issues))];
    case 'callout':
      return [
        editorSchema.nodes.callout.create(
          { type: String(node.attrs.type ?? 'info') || 'info' },
          nonEmptyEditorBlocks(node, issues),
        ),
      ];
    case 'details': {
      const children = collectChildren(node);
      const summaryNode = children.find((child) => child.type.name === 'details_summary');
      const contentNode = children.find((child) => child.type.name === 'details_content');
      return [
        editorSchema.nodes.details.create({ open: node.attrs.open === true }, [
          editorSchema.nodes.details_summary.create(
            null,
            summaryNode ? editorInlineOf(summaryNode, issues) : [],
          ),
          editorSchema.nodes.details_content.create(
            null,
            contentNode
              ? nonEmptyEditorBlocks(contentNode, issues)
              : [editorSchema.nodes.paragraph.create()],
          ),
        ]),
      ];
    }
    case 'details_summary':
      return [editorSchema.nodes.paragraph.create(null, editorInlineOf(node, issues))];
    case 'details_content':
      return nonEmptyEditorBlocks(node, issues);
    case 'bullet_list':
      return [bulletListToEditor(node, issues)];
    case 'ordered_list': {
      const items: PMNode[] = [];
      node.forEach((item) => {
        items.push(
          editorSchema.nodes.list_item.create(null, nonEmptyEditorBlocks(item, issues)),
        );
      });
      return [
        editorSchema.nodes.ordered_list.create(
          { start: Number(node.attrs.start) || 1 },
          items,
        ),
      ];
    }
    case 'list_item':
      return [editorSchema.nodes.list_item.create(null, nonEmptyEditorBlocks(node, issues))];
    case 'code_block':
      return [
        editorSchema.nodes.code_block.create(
          { params: String(node.attrs.params ?? '') },
          editorInlineCode(node),
        ),
      ];
    case 'math_block':
      return [
        editorSchema.nodes.math_block.create({ source: String(node.attrs.source ?? '') }),
      ];
    case 'hr':
      return [editorSchema.nodes.hr.create()];
    case 'raw_block': {
      const value = String(node.attrs.value ?? '');
      const table = parseGfmTable(value, issues);
      if (table) return [table];
      issues.push({ kind: 'raw_block', name: 'raw_block', text: value });
      return [paragraphOfLines(value)];
    }
    case 'html_block':
      // The editor schema carries an opaque html_block (N54), so the source
      // and the rich view hold the same raw HTML instead of degrading it to a
      // paragraph. It is not editable, but it is never lost.
      return [
        editorSchema.nodes.html_block.create({
          value: String(node.attrs.value ?? ''),
        }),
      ];
    default: {
      issues.push({ kind: 'unknown_node', name: node.type.name, text: node.textContent });
      return node.textContent.length > 0 ? [paragraphOfLines(node.textContent)] : [];
    }
  }
}

function nonEmptyEditorBlocks(node: PMNode, issues: SourceIssue[]): PMNode[] {
  const blocks = toEditorBlocks(node, issues);
  return blocks.length > 0 ? blocks : [editorSchema.nodes.paragraph.create()];
}

function editorInlineCode(node: PMNode): PMNode[] {
  const text = node.textContent;
  return text.length > 0 ? [editorSchema.text(text)] : [];
}

/**
 * A paragraph that begins with `[ ] ` / `[x] ` is a task item; when *every*
 * item of a bullet list does, the list is a task list. Mixed lists keep their
 * literal markers as ordinary bullet items.
 */
export function isTaskList(node: PMNode): boolean {
  return node.childCount > 0 && collectChildren(node).every((item) => taskPrefixOf(item) !== null);
}

export function bulletListToEditor(node: PMNode, issues: SourceIssue[]): PMNode {
  const items = collectChildren(node);
  const prefixes = items.map((item) => taskPrefixOf(item));
  const allTasks = items.length > 0 && prefixes.every((prefix) => prefix !== null);

  if (!allTasks) {
    const converted: PMNode[] = [];
    for (const item of items) {
      converted.push(editorSchema.nodes.list_item.create(null, nonEmptyEditorBlocks(item, issues)));
    }
    return editorSchema.nodes.bullet_list.create(null, converted);
  }

  const taskItems: PMNode[] = [];
  items.forEach((item, index) => {
    const prefix = prefixes[index];
    if (prefix === null) return;
    const blocks = nonEmptyEditorBlocks(item, issues);
    const first = blocks[0];
    if (first.type === editorSchema.nodes.paragraph) {
      blocks[0] = stripInlinePrefix(first, prefix.length, issues);
    }
    taskItems.push(
      editorSchema.nodes.task_item.create({ checked: prefix.checked }, blocks),
    );
  });
  return editorSchema.nodes.task_list.create(null, taskItems);
}

interface TaskPrefix {
  checked: boolean;
  /** Length of the literal `[ ] ` / `[x] ` prefix in characters. */
  length: number;
}

function taskPrefixOf(item: PMNode): TaskPrefix | null {
  const first = item.firstChild;
  if (!first || first.type.name !== 'paragraph') return null;
  const match = /^\[([ xX])\](?:\s+|$)/.exec(first.textContent);
  if (!match) return null;
  return { checked: match[1] !== ' ', length: match[0].length };
}

/** Remove a task marker from the start of a paragraph, keeping marks intact. */
function stripInlinePrefix(
  paragraph: PMNode,
  length: number,
  issues: SourceIssue[],
): PMNode {
  let remaining = length;
  const inline: PMNode[] = [];
  paragraph.forEach((child) => {
    if (remaining <= 0) {
      inline.push(...toEditorInline(child, issues));
      return;
    }
    if (child.isText) {
      const text = child.text ?? '';
      const cut = Math.min(remaining, text.length);
      remaining -= cut;
      const rest = text.slice(cut);
      if (rest.length > 0) {
        inline.push(
          ...editorNodesWithWikiEmbeds(editorSchema, rest, toEditorMarks(child.marks, issues)),
        );
      }
      return;
    }
    // A non-text atom where the marker was: stop consuming and keep it.
    remaining = 0;
    inline.push(...toEditorInline(child, issues));
  });
  return editorSchema.nodes.paragraph.create(null, inline);
}

function paragraphOfLines(text: string): PMNode {
  if (text.length === 0) return editorSchema.nodes.paragraph.create();
  // A hard break serializes as two trailing spaces, so trimming them keeps the
  // raw-block fallback a fixed point instead of accumulating spaces per pass.
  const lines = text.split(/\r?\n/).map((line) => line.replace(/[ \t]+$/, ''));
  const inline: PMNode[] = [];
  lines.forEach((line, index) => {
    if (index > 0) inline.push(editorSchema.nodes.hard_break.create());
    if (line.length > 0) inline.push(editorSchema.text(line));
  });
  return editorSchema.nodes.paragraph.create(null, inline);
}

/** Reconstruct a paragraph's source lines from text + hard breaks. */
function paragraphLines(node: PMNode): string {
  const lines: string[] = [''];
  node.forEach((child) => {
    if (child.isText) {
      const parts = (child.text ?? '').split('\n');
      lines[lines.length - 1] += parts[0];
      for (let i = 1; i < parts.length; i += 1) lines.push(parts[i]);
      return;
    }
    if (child.type.name === 'hard_break') lines.push('');
  });
  return lines.join('\n');
}

/* -------------------------------------------------------------------------- */
/* GFM table -> table nodes                                                    */
/* -------------------------------------------------------------------------- */

export function parseGfmTable(
  value: string,
  issues: SourceIssue[],
  layout: TableLayout | null = null,
): PMNode | null {
  const lines = value.split(/\r?\n/);
  while (lines.length > 0 && lines[0].trim().length === 0) lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim().length === 0) lines.pop();
  if (lines.length < 2) return null;
  if (!lines[0].includes('|')) return null;

  const header = splitGfmRow(lines[0]);
  const delimiter = splitGfmRow(lines[1]);
  if (header.length === 0 || delimiter.length !== header.length) return null;
  if (!delimiter.every((cell) => /^:?-+:?$/.test(cell))) return null;

  const rowCells = [header, ...lines.slice(2).map((line) => splitGfmRow(line))];
  const rows: PMNode[] = [];
  const alignOverrides = layout?.cellAligns ?? null;
  const valignOverrides = layout?.cellValigns ?? null;
  const headerRow = layout?.headerRow !== false;
  rowCells.forEach((cells, rowIndex) => {
    const normalized = header.map((_, column) => cells[column] ?? '');
    const alignRow = alignOverrides?.[rowIndex];
    const valignRow = valignOverrides?.[rowIndex];
    const cellNodes = normalized.map((cellText, column) => {
      const type =
        rowIndex === 0 && headerRow
          ? editorSchema.nodes.table_header
          : editorSchema.nodes.table_cell;
      const marker = delimiter[column];
      const left = marker.startsWith(':');
      const right = marker.endsWith(':');
      const delimiterAlign = left && right ? 'center' : left ? 'left' : right ? 'right' : null;
      const overrideAlign = alignRow && column < alignRow.length ? alignRow[column] : undefined;
      const align = overrideAlign !== undefined ? overrideAlign : delimiterAlign;
      const overrideValign =
        valignRow && column < valignRow.length ? valignRow[column] : undefined;
      const valign = overrideValign === 'top' || overrideValign === 'bottom' ? overrideValign : null;
      return type.create({ align, valign }, [
        editorSchema.nodes.paragraph.create(null, cellInline(cellText, issues)),
      ]);
    });
    rows.push(editorSchema.nodes.table_row.create(null, cellNodes));
  });
  return editorSchema.nodes.table.create(
    {
      colWidths: layout?.colWidths ?? null,
      rowHeights: layout?.rowHeights ?? null,
      headerRow,
    },
    rows,
  );
}

/** Split a pipe-table row, honouring `\|` escapes and trimming outer pipes. */
function splitGfmRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

/**
 * Split a cell's text on its `<br>` block separators, skipping escaped ones.
 *
 * {@link escapeLiteralBr} writes a literal `<br>` with an odd number of
 * backslashes in front of the `<`, which must stay text instead of becoming a
 * hard break; only an even run (normally none) marks a real separator.
 *
 * A `<br>` inside an inline code span is code text, never a separator: the
 * reader must not split there (a backslash escape would not render either — see
 * {@link codeSpanRanges}). This mirrors {@link escapeLiteralBr} so a literal
 * `<br>` inside code is a fixed point in both directions.
 */
function splitCellSegments(text: string): string[] {
  const matcher = /<br\s*\/?>/gi;
  const codeSpans = codeSpanRanges(text);
  const segments: string[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(text)) !== null) {
    if (inRanges(match.index, codeSpans)) continue;
    let backslashes = 0;
    let i = match.index - 1;
    while (i >= 0 && text[i] === '\\') {
      backslashes += 1;
      i -= 1;
    }
    if (backslashes % 2 === 1) continue;
    segments.push(text.slice(last, match.index));
    last = match.index + match[0].length;
  }
  segments.push(text.slice(last));
  return segments;
}

/** Parse a cell's inline Markdown; `<br>` separates the blocks we joined. */
function cellInline(text: string, issues: SourceIssue[]): PMNode[] {
  const segments = splitCellSegments(text);
  const out: PMNode[] = [];
  segments.forEach((segment, index) => {
    if (index > 0) out.push(editorSchema.nodes.hard_break.create());
    const trimmed = segment.trim();
    if (trimmed.length === 0) return;
    for (const child of parseInlineMarkdown(trimmed)) {
      out.push(...toEditorInline(child, issues));
    }
  });
  return out;
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Editor document -> Markdown source text (the source view's content).
 *
 * `originalMarkdown` is the exact text the document was parsed from, when the
 * host knows it (the production open path passes the note's stored bytes). The
 * source view then shows those bytes instead of the canonical spelling, so
 * viewing the source cannot normalise the note: an untouched exit returns the
 * same document and no save is needed (N73). When omitted, the text registered
 * by {@link sourceMarkdownToEditorDoc} is used.
 */
export function editorDocToSourceMarkdown(
  doc: PMNode,
  originalMarkdown?: string,
): MarkdownResult {
  const issues: SourceIssue[] = [];
  const blocks = toMdBlocks(doc, issues);
  const mdDoc = mdSchema.nodes.doc.create(
    null,
    blocks.length > 0 ? blocks : [mdSchema.nodes.paragraph.create()],
  );
  const markdown = serializeMarkdown(mdDoc);

  // Defence in depth: the shared N12 serializer is the single writer of
  // Markdown, but it cannot express every editor construct (see the list-item
  // and image-alt notes above). Keep the original spelling instead of letting a
  // switch rewrite the note, and report the case so the UI can say so.
  //
  // Two independent tests decide "this note is lossy":
  //
  // * `originalFaithful` — the original text describes the current rich document.
  // * `canonicalFaithful` — the serializer's own spelling re-parses to the same
  //   document. This is false for e.g. an escaped `\*` that the serializer
  //   drops, which would become live emphasis on the next parse.
  //
  // Either being false means the byte spelling and the rich document do not
  // correspond one-to-one, so the caller gets a `lossy_roundtrip` issue and the
  // original text is returned. When both hold, the spelling only differs in
  // non-semantic normalisations (list markers or blank lines) and the original bytes are still returned so they stay untouched.
  const original = originalMarkdown ?? sourceByDoc.get(doc);
  if (original !== undefined) {
    // The editor-only trailing placeholder paragraph is not part of the
    // Markdown document, so faithfulness compares the comparable document.
    const comparable = stripTrailingPlaceholder(doc);
    const canonicalFaithful = sameDocument(comparable, markdown);
    const originalFaithful =
      original === markdown
        ? canonicalFaithful
        : sourceMarkdownToEditorDoc(original).doc.eq(comparable);
    if (!originalFaithful || !canonicalFaithful) {
      issues.push({ kind: 'lossy_roundtrip', name: '部分结构', text: markdown });
    }
    return { markdown: original, issues };
  }
  // No original spelling is known (N88): the document came from a rich-text
  // edit or was built by a caller that never parsed Markdown. The text above is
  // the serializer's canonical spelling, so neither "what is shown is what is
  // stored" nor "an exit round-trip keeps the document unchanged" can be
  // guaranteed. Report it so the source view can warn instead of silently
  // showing a possibly normalised body.
  issues.push({ kind: 'missing_original', name: '原始内容', text: markdown });
  return { markdown, issues };
}

function sameDocument(doc: PMNode, markdown: string): boolean {
  return sourceMarkdownToEditorDoc(markdown).doc.eq(doc);
}

/** Markdown source text -> editor document (the document to write back). */
export function sourceMarkdownToEditorDoc(markdown: string): EditorDocResult {
  const issues: SourceIssue[] = [];
  const blocks = toEditorBlocks(parseMarkdown(markdown), issues);
  const doc = editorSchema.nodes.doc.create(
    null,
    blocks.length > 0 ? blocks : [editorSchema.nodes.paragraph.create()],
  );
  sourceByDoc.set(doc, markdown);
  return { doc, issues };
}

/**
 * Serialize either document flavour: a Markdown-schema document is written
 * directly, an editor document goes through the bridge above
 * (`originalMarkdown` is the exact source text the host already knows).
 */
export function docToSourceMarkdown(
  doc: PMNode,
  originalMarkdown?: string,
): MarkdownResult {
  if (doc.type.schema === mdSchema) {
    return { markdown: serializeMarkdown(doc), issues: [] };
  }
  return editorDocToSourceMarkdown(doc, originalMarkdown);
}
