/**
 * Markdown -> ProseMirror document parser for Z-Notes (node N12).
 *
 * Module boundary: this module (and ./serialize) is intentionally NOT imported
 * by the first-paint bundle. It must only be imported lazily when a note is
 * opened. Importing it has no side effects beyond building an immutable schema
 * and a reusable markdown-it instance.
 *
 * Parsing strategy
 * ----------------
 * `markdown-it` tokenises the whole document. A block-level converter walks the
 * flat token stream (using the open/close nesting and `token.map` source
 * offsets) and builds ProseMirror nodes for the constructs the schema models.
 * Anything the schema cannot faithfully model (GFM tables and any future block
 * extension) is captured byte-for-byte as a `raw_block` node so the serializer
 * can reproduce the original source exactly.
 *
 * Two extra fidelity measures keep the round-trip byte-exact:
 *  - `blankBefore` is recorded on every block from the source line map so the
 *    serializer restores the exact number of blank lines between siblings
 *    (including inside block quotes).
 *  - footnote definitions (`[^id]: ...`) are masked out before markdown-it runs
 *    and re-attached as `raw_block` nodes, because markdown-it otherwise
 *    misreads a space-less definition body as a link-reference definition and
 *    silently rewrites inline `[^id]` references into links. The mask follows
 *    the real definition extent: indented lines and lazy paragraph continuation
 *    lines belong to the definition, a blank line ends the lazy part, and an
 *    adjacent definition starts its own block. A `[^id]:` line inside a fenced
 *    code block, indented code block or HTML block is not a definition at all;
 *    those ranges are taken from markdown-it's own `token.map`, never from a
 *    line scanner of our own. Definitions are restored by their source line, so
 *    a body line spelling the same placeholder is left alone.
 *
 * Attachment references (N48) use plain CommonMark: an image (`![alt](href)`)
 * stays an `image` node, and a titled link whose label is its own file name
 * becomes an `attachment` node (see `./attachment-markdown`). The instance is
 * configured to keep destinations verbatim so CJK / spaced hrefs round-trip.
 */
import MarkdownIt, { type Token } from 'markdown-it';
import texmath from 'markdown-it-texmath';
import { Schema, type Mark, type Node as PMNode, type NodeSpec, type MarkSpec } from 'prosemirror-model';

import { isAttachmentHref, mimeFromTitle, stripWidthRef, unescapeLinkText } from './attachment-markdown';
import { parseBlockAlignSidecar } from '../blockAlign';

/* -------------------------------------------------------------------------- */
/* Minimal, reusable ProseMirror schema                                        */
/* -------------------------------------------------------------------------- */

/**
 * Every block records whether a blank line preceded it in the source. The
 * default is `true` so blocks authored programmatically (e.g. by the N13 editor)
 * are separated by the conventional blank line; the parser always overrides it
 * with the value observed in the source.
 */
const blankBefore = { default: true } as const;

const nodes: Record<string, NodeSpec> = {
  // `eol` records the source line-ending policy so a save restores CRLF/LF
  // exactly as the note was opened (see the round-trip contract).
  doc: { attrs: { eol: { default: '\n' } }, content: 'block+' },

  paragraph: {
    attrs: { blankBefore, align: { default: null } },
    content: 'inline*',
    group: 'block',
  },

  heading: {
    attrs: { level: { default: 1 }, blankBefore, align: { default: null } },
    content: 'inline*',
    group: 'block',
    defining: true,
  },

  text: { group: 'inline' },

  /**
   * `soft` marks a line break that is spelled as a plain newline rather than
   * two trailing spaces. Degraded blocks use it so their fallback paragraph
   * does not gain whitespace on every save; source hard breaks keep the
   * two-space spelling (`soft: false`).
   */
  hard_break: {
    attrs: { soft: { default: false } },
    inline: true,
    group: 'inline',
    selectable: false,
  },

  blockquote: { attrs: { blankBefore }, content: 'block+', group: 'block', defining: true },

  /**
   * Docmost callout container (`:::info … :::`): a block container with a
   * callout type. The type is kept verbatim (including unknown/custom tokens)
   * so a save writes the same Docmost markdown back; the editor maps it onto
   * a visual style and icon.
   */
  callout: {
    attrs: { type: { default: 'info' }, blankBefore },
    content: 'block+',
    group: 'block',
    defining: true,
  },

  /**
   * Docmost toggle/details block:
   * `<details markdown="1"><summary>…</summary>body</details>`.
   * `details_summary` holds inline markdown and `details_content` holds the
   * block body; the optional `open` attribute is preserved in Markdown.
   */
  details: {
    attrs: { open: { default: false }, blankBefore },
    content: 'details_summary details_content',
    group: 'block',
    defining: true,
  },

  details_summary: {
    content: 'inline*',
    defining: true,
  },

  details_content: {
    content: 'block+',
    defining: true,
  },

  bullet_list: {
    attrs: { marker: { default: '-' }, blankBefore },
    content: 'list_item+',
    group: 'block',
  },

  ordered_list: {
    attrs: { start: { default: 1 }, delimiter: { default: '.' }, blankBefore },
    content: 'list_item+',
    group: 'block',
  },

  /**
   * `parsed` marks an item that came from Markdown (as opposed to one built by
   * the source-mode bridge). Only a parsed item carries meaningful
   * `blankBefore` values on its blocks; a programmatic item leaves the
   * schema default (`true`) in place, which the serializer must not read as
   * "insert a blank line here" — see `serializeListItem`.
   */
  list_item: {
    attrs: { parsed: { default: false } },
    content: 'paragraph block*',
    group: 'block',
    defining: true,
  },

  code_block: {
    attrs: { params: { default: '' }, fence: { default: '```' }, blankBefore },
    content: 'text*',
    marks: '',
    group: 'block',
    code: true,
    defining: true,
  },

  hr: { attrs: { blankBefore }, group: 'block' },

  image: {
    inline: true,
    attrs: { src: {}, alt: { default: '' }, title: { default: null } },
    group: 'inline',
    draggable: true,
  },

  /**
   * A non-image attachment reference (`[file.pdf](assets/file.pdf "mime")`).
   *
   * An atom so it survives as one unit; `href` is the stored note-relative
   * path and `mime` is what the link's title slot carried when that was a
   * MIME type. A title that is not a MIME type is a caption and is kept in
   * `caption`, so `[report.pdf](assets/report.pdf "Weekly report")` survives
   * a save instead of silently losing its label. `size` is never stored in
   * Markdown, so it defaults to `null` and the card shows the MIME kind
   * instead.
   */
  attachment: {
    inline: true,
    group: 'inline',
    atom: true,
    draggable: true,
    attrs: {
      href: { default: '' },
      filename: { default: '' },
      mime: { default: '' },
      caption: { default: '' },
      size: { default: null },
    },
  },

  /** Docmost inline LaTeX math (`$...$`). Stored as an atom with its source. */
  math_inline: {
    inline: true,
    group: 'inline',
    atom: true,
    attrs: { source: { default: '' } },
  },

  /** Docmost display LaTeX math (`$$
...
$$`). */
  math_block: {
    attrs: { source: { default: '' }, blankBefore },
    group: 'block',
    atom: true,
  },

  /** Raw HTML block captured verbatim from markdown-it `html_block`. */
  html_block: { attrs: { value: { default: '' }, blankBefore }, group: 'block', atom: true },

  /** Any other block the schema does not model; preserved byte-for-byte. */
  raw_block: { attrs: { value: { default: '' }, blankBefore }, group: 'block', atom: true },
};

