/**
 * ProseMirror document -> Markdown serializer for Z-Notes (node N12).
 *
 * Rule-table driven. Every node/mark type has a serializer entry, so extending
 * the schema (e.g. in N13) means adding a rule instead of editing control flow.
 *
 * Byte-for-byte round-trip
 * -------------------------
 * Blocks are serialized without a trailing newline and joined using each block's
 * recorded `blankBefore` spacing; the document appends exactly one trailing
 * newline. `raw_block` and `html_block` nodes emit their stored source verbatim,
 * so unknown syntax is restored exactly.
 *
 * Paragraph lines are the one place the serializer adds syntax: a line whose
 * text would re-open a heading, list, block quote or fence is backslash-escaped
 * (see {@link escapeBlockStarts}). That keeps an unknown block that was degraded
 * to a paragraph a paragraph, without touching `raw_block` / `html_block`
 * content, which is written byte-for-byte. An inline context (a GFM table cell)
 * passes `{ inline: true }`: its text does not start a block, so escaping it
 * would corrupt the visible text (`| 1. foo |` must not become `| 1\. foo |`).
 *
 * Module boundary: like ./parse, this module must only be loaded when a note is
 * opened and never imported from the first-paint bundle.
 */
import type { Mark, Node as PMNode } from 'prosemirror-model';

import {
  escapeTitle,
  renderDestination,
  renderImageMarkdown,
  renderLinkMarkdown,
  stripWidthRef,
  type AttachmentMarkdown,
} from './attachment-markdown';
import { blockAlignSidecar } from '../blockAlign';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function prefixQuoteLines(text: string): string {
  return text
    .split('\n')
    .map((line) => (line.length === 0 ? '>' : `> ${line}`))
    .join('\n');
}

function indentLines(text: string, pad: string): string {
  return text
    .split('\n')
    .map((line) => (line.length === 0 ? line : pad + line))
    .join('\n');
}

interface SerializeContext {
  /**
   * Whether a paragraph line that would re-open a block is backslash-escaped.
   * False in an inline context (a table cell) whose text is embedded in a
   * larger line instead of starting a block.
   */
  escapeBlocks: boolean;
}

/**
 * 空段落：没有任何内联内容的 paragraph。它是用户在富文本里按 Enter 产生的空白行，
 * 不是块间分隔符。
 */
function isEmptyParagraph(node: PMNode): boolean {
  return node.type.name === 'paragraph' && node.childCount === 0;
}

/**
 * Join sibling blocks, reproducing the source's blank-line spacing via the
 * `blankBefore` attribute recorded during parsing.
 *
 * 连续空段落由额外的空白行表示（解析规则见 `./parse.ts`）：
 *  - 非空块之间每有 K 个空段落，在正常的块间分隔（有 `blankBefore` 时是 2 个换行）
 *    之后再多写 K 个换行；没有空段落时与旧行为字节一致；
 *  - 文档开头的 K 个空段落写成 K 个前导换行，结尾的 K 个空段落写成 K 个尾随换行；
 *  - 整篇只有空段落时，K 个空段落写成 K-1 个换行（`serializeMarkdown` 末尾统一再
 *    补 1 个换行，所以 1 个空段落仍是 `"\n"`）。
 *
 * 空段落自身的 `blankBefore` 不参与间距计算：只要中间夹着空段落，就必须至少用
 * 一个真正的空行分隔，否则 CommonMark 会把相邻块合并。
 */
function joinBlocks(children: PMNode[], ctx: SerializeContext): string {
  const blocks: PMNode[] = [];
  const gaps: number[] = [];
  let leading = 0;
  let pending = 0;
  for (const child of children) {
    if (isEmptyParagraph(child)) {
      pending += 1;
      continue;
    }
    if (blocks.length === 0) leading = pending;
    else gaps.push(pending);
    pending = 0;
    blocks.push(child);
  }
  if (blocks.length === 0) {
    return '\n'.repeat(Math.max(0, children.length - 1));
  }
  const trailing = pending;

  let out = '\n'.repeat(leading) + serializeBlock(blocks[0], ctx);
  for (let i = 1; i < blocks.length; i += 1) {
    const gap = gaps[i - 1];
    const spaced = blocks[i].attrs.blankBefore === true || gap > 0;
    out += spaced ? '\n\n' : '\n';
    out += '\n'.repeat(gap);
    out += serializeBlock(blocks[i], ctx);
  }
  out += '\n'.repeat(trailing);
  return out;
}

