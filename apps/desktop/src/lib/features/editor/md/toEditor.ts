/**
 * Markdown document <-> editor document adapter (node N54).
 *
 * The Markdown schema (`./parse`) and the editor schema (`../schema`) share
 * most of their node and mark names, but they are deliberately separate: the
 * Markdown side stores byte-exact source details (`blankBefore`, `eol`,
 * `raw_block`, `html_block`, `strikethrough`) while the editor side adds task
 * lists, tables and attachment card metadata. Moving a document between the two
 * therefore cannot be `editorSchema.nodeFromJSON(mdDoc.toJSON())`: ProseMirror
 * silently drops attributes the target schema does not declare, which is
 * exactly what used to happen to `caption` (N48) — the caption survived
 * Markdown but vanished the moment the document entered the editor.
 *
 * This module converts the tree explicitly instead:
 *
 * * **Nodes** keep their name when the target schema has it; every attribute
 *   the target declares is copied from the source (`blankBefore` and other
 *   source-only attributes are not carried, and their defaults apply instead).
 * * **Marks** are aliased where the names differ (`strikethrough` <-> `strike`).
 * * **Unknown nodes are never dropped.** A block the target cannot model (an
 *   md `raw_block` / `html_block`, an editor `task_list` / `table`) becomes one
 *   paragraph holding its text (lines separated by hard breaks) and is
 *   recorded in {@link ConversionResult.issues}. Unknown marks are dropped but
 *   likewise recorded, so a caller can surface the degradation.
 *
 * Known conversion losses, documented rather than silent:
 *
 * * the editor schema has no `blankBefore`, so block spacing normalises to the
 *   Markdown schema's default (one blank line) on the way back;
 * * the document `eol` attribute exists only in the Markdown schema, so it
 *   falls back to `\n` on the way back;
 * * `marker` (bullet list) and `delimiter` (ordered list) exist only in the
 *   Markdown schema, so lists are re-spelled with `-` / `.` on the way back;
 * * `fence` is carried into the editor but re-derived from the body on save
 *   (it may only grow, to stay longer than any backtick run it contains);
 * * `size` is never written to Markdown by N48's rule table (it is not part of
 *   the syntax), so it survives within the editor but not across a save.
 *
 * Degradation preserves "unknown stays unknown": a fallback paragraph cannot
 * be re-parsed as a different block. Trailing whitespace is stripped, soft line
 * breaks keep the source bytes instead of two trailing spaces, and a line that
 * would open another construct (`#`, `>`, `-`, `1.`, a fence, a setext
 * underline) is backslash-escaped. Nested `attachment` / `image` atoms are
 * written out in their Markdown form (`[file](href)`, `![alt](src)`) instead
 * of vanishing with `textContent`.
 *
 * Module boundary: like `./parse` and `./serialize`, this module is only
 * loaded lazily when a note is opened and never from the first-paint bundle.
 */
import type { Attrs, Mark, Node as PMNode, Schema } from 'prosemirror-model';