const marks: Record<string, MarkSpec> = {
  strong: {},
  em: {},
  strikethrough: {},
  code: { code: true },
  link: { attrs: { href: {}, title: { default: null } }, inclusive: false },
};

/** Shared schema consumed by the parser/serializer and reusable by N13. */
export const mdSchema = new Schema({ nodes, marks });

/* -------------------------------------------------------------------------- */
/* markdown-it instance                                                        */
/* -------------------------------------------------------------------------- */

const md = new MarkdownIt({
  html: true,
  linkify: false,
  typographer: false,
});

// A line typed after a paragraph must never re-format that previous line. The
// setext-heading rule would turn `text` into an H1/H2 as soon as the following
// line is `===` or `---`; disabling it keeps `text` a paragraph and turns a
// following `---` into a standalone horizontal rule (ATX `#` headings are
// unaffected, and the editor only ever writes ATX headings).
md.block.ruler.disable('lheading');

// Keep destinations exactly as written. markdown-it's default normalizer
// percent-encodes them, which would rewrite every CJK / spaced attachment
// href (`assets/图 1.pdf` -> `assets/%E5%9B%BE%201.pdf`) and break the
// byte-for-byte round-trip. With an identity normalizer the stored href (which
// is already a relative path) survives verbatim, and `attachment-markdown.ts`
// only has to escape what the parser cannot read back otherwise.
md.normalizeLink = (url: string): string => url;
md.normalizeLinkText = (text: string): string => text;

/**
 * LaTeX math syntax is tokenized by the open-source `markdown-it-texmath`
 * package (MIT, goessner/markdown-it-texmath) in its `dollars` mode, whose
 * pandoc-style grammar matches Docmost's `$...$` inline and `$$...$$` block
 * spelling. We register its own tokenizer rules on this markdown-it instance
 * instead of calling `md.use(...)`: that lets the block rule also terminate a
 * running paragraph, so a `$$` block placed directly after a paragraph line
 * starts its own block without altering the previous line. No math grammar is
 * implemented here; only the token -> mdSchema conversion below is ours.
 */
const texmathDollars = texmath.rules.dollars;
for (const rule of texmathDollars.inline) {
  md.inline.ruler.before('escape', rule.name, texmath.inline(rule));
}
for (const rule of texmathDollars.block) {
  md.block.ruler.before('fence', rule.name, texmath.block(rule), {
    alt: ['paragraph', 'reference', 'blockquote', 'list'],
  });
}

/* -------------------------------------------------------------------------- */
/* Token helpers                                                               */
/* -------------------------------------------------------------------------- */

function getAttr(token: Token, name: string): string | null {
  if (!token.attrs) return null;
  for (const [key, value] of token.attrs) {
    if (key === name) return value === null || value === undefined ? null : String(value);
  }
  return null;
}