function joinChildBlocks(node: PMNode, ctx: SerializeContext): string {
  const children: PMNode[] = [];
  node.forEach((child) => children.push(child));
  return joinBlocks(children, ctx);
}

/**
 * A paragraph line (after its up-to-three-space indent) that CommonMark would
 * re-read as a different block.
 *
 * A marker only counts when CommonMark would accept it: an ATX heading needs
 * whitespace or end-of-line after the hashes, and a bullet / ordered item needs
 * whitespace or end-of-line after the marker, so `#tag`, `1.5.2` and
 * `- 不是列表` (a real list) are untouched. A backtick fence's info string may
 * not contain a backtick, which is why a line that is really a code span with a
 * four-backtick delimiter is not treated as a fence. A run of `-` / `=` would
 * turn the preceding line into a setext heading, and a run of one repeated
 * `-` / `*` / `_` is a thematic break, so both are escaped too.
 */
const BLOCK_START_AFTER_INDENT =
  /^(?:#{1,6}(?:[ \t]|$)|[-+*](?:[ \t]|$)|>|\d{1,9}[.)](?:[ \t]|$)|`{3,}[^`]*$|~{3,}|(?:=+|-+)[ \t]*$|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/;

/** The indent CommonMark allows before a block marker. */
const BLOCK_START_INDENT = /^ {0,3}/;

/** An ordered-list marker at the start of the line: digits + `.` / `)`. */
const ORDERED_MARKER = /^(\d{1,9})([.)])(?=[ \t]|$)/;

/**
 * Escape every paragraph line that would otherwise open a new block.
 *
 * This lives in the serializer (not in a caller's degradation path) so *any*
 * paragraph is protected, however it was produced — a fallback for an unknown
 * node or text the user typed. The backslash is inserted after the indent and
 * immediately before the marker, so `  # b` becomes `  \# b`.
 *
 * An ordered-list marker is escaped at its *delimiter* instead: CommonMark only
 * lets a backslash escape ASCII punctuation, so `1.` becomes `1\.` and `1)`
 * becomes `1\)`. Escaping the digit (`\1.`) is not an escape at all and leaves
 * a visible backslash in the text. A backslash in front of `=` / `-` is a real
 * escape (`\===` reads back as `===`); escaping a lone `===` is redundant but
 * harmless, and keeping the rule simple avoids false positives on real text.
 *
 * Escaping is a fixed point across saves: markdown-it consumes the backslash in
 * front of punctuation, so the next save escapes that line again and the bytes
 * repeat; the visible text never changes.
 */
function escapeBlockStarts(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const indent = BLOCK_START_INDENT.exec(line)?.[0] ?? '';
      const rest = line.slice(indent.length);
      const ordered = ORDERED_MARKER.exec(rest);
      if (ordered) {
        return `${indent}${ordered[1]}\\${ordered[2]}${rest.slice(ordered[0].length)}`;
      }
      return BLOCK_START_AFTER_INDENT.test(rest) ? `${indent}\\${rest}` : line;
    })
    .join('\n');
}

function codeSpan(text: string): string {
  let ticks = '`';
  while (text.includes(ticks)) ticks += '`';
  const padded = text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text;
  return `${ticks}${padded}${ticks}`;
}