import { editorSchema } from '../schema';
import {
  renderImageMarkdown,
  renderLinkMarkdown,
  type AttachmentMarkdown,
} from './attachment-markdown';
import { mdSchema, parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

export type ConversionDirection = 'md-to-editor' | 'editor-to-md';

export type ConversionIssueKind = 'unknown_node' | 'unknown_mark';

/**
 * One piece of information the target schema could not represent.
 *
 * `text` is the content that was kept in the fallback (empty for an atom such
 * as an unknown mark on empty text), so a caller can log or show it instead of
 * concluding the document was converted losslessly.
 */
export interface ConversionIssue {
  kind: ConversionIssueKind;
  /** Source node/mark type name that has no target counterpart. */
  name: string;
  text: string;
}

export interface ConversionResult {
  doc: PMNode;
  /** Degradations that happened; empty means the conversion was structural. */
  issues: ConversionIssue[];
}

/** Result of the combined editor-document -> Markdown-string conversion. */
export interface MarkdownConversionResult {
  markdown: string;
  issues: ConversionIssue[];
}

/* -------------------------------------------------------------------------- */
/* Mapping rules                                                               */
/* -------------------------------------------------------------------------- */

/** Node names coincide; only marks need an alias table. */
const MARK_ALIASES: Record<ConversionDirection, Record<string, string>> = {
  'md-to-editor': { strikethrough: 'strike' },
  'editor-to-md': { strike: 'strikethrough' },
};

interface ConversionContext {
  direction: ConversionDirection;
  target: Schema;
  issues: ConversionIssue[];
}

/**
 * Copy the attributes the target type declares.
 *
 * Filtering by the target's spec (rather than copying everything) is what
 * turns `nodeFromJSON`'s silent attribute drop into an explicit, per-schema
 * rule: a target that grows an attribute starts receiving it automatically,
 * and a source-only attribute applies the target default instead of leaking
 * an undeclared value into the node.
 */
function filterAttrs(
  spec: { attrs?: Record<string, unknown> | null } | null | undefined,
  source: Attrs,
): Attrs {
  const out: Record<string, unknown> = {};
  const declared = spec?.attrs;
  if (!declared) return out;
  for (const name of Object.keys(declared)) {
    if (Object.prototype.hasOwnProperty.call(source, name)) out[name] = source[name];
  }
  return out;
}

function convertMarks(
  ctx: ConversionContext,
  marks: readonly Mark[],
  text: string,
): Mark[] {
  if (marks.length === 0) return [];
  const out: Mark[] = [];
  for (const mark of marks) {
    const name = MARK_ALIASES[ctx.direction][mark.type.name] ?? mark.type.name;
    const type = ctx.target.marks[name];
    if (!type) {
      ctx.issues.push({ kind: 'unknown_mark', name: mark.type.name, text });
      continue;
    }
    out.push(type.create(filterAttrs(type.spec, mark.attrs)));
  }
  return out;
}

/**
 * Escape a line that would otherwise open a different block when re-parsed.
 *
 * A degraded block must stay a paragraph, so a line beginning with an ATX
 * heading, block quote, list, fence or setext marker gets a backslash before
 * the marker. `1.` needs the delimiter escaped (`1\.`) because a backslash
 * before the digit is not a CommonMark escape.
 */
function escapeBlockStart(line: string): string {
  if (line.length === 0) return line;
  if (/^#{1,6}(?:\s|$)/.test(line)) return `\\${line}`;
  if (/^>/.test(line)) return `\\${line}`;
  if (/^[*+-](?:\s|$)/.test(line)) return `\\${line}`;
  if (/^(?:[*_-]\s*){3,}$/.test(line)) return `\\${line}`;
  if (/^(?:=+|-+)\s*$/.test(line)) return `\\${line}`;
  if (/^(`{3,}|~{3,})/.test(line)) return `\\${line}`;
  if (/^\d{1,9}[.)](?:\s|$)/.test(line)) {
    return line.replace(/^(\d{1,9})([.)])/, '$1\\$2');
  }
  return line;
}

/**
 * Split fallback text on newlines so a degraded block stays readable.
 *
 * Three normalisations make the fallback a fixed point: trailing whitespace is
 * stripped (the same rule as `source/convert.ts`'s `paragraphOfLines`), a line
 * that would re-open block syntax is backslash-escaped, and the break is a
 * *soft* hard break, which the serializer spells as a plain newline instead of
 * two trailing spaces — so a second save is byte-identical.
 */
function inlineContent(schema: Schema, text: string): PMNode[] {
  if (text.length === 0) return [];
  const out: PMNode[] = [];
  text.split('\n').forEach((line, index) => {
    if (index > 0) out.push(schema.nodes.hard_break.create({ soft: true }));
    const normalized = escapeBlockStart(line.replace(/[ \t]+$/, ''));
    if (normalized.length > 0) out.push(schema.text(normalized));
  });
  return out;
}

/**
 * Read an `attachment` / `image` atom as its Markdown spelling.
 *
 * Atoms contribute nothing to `textContent`, so a card or image nested inside
 * a degraded container (a table cell, a task item) would disappear entirely.
 * The same rule as the serializer applies to the title slot — MIME wins over a
 * caption — so the text survives and re-parses into the same atom.
 */
function atomMarkdown(source: PMNode): string | null {
  if (source.type.name === 'attachment') {
    const href = String(source.attrs.href ?? '');
    const filename = String(source.attrs.filename ?? '') || filenameOf(href);
    const rawTitle = source.attrs.mime || source.attrs.caption;
    const title =
      rawTitle === null || rawTitle === undefined || rawTitle === ''
        ? null
        : String(rawTitle);
    const reference: AttachmentMarkdown = { href, text: filename, title };
    return renderLinkMarkdown(reference);
  }
  if (source.type.name === 'image') {
    const href = String(source.attrs.src ?? '');
    const rawTitle = source.attrs.title;
    const title =
      rawTitle === null || rawTitle === undefined || rawTitle === ''
        ? null
        : String(rawTitle);
    return renderImageMarkdown({
      href,
      text: String(source.attrs.alt ?? ''),
      title,
    });
  }
  return null;
}

/** Final path component of an href (the serializer's fallback label rule). */
function filenameOf(href: string): string {
  return href.split(/[\\/]/).pop() ?? href;
}

/**
 * Best text a degraded node can contribute, including nested atoms.
 *
 * `raw_block` / `html_block` are atoms whose content lives in the `value`
 * attribute rather than in text nodes. For a container (table, task list) the
 * walk reproduces `textContent` order but substitutes attachment/image atoms
 * with their Markdown form and records each as an issue, so nothing vanishes.
 */
function degradedText(ctx: ConversionContext, source: PMNode): string {
  const value = source.attrs.value;
  if (
    (source.type.name === 'raw_block' || source.type.name === 'html_block') &&
    typeof value === 'string' &&
    value.length > 0
  ) {
    return value;
  }

  let out = '';
  source.forEach((child) => {
    if (child.isText) {
      out += child.text ?? '';
      return;
    }
    const markdown = atomMarkdown(child);
    if (markdown !== null) {
      ctx.issues.push({ kind: 'unknown_node', name: child.type.name, text: markdown });
      out += markdown;
      return;
    }
    out += degradedText(ctx, child);
  });
  return out;
}

function degradeNode(ctx: ConversionContext, source: PMNode): PMNode[] {
  const issue: ConversionIssue = {
    kind: 'unknown_node',
    name: source.type.name,
    text: '',
  };
  ctx.issues.push(issue);
  const text = degradedText(ctx, source);
  issue.text = text;

  // An unknown inline node can only degrade to its text run.
  if (source.isInline) {
    return text.length > 0 ? [ctx.target.text(text)] : [];
  }

  const paragraph = ctx.target.nodes.paragraph;
  if (!paragraph) {
    return text.length > 0 ? [ctx.target.text(text)] : [];
  }
  return [paragraph.create(null, inlineContent(ctx.target, text))];
}

function convertNode(ctx: ConversionContext, source: PMNode): PMNode[] {
  if (source.isText) {
    const text = source.text ?? '';
    return [ctx.target.text(text, convertMarks(ctx, source.marks, text))];
  }

  const type = ctx.target.nodes[source.type.name];
  if (!type) return degradeNode(ctx, source);

  const attrs = filterAttrs(type.spec, source.attrs);
  if (source.isLeaf) return [type.create(attrs)];
  return [type.create(attrs, convertChildren(ctx, source))];
}

function convertChildren(ctx: ConversionContext, source: PMNode): PMNode[] {
  const out: PMNode[] = [];
  source.forEach((child) => {
    out.push(...convertNode(ctx, child));
  });
  return out;
}

function convertDocument(ctx: ConversionContext, source: PMNode): PMNode {
  const type = ctx.target.nodes.doc;
  const children = convertChildren(ctx, source);
  const attrs = filterAttrs(type.spec, source.attrs);
  // Both schemas require `block+`; keep a fallback paragraph when degradation
  // removed every block (e.g. an empty unknown container).
  const content = children.length > 0 ? children : [ctx.target.nodes.paragraph.create()];
  return type.create(attrs, content);
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

/** Convert a document to another schema by explicit name/attribute mapping. */
export function convertDoc(
  doc: PMNode,
  direction: ConversionDirection,
  target: Schema,
): ConversionResult {
  const issues: ConversionIssue[] = [];
  const ctx: ConversionContext = { direction, target, issues };
  return { doc: convertDocument(ctx, doc), issues };
}

/** Markdown document -> editor document, preserving attachment metadata. */
export function mdDocToEditorDoc(doc: PMNode): ConversionResult {
  return convertDoc(doc, 'md-to-editor', editorSchema);
}

/** Editor document -> Markdown document, preserving attachment metadata. */
export function editorDocToMdDoc(doc: PMNode): ConversionResult {
  return convertDoc(doc, 'editor-to-md', mdSchema);
}

/**
 * Parse a note body and convert it into the editor schema.
 *
 * This is the entry point the editor should use instead of
 * `editorSchema.nodeFromJSON(mdDoc.toJSON())`; `issues` reports anything the
 * editor schema cannot model.
 */
export function markdownToEditorDoc(markdown: string): ConversionResult {
  return mdDocToEditorDoc(parseMarkdown(markdown));
}

/** Convert an editor document back to Markdown text, reporting degradations. */
export function editorDocToMarkdown(doc: PMNode): MarkdownConversionResult {
  const { doc: mdDoc, issues } = editorDocToMdDoc(doc);
  return { markdown: serializeMarkdown(mdDoc), issues };
}