/** Index of the matching close token for the open token at `openIndex`. */
function findClosing(tokens: Token[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const nesting = tokens[i].nesting;
    if (nesting === 1) depth += 1;
    else if (nesting === -1) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

/* -------------------------------------------------------------------------- */
/* Footnote-definition masking                                                */
/* -------------------------------------------------------------------------- */

/**
 * Replace footnote definitions — including their continuation lines — with
 * inert placeholder blocks so markdown-it cannot consume them as
 * link-reference definitions. Returns the masked source lines plus a marker ->
 * original text map. Line count is preserved so every token `map` still points
 * at the real source lines.
 *
 * Definition extent follows CommonMark's block rules:
 *
 *  - a line indented by four spaces or a tab is definition content (the same
 *    rule as a list item's content), even after a blank line;
 *  - a non-indented line that neither starts a new block nor is another
 *    definition is a *lazy* paragraph continuation and stays part of the
 *    definition (`[^1]: first\ncontinuation`);
 *  - a blank line ends the lazy continuation; only indented content after it
 *    is still the definition, anything else starts the next block;
 *  - a following definition (`[^1]: one` directly above `[^2]: two`) ends the
 *    current one, so adjacent definitions become independent raw blocks.
 *
 * Definitions are not only at the document's left edge: a definition may sit
 * inside a list item, where its line is indented by the item's content column
 * (two spaces for `- item`, three for `1. item`, four for a nested item). Such a
 * line is a *block-leading* definition and markdown-it still eats it as a
 * link-reference definition, so it is masked too. The one trap is the item's own
 * body text: `- item` followed directly by `  [^1]: def` (no blank line) is a
 * lazy paragraph continuation, not a definition — masking it would split the
 * item. To tell the two apart the line must begin a paragraph block within its
 * item (or directly follow another definition); that position is read from
 * markdown-it's own parse with the `reference` rule disabled, never guessed.
 *
 * The whole definition is masked as one unit because leaving its continuation
 * lines behind would either leak them into the surrounding paragraph or let
 * markdown-it re-read the body as a different block. They become empty lines,
 * which markdown-it ignores.
 *
 * The placeholder is an HTML comment: an HTML block can interrupt a paragraph
 * (so a definition directly under a paragraph line still becomes its own
 * token), consecutive comments are separate blocks (so adjacent definitions do
 * not merge), and a stray placeholder would render as nothing rather than as
 * visible text. A masked list-nested definition keeps the source line's
 * indentation in front of the comment, so the block stays inside its list item.
 */
const FOOTNOTE_DEFINITION = /^( *)\[\^[^\]]+\]:/;
const FOOTNOTE_CONTINUATION = /^(?: {4}|\t)/;

/**
 * A line CommonMark reads as the start of a new block, so a lazy continuation
 * ends there: ATX heading, fenced code, blockquote, list item, thematic break,
 * setext underline, HTML block, or a link-reference definition (footnote
 * definitions are matched separately and checked first).
 */
const NEW_BLOCK_START =
  /^(?: {0,3}(?:#{1,6}(?:[ \t]|$)|[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|>|`{3,}|~{3,}|<|\[[^\]]+\]:|([-*_])(?:[ \t]*\1){2,}[ \t]*$|(?:=+|-+)[ \t]*$))/;

function startsNewBlock(line: string): boolean {
  return NEW_BLOCK_START.test(line);
}

/**
 * Lines occupied by fenced code, indented code and HTML blocks, taken from the
 * real parser instead of a hand-written line scanner.
 *
 * A `[^id]:` line inside one of these ranges is not a definition start, and an
 * unindented line inside one is never a lazy continuation. The ranges come from
 * `token.map` of the *unmasked* source, so container-aware fences (a list item's
 * unclosed fence ends with its item, not with the document), indented code,
 * every HTML block type, and an inline `<!--` that is only paragraph text are
 * all classified exactly as markdown-it classifies them. The unmasked parse is
 * used for its block maps only; footnote definitions are ordinary paragraphs or
 * link-reference definitions there, which does not change the lines they cover.
 */
function protectedTokenLines(lines: string[]): boolean[] {
  const protectedAt = new Array<boolean>(lines.length).fill(false);
  for (const token of md.parse(lines.join('\n'), {})) {
    if (!token.map) continue;
    if (token.type !== 'fence' && token.type !== 'code_block' && token.type !== 'html_block') {
      continue;
    }
    for (let i = token.map[0]; i < token.map[1] && i < lines.length; i += 1) {
      protectedAt[i] = true;
    }
  }
  return protectedAt;
}

/** Number of leading spaces on `line`. */
function leadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === ' ') n += 1;
  return n;
}

/** Remove up to `count` leading spaces from `line` (a blank line becomes empty). */
function stripIndent(line: string, count: number): string {
  return line.slice(Math.min(leadingSpaces(line), count));
}

/**
 * Block structure the footnote mask needs, taken from markdown-it with its
 * `reference` block rule disabled so that a `[^id]: …` line stays an ordinary
 * paragraph instead of being silently consumed as a link-reference definition.
 * Two facts are recorded per line:
 *
 *  - `paragraphStartAt`: the line begins a paragraph block. A definition is only
 *    real at such a line; a `[^id]:` line inside a paragraph (an item's body
 *    text, e.g. `- item` followed directly by `  [^1]: def`) is a lazy
 *    continuation and must *not* be masked.
 *  - `contentIndentAt`: the column a list item's content starts at (the item's
 *    marker plus the space after it). The mask strips exactly this many leading
 *    spaces when it stores the definition, so the list-item serializer's own
 *    re-indentation restores the original bytes — including a definition
 *    indented deeper than the item's content column.
 */
interface BlockStructure {
  paragraphStartAt: boolean[];
  contentIndentAt: number[];
}

const mdNoReference = new MarkdownIt({ html: true, linkify: false, typographer: false });
mdNoReference.normalizeLink = (url: string): string => url;
mdNoReference.normalizeLinkText = (text: string): string => text;
mdNoReference.block.ruler.disable('reference', true);

function blockStructure(lines: string[]): BlockStructure {
  const paragraphStartAt = new Array<boolean>(lines.length).fill(false);
  const contentIndentAt = new Array<number>(lines.length).fill(0);
  for (const token of mdNoReference.parse(lines.join('\n'), {})) {
    if (!token.map) continue;
    if (token.type === 'paragraph_open') {
      paragraphStartAt[token.map[0]] = true;
    } else if (token.type === 'list_item_open') {
      const first = lines[token.map[0]] ?? '';
      // `list_item_open.markup` is only the ordered delimiter (`.` / `)`), so it
      // cannot be used to measure the marker; read the first source line and let
      // the marker itself (`-`, `+`, `*` or digits + delimiter) set the width.
      const marker = /^( *)([-+*]|\d{1,9}[.)])( +)/.exec(first);
      const indent = marker
        ? marker[1].length + marker[2].length + marker[3].length
        : leadingSpaces(first) + 2;
      for (let i = token.map[0]; i < token.map[1] && i < lines.length; i += 1) {
        contentIndentAt[i] = Math.max(contentIndentAt[i], indent);
      }
    }
  }
  return { paragraphStartAt, contentIndentAt };
}

/**
 * Exclusive end line of the definition starting at `start`.
 *
 * `contentIndent` is the list item content column the definition sits at (0 when
 * it is top-level). Lines are compared after that indent is stripped, so the
 * CommonMark rules ("four spaces beyond the content column is indented body", "a
 * nested list / heading / fence ends the lazy part") apply uniformly to a
 * top-level definition and to one nested in a list item.
 */
function footnoteDefinitionEnd(
  lines: string[],
  start: number,
  protectedAt: boolean[],
  contentIndent: number,
): number {
  let end = start + 1;
  let i = start + 1;
  while (i < lines.length) {
    const line = lines[i];
    const blank = line.trim() === '';
    // A non-blank line dedented past the item's content column has left the list
    // item, so the definition ends there (top-level: `contentIndent` is 0 and
    // this never triggers).
    if (!blank && leadingSpaces(line) < contentIndent) break;
    const rel = stripIndent(line, contentIndent);
    if (FOOTNOTE_CONTINUATION.test(rel)) {
      // Indented content is the definition body even when the unmasked parse
      // turned it into a standalone indented code block: that block exists only
      // because the definition line above it was not masked yet, so it is not an
      // independent protected range.
      i += 1;
      end = i;
      continue;
    }
    // A blank line is checked before protection: an indented-code `token.map`
    // spans the blank lines *inside* it ("indented line, blank, indented line"
    // is one code_block), so that blank belongs to the definition body and must
    // not be mistaken for fenced/HTML content that ends it.
    if (blank) {
      let next = i + 1;
      while (next < lines.length && lines[next].trim() === '') {
        next += 1;
      }
      if (next < lines.length && FOOTNOTE_CONTINUATION.test(lines[next])) {
        i = next;
        end = next;
        continue;
      }
      break;
    }
    // Any other line inside a protected range is fenced/indented code or HTML
    // block content, so it starts a new block rather than continuing the body.
    if (protectedAt[i]) break;
    if (FOOTNOTE_DEFINITION.test(rel) || startsNewBlock(rel)) break;
    // Lazy paragraph continuation: belongs to the definition body.
    i += 1;
    end = i;
  }
  return end;
}

/**
 * Mask every definition, keyed by its starting source line.
 *
 * The key is the line number, not the placeholder text: a body line that
 * happens to spell `<!--ZNOTESFOOTDEF0Z-->` is an ordinary HTML comment of its
 * own and must be written back untouched, while only the line the mask
 * actually replaced is restored to the definition.
 */