/** Longest run of `char` in `text` (used to out-run backticks inside a fence). */
function longestRun(text: string, char: string): number {
  let longest = 0;
  let current = 0;
  for (const ch of text) {
    if (ch === char) {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return longest;
}

/**
 * Keep a fenced block from closing early.
 *
 * The recorded fence is honoured whenever it is a valid code fence, but the
 * output must be strictly longer than the longest run of its own fence
 * character inside the body — otherwise ```` ``` ```` written inside a
 * three-backtick block terminates it and the remainder becomes a second block.
 * The result is never shorter than three characters.
 */
function adaptiveFence(recorded: string, content: string): string {
  const match = /^(`{3,}|~{3,})$/.exec(recorded.trim());
  const unit = match ? match[1][0] : '`';
  const recordedLength = match ? match[1].length : 3;
  const length = Math.max(3, recordedLength, longestRun(content, unit) + 1);
  return unit.repeat(length);
}

/* -------------------------------------------------------------------------- */
/* Inline serialization                                                        */
/* -------------------------------------------------------------------------- */

/** Outer-to-inner ordering used when opening/closing marks. */
const MARK_ORDER = ['link', 'strong', 'em', 'strikethrough'];

function markRank(mark: Mark): number {
  const idx = MARK_ORDER.indexOf(mark.type.name);
  return idx === -1 ? MARK_ORDER.length : idx;
}

interface ActiveMark {
  mark: Mark;
  open: string;
  close: string;
}

function markOpenClose(mark: Mark): { open: string; close: string } {
  switch (mark.type.name) {
    case 'strong':
      return { open: '**', close: '**' };
    case 'em':
      return { open: '*', close: '*' };
    case 'strikethrough':
      return { open: '~~', close: '~~' };
    case 'link': {
      const href = String(mark.attrs.href ?? '');
      const title = mark.attrs.title;
      // The destination goes through the same rule as attachment hrefs:
      // a space or parenthesis forces the `<…>` form, otherwise the link
      // would be re-parsed with a truncated destination (or as plain text).
      const suffix =
        title === null || title === undefined || title === ''
          ? ''
          : ` "${escapeTitle(String(title))}"`;
      return { open: '[', close: `](${renderDestination(href)}${suffix})` };
    }
    default:
      return { open: '', close: '' };
  }
}

function serializeInline(node: PMNode): string {
  let out = '';
  const active: ActiveMark[] = [];

  const closeFrom = (from: number): void => {
    for (let i = active.length - 1; i >= from; i -= 1) out += active[i].close;
    active.length = from;
  };

  const reconcile = (desired: Mark[]): void => {
    let common = 0;
    while (
      common < active.length &&
      common < desired.length &&
      active[common].mark.eq(desired[common])
    ) {
      common += 1;
    }
    closeFrom(common);
    for (let i = common; i < desired.length; i += 1) {
      const { open, close } = markOpenClose(desired[i]);
      out += open;
      active.push({ mark: desired[i], open, close });
    }
  };

  const serializeText = (textNode: PMNode): void => {
    const codeMark = textNode.marks.find((m) => m.type.name === 'code');
    const wrappingMarks = textNode.marks
      .filter((m) => m.type.name !== 'code')
      .slice()
      .sort((a, b) => markRank(a) - markRank(b));
    reconcile(wrappingMarks);
    out += codeMark ? codeSpan(textNode.text ?? '') : (textNode.text ?? '');
  };

  const serializeImage = (imageNode: PMNode): void => {
    closeFrom(0);
    out += renderImageMarkdown(attachmentOf(imageNode, 'src'));
  };

  const serializeAttachment = (attachmentNode: PMNode): void => {
    closeFrom(0);
    out += renderLinkMarkdown(attachmentOf(attachmentNode, 'href'));
  };

  const serializeMathInline = (mathNode: PMNode): void => {
    closeFrom(0);
    out += `$${String(mathNode.attrs.source ?? '')}$`;
  };

  node.forEach((child) => {
    if (child.isText) {
      serializeText(child);
    } else if (child.type.name === 'hard_break') {
      closeFrom(0);
      // A fallback paragraph uses soft breaks, so it keeps the source bytes
      // instead of gaining two spaces every time the note is saved.
      out += child.attrs.soft === true ? '\n' : '  \n';
    } else if (child.type.name === 'image') {
      serializeImage(child);
    } else if (child.type.name === 'attachment') {
      serializeAttachment(child);
    } else if (child.type.name === 'math_inline') {
      serializeMathInline(child);
    } else {
      closeFrom(0);
    }
  });
  closeFrom(0);
  return out;
}

/**
 * Read an `image` / `attachment` node into the shared Markdown reference.
 *
 * Images carry `src` + `alt` (an empty alt stays empty: `![]()` is valid and
 * byte-stable); attachment cards carry `href` + `filename`, and a missing
 * file name falls back to the href's last segment.
 *
 * The title slot is written only when it is a real value. For an attachment
 * card the MIME type wins when present; otherwise the caption is written, so
 * `[report.pdf](assets/report.pdf "Weekly report")` round-trips. Both are
 * never written at once: the title slot holds one string, and the parser
 * classifies a MIME-shaped title as `mime` and anything else as `caption`.
 */
function attachmentOf(node: PMNode, hrefAttr: 'src' | 'href'): AttachmentMarkdown {
  const href = String(node.attrs[hrefAttr] ?? '');
  const text =
    hrefAttr === 'src'
      ? String(node.attrs.alt ?? '')
      : String(node.attrs.filename ?? '') || filenameOf(href);
  const rawTitle =
    hrefAttr === 'src' ? node.attrs.title : (node.attrs.mime || node.attrs.caption);
  const title =
    rawTitle === null || rawTitle === undefined || rawTitle === '' ? null : String(rawTitle);
  return { href, text, title };
}

/**
 * Final path component of a stored href (used when a label is missing).
 *
 * The editor-only width fragment is not part of the name, so a card whose
 * `filename` attribute is empty never gains a `#znotes-w=…` suffix in its
 * visible label (the href itself is still written verbatim, width included).
 */
function filenameOf(href: string): string {
  return stripWidthRef(href).split(/[\\/]/).pop() ?? href;
}

/* -------------------------------------------------------------------------- */
/* Block serialization                                                         */
/* -------------------------------------------------------------------------- */

function serializeListItem(item: PMNode, marker: string, ctx: SerializeContext): string {
  const pad = ' '.repeat(marker.length + 1);
  const children: PMNode[] = [];
  const parts: string[] = [];
  item.forEach((child) => {
    children.push(child);
    parts.push(serializeBlock(child, ctx));
  });
  if (parts.length === 0) return marker;

  const firstNode = children[0];
  const firstLines = parts[0].split('\n');
  let out: string;
  if (firstNode.type.name === 'paragraph') {
    out = `${marker} ${firstLines[0]}`;
    for (let i = 1; i < firstLines.length; i += 1) out += `\n${pad}${firstLines[i]}`;
  } else {
    out = marker;
    out += `\n${indentLines(parts[0], pad)}`;
  }
  // Between sibling blocks inside one item, a blank line is significant: two
  // paragraphs need it to stay two (`- first\n\n  second`), while a nested list
  // directly under the paragraph's text does not (`- first\n  - nested`).
  //
  // For a parsed item, the `blankBefore` values hold the source spacing, so
  // honour them. For a programmatically built item they are only the schema
  // default (`true`) and say nothing about the author's intent; there the
  // compact spelling is kept, and callers that need a blank line already write
  // it as an empty paragraph (the source-mode bridge does exactly that).
  const keepSpacing = item.attrs.parsed === true;
  for (let i = 1; i < parts.length; i += 1) {
    const blank = keepSpacing && children[i].attrs.blankBefore === true;
    out += `${blank ? '\n\n' : '\n'}${indentLines(parts[i], pad)}`;
  }
  return out;
}

function serializeList(node: PMNode, ordered: boolean, ctx: SerializeContext): string {
  const items: string[] = [];
  let index = ordered ? Number(node.attrs.start ?? 1) : 0;
  const delimiter = String(node.attrs.delimiter ?? '.');
  const bullet = String(node.attrs.marker ?? '-');
  node.forEach((item) => {
    const marker = ordered ? `${index}${delimiter}` : bullet;
    index += 1;
    items.push(serializeListItem(item, marker, ctx));
  });
  return items.join('\n');
}

/** Append the alignment sidecar comment line for a centered/right block. */
function withAlignSidecar(block: string, align: unknown, ctx: SerializeContext): string {
  // Inline contexts (table cells) embed a paragraph inside one line; a block
  // sidecar cannot live there.
  if (!ctx.escapeBlocks) return block;
  const sidecar = blockAlignSidecar(align);
  return sidecar === null ? block : `${block}\n${sidecar}`;
}

function serializeBlock(node: PMNode, ctx: SerializeContext): string {
  switch (node.type.name) {
    case 'paragraph': {
      const text = serializeInline(node);
      const body = ctx.escapeBlocks ? escapeBlockStarts(text) : text;
      return withAlignSidecar(body, node.attrs.align, ctx);
    }
    case 'heading': {
      const heading = `${'#'.repeat(Number(node.attrs.level ?? 1))} ${serializeInline(node)}`;
      return withAlignSidecar(heading, node.attrs.align, ctx);
    }
    case 'blockquote':
      return prefixQuoteLines(joinChildBlocks(node, ctx));
    case 'callout': {
      const type = String(node.attrs.type ?? '').trim() || 'info';
      const body = joinChildBlocks(node, ctx);
      return `:::${type}
${body}
:::`;
    }
    case 'details': {
      const summaryNode = node.childCount > 0 ? node.child(0) : null;
      const contentNode = node.childCount > 1 ? node.child(1) : null;
      const summary =
        summaryNode && summaryNode.type.name === 'details_summary'
          ? serializeInline(summaryNode)
          : '';
      const body =
        contentNode && contentNode.type.name === 'details_content'
          ? joinChildBlocks(contentNode, ctx)
          : '';
      const openAttr = node.attrs.open === true ? ' open' : '';
      return `<details markdown="1"${openAttr}>
<summary>${summary}</summary>

${body}

</details>`;
    }
    case 'details_summary':
      return serializeInline(node);
    case 'details_content':
      return joinChildBlocks(node, ctx);
    case 'bullet_list':
      return serializeList(node, false, ctx);
    case 'ordered_list':
      return serializeList(node, true, ctx);
    case 'code_block': {
      const params = String(node.attrs.params ?? '');
      let content = node.textContent;
      if (!content.endsWith('\n')) content += '\n';
      const fence = adaptiveFence(String(node.attrs.fence ?? '```'), content);
      return `${fence}${params}\n${content}${fence}`;
    }
    case 'math_block':
      return `$$\n${String(node.attrs.source ?? '')}\n$$`;
    case 'hr':
      return '---';
    // Verbatim, byte-for-byte: no escaping, no trailing-whitespace trimming.
    // `parse` already strips the block-terminating newline from `value`, so
    // the document's single trailing newline restores it exactly.
    case 'html_block':
    case 'raw_block':
      return String(node.attrs.value ?? '');
    default:
      return '';
  }
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

export interface SerializeOptions {
  /**
   * Serialize an inline context (a table cell): the text is embedded in a
   * larger line, so block-start escaping must not apply. Only the caller's own
   * delimiters (e.g. GFM's `|`) need escaping there.
   */
  inline?: boolean;
}

/** Serialize a ProseMirror document back to Markdown, restoring raw nodes. */
export function serializeMarkdown(doc: PMNode, options: SerializeOptions = {}): string {
  const children: PMNode[] = [];
  doc.forEach((child) => children.push(child));
  if (children.length === 0) return '';
  const eol = typeof doc.attrs.eol === 'string' ? doc.attrs.eol : '\n';
  const ctx: SerializeContext = { escapeBlocks: options.inline !== true };
  return `${joinBlocks(children, ctx)}\n`.replace(/\n/g, eol);
}