function maskFootnoteDefinitions(lines: string[]): {
  lines: string[];
  rawByLine: Map<number, string>;
  /** Exclusive end line of each masked definition, keyed by its start line. */
  endByLine: Map<number, number>;
} {
  const rawByLine = new Map<number, string>();
  const endByLine = new Map<number, number>();
  // The protected ranges cost a second parse, so skip it entirely when no line
  // even looks like a definition (the overwhelmingly common case).
  if (!lines.some((line) => FOOTNOTE_DEFINITION.test(line))) {
    return { lines, rawByLine, endByLine };
  }
  const out = lines.slice();
  const protectedAt = protectedTokenLines(lines);
  const { paragraphStartAt, contentIndentAt } = blockStructure(lines);
  for (let start = 0; start < lines.length; start += 1) {
    if (protectedAt[start]) continue;
    const match = FOOTNOTE_DEFINITION.exec(lines[start]);
    if (!match) continue;
    const baseIndent = match[1].length;
    const contentIndent = contentIndentAt[start];
    if (baseIndent > 0) {
      // An indented definition is only real at the start of a paragraph block in
      // its item, or directly below another definition (adjacent definitions).
      // Otherwise the line is the item's body text (`- item` then `  [^1]: def`)
      // or a prose continuation, and masking it would split the item.
      const previousIsDefinition =
        start > 0 && FOOTNOTE_DEFINITION.test(lines[start - 1]);
      if (!paragraphStartAt[start] && !previousIsDefinition) continue;
    }
    const end = footnoteDefinitionEnd(lines, start, protectedAt, contentIndent);
    const marker = `<!--ZNOTESFOOTDEF${rawByLine.size}Z-->`;
    // Store the definition with the item's content column removed on every line,
    // so the list-item serializer's own indent (its marker width + one space)
    // puts it back exactly where it was — including extra indentation beyond the
    // content column. For a top-level definition the strip amount is 0 and the
    // bytes are stored verbatim.
    rawByLine.set(
      start,
      lines
        .slice(start, end)
        .map((line) => stripIndent(line, contentIndent))
        .join('\n'),
    );
    // 记录定义实际占用的源码行范围：占位符 token 的 map 只有第一行，后续续行被
    // 抹成了空行，计算顶层块之间的空行数时必须把整个定义算进块内。
    endByLine.set(start, end);
    // Keep the original indentation in front of the placeholder so the block
    // stays inside its list item instead of being lifted to the document root.
    out[start] = `${' '.repeat(baseIndent)}${marker}`;
    for (let i = start + 1; i < end; i += 1) out[i] = '';
    start = end - 1;
  }
  return { lines: out, rawByLine, endByLine };
}

/* -------------------------------------------------------------------------- */
/* Docmost special blocks (callouts + toggle/details)                          */
/* -------------------------------------------------------------------------- */

/**
 * A Docmost block captured before markdown-it runs. Both formats are block
 * containers whose bodies contain ordinary Markdown and may nest each other,
 * so the mask records the raw type/summary/body text and lets `buildBlocks`
 * parse the body recursively with a fresh `parseMarkdown` call.
 *
 * Display math (`$$...$$`) is *not* masked here: `markdown-it-texmath` owns
 * that syntax. The scanner below only needs to recognise a math block's extent
 * (a fence-like skip) so a `:::` or `<details>` line *inside* a formula is
 * never mistaken for a Docmost container.
 */
type MaskedSpecialBlock =
  | { kind: 'callout'; type: string; body: string }
  | { kind: 'details'; open: boolean; summary: string; body: string };

/**
 * Last line of a display-math block starting at `start`, or -1 when the line
 * does not open one (or it is never closed). Used only to skip over math
 * while scanning for Docmost containers; the formula grammar itself is
 * `markdown-it-texmath`'s.
 */
function mathBlockEndAt(lines: string[], start: number): number {
  const open = /^( {0,3})\$\$(?!\$)(.*)$/.exec(lines[start] ?? '');
  if (!open) return -1;
  const rest = open[2];
  const single = /^(.*?)\$\$[ \t]*$/.exec(rest);
  if (single && single[1].trim() !== '') return start;
  if (single !== null) {
    // A bare `$$` line opens a block; wait for a closing one below.
  }
  for (let j = start + 1; j < lines.length; j += 1) {
    if (/^(.*?)\$\$[ \t]*$/.test(lines[j])) return j;
  }
  return -1;
}

interface SpecialBlockMask {
  lines: string[];
  byLine: Map<number, MaskedSpecialBlock>;
  /** Exclusive source-line end of each masked special block. */
  endByLine: Map<number, number>;
}

interface FenceState {
  char: '`' | '~';
  length: number;
}

function fenceOpenAt(line: string): FenceState | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  return { char: match[1][0] as '`' | '~', length: match[1].length };
}

function closesFence(line: string, fence: FenceState): boolean {
  const marker = fence.char === '`' ? '`' : '~';
  return new RegExp(`^ {0,3}${marker}{${fence.length},}[ \\t]*$`).test(line);
}

function trimOuterBlankLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start += 1;
  while (end > start && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(start, end);
}

interface CalloutOpen {
  indent: string;
  type: string;
  rest: string;
}

function calloutOpenAt(line: string): CalloutOpen | null {
  const match = /^( {0,3}):::([A-Za-z0-9][A-Za-z0-9_-]*)(?:[ \t]+(.*))?$/.exec(line);
  if (!match) return null;
  return { indent: match[1], type: match[2], rest: (match[3] ?? '').trimEnd() };
}

function isCalloutClose(line: string): boolean {
  return /^ {0,3}:::[ \t]*$/.test(line);
}

function detailsOpenAt(line: string): { indent: string; open: boolean } | null {
  const match = /^( {0,3})<details(?:\s[^>]*)?>[ \t]*$/i.exec(line);
  if (!match) return null;
  return {
    indent: match[1],
    open: /(?:^|\s)open(?=[\s=>]|$)/i.test(match[0]),
  };
}

/**
 * Mask Docmost callout/toggle blocks as inert HTML comments so markdown-it
 * does not split their raw syntax across paragraphs/html blocks. Line count is
 * preserved exactly, so every token map and the existing footnote mask keep
 * pointing at the right source lines. Fenced code is tracked so `:::info` or
 * `<details>` inside a code block is never mistaken for a container.
 */
function maskSpecialBlocks(lines: string[]): SpecialBlockMask {
  const out = lines.slice();
  const byLine = new Map<number, MaskedSpecialBlock>();
  const endByLine = new Map<number, number>();
  let fence: FenceState | null = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (fence) {
      if (closesFence(line, fence)) fence = null;
      i += 1;
      continue;
    }
    const openedFence = fenceOpenAt(line);
    if (openedFence) {
      fence = openedFence;
      i += 1;
      continue;
    }

    // Skip display math while scanning (markdown-it-texmath tokenizes it): a
    // `:::`/`<details>` line inside a formula is not a Docmost container.
    const mathEnd = mathBlockEndAt(lines, i);
    if (mathEnd !== -1) {
      i = mathEnd + 1;
      continue;
    }

    const callout = calloutOpenAt(line);
    if (callout) {
      const inlineClose = /^(.*?)[ \t]*:::[ \t]*$/.exec(callout.rest);
      if (inlineClose) {
        const body = inlineClose[1].trim();
        byLine.set(i, { kind: 'callout', type: callout.type, body });
        endByLine.set(i, i + 1);
        out[i] = `${callout.indent}<!--ZNOTESSPECIAL${byLine.size - 1}Z-->`;
        i += 1;
        continue;
      }

      let localFence: FenceState | null = null;
      let depth = 1;
      let end = -1;
      const bodyLines: string[] = [];
      if (callout.rest.length > 0) bodyLines.push(callout.rest);
      for (let j = i + 1; j < lines.length; j += 1) {
        const inner = lines[j];
        if (localFence) {
          bodyLines.push(inner);
          if (closesFence(inner, localFence)) localFence = null;
          continue;
        }
        const innerFence = fenceOpenAt(inner);
        if (innerFence) {
          localFence = innerFence;
          bodyLines.push(inner);
          continue;
        }
        const innerMathEnd = mathBlockEndAt(lines, j);
        if (innerMathEnd !== -1) {
          for (let k = j; k <= innerMathEnd; k += 1) bodyLines.push(lines[k]);
          j = innerMathEnd;
          continue;
        }
        if (isCalloutClose(inner)) {
          depth -= 1;
          if (depth === 0) {
            end = j;
            break;
          }
          bodyLines.push(inner);
          continue;
        }
        const nested = calloutOpenAt(inner);
        if (nested) {
          if (!/^(.*?)[ \t]*:::[ \t]*$/.test(nested.rest)) depth += 1;
          bodyLines.push(inner);
          continue;
        }
        bodyLines.push(inner);
      }
      if (end !== -1) {
        byLine.set(i, {
          kind: 'callout',
          type: callout.type,
          body: trimOuterBlankLines(bodyLines).join('\n'),
        });
        endByLine.set(i, end + 1);
        out[i] = `${callout.indent}<!--ZNOTESSPECIAL${byLine.size - 1}Z-->`;
        for (let k = i + 1; k <= end; k += 1) out[k] = '';
        i = end + 1;
        continue;
      }
      // Unclosed `:::info` line: leave it to markdown-it like ordinary text.
      i += 1;
      continue;
    }

    const details = detailsOpenAt(line);
    if (details) {
      let localFence: FenceState | null = null;
      let depth = 1;
      let end = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        const inner = lines[j];
        if (localFence) {
          if (closesFence(inner, localFence)) localFence = null;
          continue;
        }
        const innerFence = fenceOpenAt(inner);
        if (innerFence) {
          localFence = innerFence;
          continue;
        }
        const innerMathEnd = mathBlockEndAt(lines, j);
        if (innerMathEnd !== -1) {
          j = innerMathEnd;
          continue;
        }
        const opens = (inner.match(/<details(?:\s[^>]*)?>/gi) ?? []).length;
        const closes = (inner.match(/<\/details\s*>/gi) ?? []).length;
        depth += opens - closes;
        if (depth <= 0) {
          end = j;
          break;
        }
      }
      if (end !== -1) {
        const innerText = lines.slice(i + 1, end).join('\n');
        const summaryMatch = /<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary\s*>/i.exec(innerText);
        const summary = summaryMatch ? summaryMatch[1].trim() : '';
        const bodyText = summaryMatch
          ? innerText.slice(0, summaryMatch.index) +
            innerText.slice(summaryMatch.index + summaryMatch[0].length)
          : innerText;
        byLine.set(i, {
          kind: 'details',
          open: details.open,
          summary,
          body: trimOuterBlankLines(bodyText.split('\n')).join('\n'),
        });
        endByLine.set(i, end + 1);
        out[i] = `${details.indent}<!--ZNOTESSPECIAL${byLine.size - 1}Z-->`;
        for (let k = i + 1; k <= end; k += 1) out[k] = '';
        i = end + 1;
        continue;
      }
    }
    i += 1;
  }

  return { lines: out, byLine, endByLine };
}

/** Parse a special block body with the full Markdown pipeline. */
function parseMarkdownBody(source: string): PMNode[] {
  if (source.trim() === '') return [mdSchema.nodes.paragraph.create()];
  const doc = parseMarkdown(source);
  const out: PMNode[] = [];
  doc.forEach((child) => out.push(child));
  return out.length > 0 ? out : [mdSchema.nodes.paragraph.create()];
}

function specialBlockNode(block: MaskedSpecialBlock, blankBefore: boolean): PMNode {
  if (block.kind === 'callout') {
    return mdSchema.nodes.callout.create(
      { type: block.type, blankBefore },
      parseMarkdownBody(block.body),
    );
  }
  const summaryContent =
    block.summary.length > 0 ? parseInlineMarkdown(block.summary) : [];
  return mdSchema.nodes.details.create({ open: block.open, blankBefore }, [
    mdSchema.nodes.details_summary.create(null, summaryContent),
    mdSchema.nodes.details_content.create(null, parseMarkdownBody(block.body)),
  ]);
}

/* -------------------------------------------------------------------------- */
/* Inline conversion                                                           */
/* -------------------------------------------------------------------------- */

function markFor(name: string, attrs?: Record<string, unknown>): Mark {
  return mdSchema.marks[name].create(attrs ?? null);
}

function sameMarks(a: readonly Mark[], b: readonly Mark[]): boolean {
  if (a.length !== b.length) return false;
  return b.every((m) => a.some((x) => x.eq(m)));
}

function appendText(out: PMNode[], text: string, active: Mark[]): void {
  if (text.length === 0) return;
  const last = out[out.length - 1];
  if (last && last.isText && sameMarks(last.marks, active)) {
    out[out.length - 1] = mdSchema.text(last.text + text, active.slice());
  } else {
    out.push(mdSchema.text(text, active.slice()));
  }
}

function convertInline(children: Token[] | null): PMNode[] {
  const out: PMNode[] = [];
  if (!children) return out;
  const active: Mark[] = [];
  let linkStart: { index: number; mark: Mark } | null = null;

  const pushMark = (mark: Mark): void => {
    active.push(mark);
  };
  const popMark = (predicate: (m: Mark) => boolean): void => {
    for (let i = active.length - 1; i >= 0; i -= 1) {
      if (predicate(active[i])) {
        active.splice(i, 1);
        return;
      }
    }
  };

  for (const token of children) {
    switch (token.type) {
      case 'text':
        appendText(out, token.content, active);
        break;
      case 'softbreak':
        appendText(out, '\n', active);
        break;
      case 'hardbreak':
        out.push(mdSchema.nodes.hard_break.create());
        break;
      case 'code_inline':
        out.push(mdSchema.text(token.content, [...active, markFor('code')]));
        break;
      case 'html_inline':
        appendText(out, token.content, active);
        break;
      case 'strong_open':
        pushMark(markFor('strong'));
        break;
      case 'strong_close':
        popMark((m) => m.type === mdSchema.marks.strong);
        break;
      case 'em_open':
        pushMark(markFor('em'));
        break;
      case 'em_close':
        popMark((m) => m.type === mdSchema.marks.em);
        break;
      case 's_open':
        pushMark(markFor('strikethrough'));
        break;
      case 's_close':
        popMark((m) => m.type === mdSchema.marks.strikethrough);
        break;
      case 'link_open': {
        const mark = markFor('link', {
          href: getAttr(token, 'href') ?? '',
          title: getAttr(token, 'title'),
        });
        pushMark(mark);
        linkStart = { index: out.length, mark };
        break;
      }
      case 'link_close': {
        const start = linkStart;
        linkStart = null;
        popMark((m) => m.type === mdSchema.marks.link);
        if (start) replacePlainLinkWithAttachment(out, start.index, start.mark);
        break;
      }
      case 'math_inline':
        out.push(mdSchema.nodes.math_inline.create({ source: token.content }));
        break;
      case 'math_inline_double':
        // `markdown-it-texmath` also tokenizes `$$...$$` inside a paragraph
        // (display-style inline math). Docmost only defines block `$$` blocks
        // and inline `$...$`, so keep the author's bytes as ordinary text.
        appendText(out, `$$${token.content}$$`, active);
        break;
      case 'image':
        out.push(
          mdSchema.nodes.image.create({
            src: getAttr(token, 'src') ?? '',
            // markdown-it hands back the raw label here (`a\[b\]`), so undo
            // the escapes before the serializer escapes them again.
            alt: unescapeLinkText(token.content),
            title: getAttr(token, 'title'),
          }),
        );
        break;
      default:
        // Unknown inline token: keep its textual content to avoid data loss.
        if (token.content) appendText(out, token.content, active);
        break;
    }
  }
  return out;
}

/**
 * Turn a plain-text attachment link into the `attachment` node (N48).
 *
 * The markdown schema only models ordinary links, so a stored non-image
 * attachment (`[报告.pdf](assets/报告.pdf "application/pdf")`) arrives as a
 * link-wrapped text run. When the label matches the destination's file name —
 * exactly, or after removing the content-hash suffix the importer appends —
 * and the destination is a relative attachment path, the link *is* the
 * attachment: the run is replaced with one atom node carrying the metadata the
 * card needs. Anything else stays a normal link, so unknown syntax and
 * hand-written links are never rewritten.
 */
function replacePlainLinkWithAttachment(
  out: PMNode[],
  startIndex: number,
  mark: Mark,
): void {
  const nodes = out.splice(startIndex);
  const keep = (): void => {
    out.push(...nodes);
  };
  if (nodes.length === 0) return;
  // Every piece must be plain text carrying exactly the link mark: any other
  // mark (bold, code, a nested link) means this is a real, styled link.
  const plainLinkText = nodes.every(
    (node) =>
      node.isText && node.marks.length === 1 && node.marks[0].eq(mark),
  );
  if (!plainLinkText) {
    keep();
    return;
  }
  const label = nodes.map((node) => node.text ?? '').join('');
  const href = String(mark.attrs.href ?? '');
  // The display-width fragment (`#znotes-w=…`) is not part of the file name;
  // the href keeps it so a save writes the width back verbatim.
  const storedName = stripWidthRef(href).split(/[\\/]/).pop() ?? '';
  // The importer stores bytes as `<stem>-<content-hash>.<ext>` but leaves the
  // link text as the user's original name, so the two differ by exactly that
  // suffix. Recognising it is what makes an imported video/PDF a card; a
  // hand-written link with an unrelated label still stays a link.
  const labelMatches =
    label === storedName || label === withoutContentSuffix(storedName);
  if (label.length === 0 || !labelMatches || !isAttachmentHref(href)) {
    keep();
    return;
  }
  const title = mark.attrs.title as string | null | undefined;
  out.push(
    mdSchema.nodes.attachment.create({
      href,
      // Keep the author's label: the card should read `a.mp4`, not the stored
      // `a-1a2b3c4d.mp4` the importer had to pick.
      filename: label,
      mime: mimeFromTitle(title) ?? '',
      caption: captionFromTitle(title),
    }),
  );
}

/**
 * Remove the content-hash suffix the attachment importer appends to new names.
 *
 * `import_attachment` stores `<stem>-<blake3 prefix>.<ext>` (8, 16 or 32 hex
 * characters, see `pick_stored_name` in the core crate) so two different files
 * with the same name can coexist, while the Markdown label keeps the original
 * name. `a.mp4` vs `a-1a2b3c4d.mp4` is therefore the same attachment, and an
 * imported video or PDF still becomes a card on reopen.
 */
function withoutContentSuffix(name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  const stripped = stem.replace(/-[0-9a-f]{8,32}$/i, '');
  return stripped === stem ? name : `${stripped}${ext}`;
}

/**
 * The link title slot doubles as an attachment caption when it is not a MIME
 * type: `[report.pdf](assets/report.pdf "Weekly report")`. A MIME title is
 * classified into `mime` instead, so the two never both apply; a title that
 * is a MIME type but written in a different case is normalised by
 * {@link mimeFromTitle}, so the caption helper only sees non-MIME values.
 */
function captionFromTitle(title: string | null | undefined): string {
  const raw = title ?? '';
  return mimeFromTitle(raw) === null ? raw : '';
}

/* -------------------------------------------------------------------------- */
/* Block conversion                                                            */
/* -------------------------------------------------------------------------- */

function inlineTokenAt(tokens: Token[], index: number): Token | null {
  const token = tokens[index];
  if (token && token.type === 'inline') return token;
  return null;
}

interface BuildContext {
  tokens: Token[];
  sourceLines: string[];
  /** Masked footnote definitions, keyed by the source line they started on. */
  footnoteByLine: Map<number, string>;
  /** Masked Docmost callout/details blocks, keyed by their source start line. */
  specialByLine: Map<number, MaskedSpecialBlock>;
}

function buildList(ctx: BuildContext, openIndex: number, closeIndex: number, ordered: boolean, blank: boolean): PMNode {
  const open = ctx.tokens[openIndex];
  const items: PMNode[] = [];
  let i = openIndex + 1;
  while (i < closeIndex) {
    const token = ctx.tokens[i];
    if (token.type === 'list_item_open') {
      const itemClose = findClosing(ctx.tokens, i);
      const children = buildBlocks(ctx, i + 1, itemClose);
      if (children.length === 0 || children[0].type.name !== 'paragraph') {
        children.unshift(mdSchema.nodes.paragraph.create());
      }
      items.push(mdSchema.nodes.list_item.create({ parsed: true }, children));
      i = itemClose + 1;
    } else {
      i += 1;
    }
  }

  if (ordered) {
    const startAttr = getAttr(open, 'start');
    const delimiter = open.markup === ')' ? ')' : '.';
    return mdSchema.nodes.ordered_list.create(
      { start: startAttr ? Number(startAttr) : 1, delimiter, blankBefore: blank },
      items,
    );
  }
  const marker = open.markup === '*' || open.markup === '+' ? open.markup : '-';
  return mdSchema.nodes.bullet_list.create({ marker, blankBefore: blank }, items);
}

function rawFromMap(ctx: BuildContext, start: number, end: number): string {
  return ctx.sourceLines.slice(start, end).join('\n');
}

/** A line is "blank" once block-quote markers and whitespace are stripped. */
function isBlankQuoteLine(line: string): boolean {
  return line.replace(/>/g, '').trim() === '';
}

function buildBlocks(ctx: BuildContext, start: number, end: number): PMNode[] {
  const out: PMNode[] = [];
  let i = start;

  while (i < end) {
    const token = ctx.tokens[i];
    const mapStart = token.map ? token.map[0] : undefined;
    const blank =
      mapStart !== undefined && mapStart > 0 && isBlankQuoteLine(ctx.sourceLines[mapStart - 1]);

    switch (token.type) {
      case 'heading_open': {
        const level = Number(token.tag.replace('h', '')) || 1;
        const inline = inlineTokenAt(ctx.tokens, i + 1);
        out.push(
          mdSchema.nodes.heading.create(
            { level, blankBefore: blank },
            inline ? convertInline(inline.children) : [],
          ),
        );
        i += 3; // open, inline, close
        break;
      }
      case 'paragraph_open': {
        const inline = inlineTokenAt(ctx.tokens, i + 1);
        out.push(
          mdSchema.nodes.paragraph.create(
            { blankBefore: blank },
            inline ? convertInline(inline.children) : [],
          ),
        );
        i += 3;
        break;
      }
      case 'blockquote_open': {
        const close = findClosing(ctx.tokens, i);
        const inner = buildBlocks(ctx, i + 1, close);
        out.push(
          mdSchema.nodes.blockquote.create(
            { blankBefore: blank },
            inner.length ? inner : [mdSchema.nodes.paragraph.create()],
          ),
        );
        i = close + 1;
        break;
      }
      case 'bullet_list_open': {
        const close = findClosing(ctx.tokens, i);
        out.push(buildList(ctx, i, close, false, blank));
        i = close + 1;
        break;
      }
      case 'ordered_list_open': {
        const close = findClosing(ctx.tokens, i);
        out.push(buildList(ctx, i, close, true, blank));
        i = close + 1;
        break;
      }
      case 'math_block':
      case 'math_block_eqno': {
        out.push(
          mdSchema.nodes.math_block.create({
            source: token.content.trim(),
            blankBefore: blank,
          }),
        );
        i += 1;
        break;
      }
      case 'fence': {
        out.push(
          mdSchema.nodes.code_block.create(
            { params: token.info, fence: token.markup || '```', blankBefore: blank },
            token.content ? mdSchema.text(token.content) : undefined,
          ),
        );
        i += 1;
        break;
      }
      case 'code_block': {
        out.push(
          mdSchema.nodes.code_block.create(
            { params: '', fence: '```', blankBefore: blank },
            token.content ? mdSchema.text(token.content) : undefined,
          ),
        );
        i += 1;
        break;
      }
      case 'hr': {
        out.push(mdSchema.nodes.hr.create({ blankBefore: blank }));
        i += 1;
        break;
      }
      case 'html_block': {
        // A masked special block is restored only at the line its mask
        // replaced; a body line spelling the placeholder is ordinary HTML.
        const special =
          mapStart !== undefined ? ctx.specialByLine.get(mapStart) : undefined;
        if (special !== undefined) {
          out.push(specialBlockNode(special, blank));
          i += 1;
          break;
        }
        // A masked definition is restored only at the line the mask replaced.
        // Matching the placeholder's text instead would overwrite a body line
        // that happens to contain the same comment.
        const raw = mapStart !== undefined ? ctx.footnoteByLine.get(mapStart) : undefined;
        if (raw === undefined) {
          const content = token.content.replace(/\n$/, '');
          const align = parseBlockAlignSidecar(content);
          if (align !== null && out.length > 0) {
            const previous = out[out.length - 1];
            if (previous.type.name === 'paragraph' || previous.type.name === 'heading') {
              // An alignment sidecar belongs to the block right before it:
              // consume the comment and apply its alignment to that block.
              out[out.length - 1] = previous.type.create(
                { ...previous.attrs, align },
                previous.content,
                previous.marks,
              );
              i += 1;
              break;
            }
          }
          out.push(
            mdSchema.nodes.html_block.create({
              value: content,
              blankBefore: blank,
            }),
          );
          i += 1;
          break;
        }
        out.push(mdSchema.nodes.raw_block.create({ value: raw, blankBefore: blank }));
        i += 1;
        break;
      }
      default: {
        // Unmodelled block (e.g. GFM table): preserve its exact source slice.
        const close = token.nesting === 1 ? findClosing(ctx.tokens, i) : i;
        if (token.map) {
          out.push(
            mdSchema.nodes.raw_block.create({
              value: rawFromMap(ctx, token.map[0], token.map[1]),
              blankBefore: blank,
            }),
          );
        }
        i = close + 1;
        break;
      }
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

function detectEol(source: string): string {
  if (source.indexOf('\r\n') !== -1) return '\r\n';
  if (source.indexOf('\r') !== -1) return '\r';
  return '\n';
}

/** Parse inline syntax without treating the text as a paragraph, table or heading. */
export function parseInlineMarkdown(source: string): PMNode[] {
  const [inline] = md.parseInline(source, {});
  return convertInline(inline?.children ?? null);
}

/* -------------------------------------------------------------------------- */
/* Empty paragraphs from blank-line counts                                    */
/* -------------------------------------------------------------------------- */

/**
 * 空段落（`paragraph` 且没有内联内容）用额外的空白行表示。
 *
 * 映射规则（只作用于顶层块，代码块 / raw / HTML 块内部的空行在 token.map 之内，
 * 永远不会参与计数）：
 *
 *  - 两个非空块之间：1 个空行是普通的块间分隔（`blankBefore`），每多 1 个空行
 *    代表 1 个空段落；
 *  - 文档开头：每个空行代表 1 个空段落；
 *  - 文档结尾：最后一个块之后、文档末尾换行之前的每个空行代表 1 个空段落；
 *  - 整篇只有空段落：K 个空段落写成 K 个换行（1 个空段落仍是 `"\n"`，与既有
 *    空文档归一化契约一致）。
 *
 * 这样普通文档（块间恰好 1 个空行）的字节输出完全不变，而连续空段落也能在不引入
 * 可见占位符的前提下往返。
 */
interface ScopeRange {
  /** Start source line (inclusive). */
  start: number;
  /** End source line (exclusive), trailing blank lines excluded. */
  end: number;
}

/**
 * 顶层块在源码中的行范围，顺序与 `buildBlocks` 产出的块一一对应。
 *
 * 两处需要修正 markdown-it 的 `token.map`：
 *  - 列表的容器 map 会把列表末尾的空行也算进去，这里把它们退回去，否则列表后的
 *    空段落会被当成列表的一部分而丢失；
 *  - 被掩码的脚注定义只留下第一行的占位符 token，范围延伸到定义的真实结尾，避免
 *    定义内部的空行被误判成块间空段落。
 */
function topLevelBlockRanges(
  tokens: Token[],
  sourceLines: string[],
  footnoteEndByLine: Map<number, number>,
  specialEndByLine: Map<number, number>,
): ScopeRange[] {
  const ranges: ScopeRange[] = [];
  let depth = 0;
  let lastOpener: string | null = null;
  for (const token of tokens) {
    if (depth === 0 && token.map && token.nesting !== -1 && token.type !== 'inline') {
      const start = token.map[0];
      let end = token.map[1];
      const footnoteEnd = footnoteEndByLine.get(start);
      if (footnoteEnd !== undefined) end = Math.max(end, footnoteEnd);
      const specialEnd = specialEndByLine.get(start);
      if (specialEnd !== undefined) end = Math.max(end, specialEnd);
      while (end > start && (sourceLines[end - 1] ?? '').trim() === '') end -= 1;
      // An alignment sidecar comment is consumed into the preceding paragraph
      // or heading by `buildBlocks`, so it must extend that block's range
      // instead of adding a range of its own (keeps ranges ↔ blocks aligned).
      if (
        token.type === 'html_block' &&
        (lastOpener === 'paragraph_open' || lastOpener === 'heading_open') &&
        parseBlockAlignSidecar(token.content.replace(/\n$/, '')) !== null &&
        ranges.length > 0
      ) {
        ranges[ranges.length - 1].end = Math.max(ranges[ranges.length - 1].end, end);
      } else {
        ranges.push({ start, end });
        lastOpener = token.type;
      }
    }
    depth += token.nesting;
  }
  return ranges;
}

/** 统计 `sourceLines[from, to)` 中的空白行数。 */
function blankLineCount(sourceLines: string[], from: number, to: number): number {
  let count = 0;
  const end = Math.min(to, sourceLines.length);
  for (let i = Math.max(0, from); i < end; i += 1) {
    if (sourceLines[i].trim() === '') count += 1;
  }
  return count;
}

function emptyParagraph(): PMNode {
  return mdSchema.nodes.paragraph.create({ blankBefore: true });
}

function pushEmptyParagraphs(out: PMNode[], count: number): void {
  for (let i = 0; i < count; i += 1) out.push(emptyParagraph());
}

/**
 * Parse a Markdown string into a ProseMirror document using {@link mdSchema}.
 * Constructs outside the schema are kept verbatim as `raw_block` / `html_block`
 * nodes so a later serialization can restore the original bytes.
 */
export function parseMarkdown(source: string): PMNode {
  const eol = detectEol(source);
  const normalized = source.replace(/\r\n?/g, '\n');
  // `sourceLines` stays the original (unmasked) text so `blankBefore` reflects
  // the real blank-line spacing around a masked footnote definition; the token
  // maps are still aligned because masking preserves the line count.
  const sourceLines = normalized.split('\n');
  // Docmost callouts/details are masked first so a footnote definition inside
  // one is handled by the recursive parse of its body, not the outer pass.
  const special = maskSpecialBlocks(sourceLines);
  const masked = maskFootnoteDefinitions(special.lines);
  const maskedSource = masked.lines.join('\n');

  const env = {};
  const tokens = md.parse(maskedSource, env);
  const ctx: BuildContext = {
    tokens,
    sourceLines,
    footnoteByLine: masked.rawByLine,
    specialByLine: special.byLine,
  };

  const blocks = buildBlocks(ctx, 0, tokens.length);
  const ranges = topLevelBlockRanges(
    tokens,
    sourceLines,
    masked.endByLine,
    special.endByLine,
  );

  let content: PMNode[];
  if (blocks.length === 0) {
    // 没有块 token：整篇都是空白行（或空串）。K 个换行对应 K 个空段落，
    // 空串仍保留 schema 要求的 1 个空段落（与既有 `serializeMarkdown(parseMarkdown(''))`
    // 得到 `"\n"` 的契约一致）。
    const newlineCount = (normalized.match(/\n/g) ?? []).length;
    content = [];
    pushEmptyParagraphs(content, Math.max(1, newlineCount));
  } else if (ranges.length !== blocks.length) {
    // Defensive fallback: token 映射与节点对不上时不猜测空段落。
    content = blocks;
  } else {
    content = [];
    // 源码末尾的换行在 split('\n') 里会留下一个哨兵空串，它不是一个空行。
    const lastRealLine =
      normalized.endsWith('\n') && normalized.length > 0
        ? sourceLines.length - 1
        : sourceLines.length;

    const leading = blankLineCount(sourceLines, 0, ranges[0].start);
    pushEmptyParagraphs(content, leading);
    content.push(blocks[0]);

    for (let i = 1; i < blocks.length; i += 1) {
      const blanks = blankLineCount(sourceLines, ranges[i - 1].end, ranges[i].start);
      // 1 个空行是块间的标准分隔，额外的空行才代表空段落。
      pushEmptyParagraphs(content, Math.max(0, blanks - 1));
      content.push(blocks[i]);
    }

    const lastRange = ranges[ranges.length - 1];
    const trailing = blankLineCount(sourceLines, lastRange.end, lastRealLine);
    pushEmptyParagraphs(content, trailing);
  }

  return mdSchema.nodes.doc.create({ eol }, content.length ? content : [emptyParagraph()]);
}
