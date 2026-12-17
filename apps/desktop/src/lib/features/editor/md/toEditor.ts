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
 *   non-table md `raw_block`) becomes one paragraph
 *   holding its text (lines separated by hard breaks) and is recorded in
 *   {@link ConversionResult.issues}. Unknown marks are dropped but likewise
 *   recorded, so a caller can surface the degradation. An md `html_block` is
 *   not degraded: the editor schema carries it verbatim (see
 *   `editorSchema.nodes.html_block`) so raw HTML round-trips byte-for-byte.
 *
 * Known conversion losses, documented rather than silent:
 *
 * * the editor schema has no `blankBefore`, so block spacing normalises to the
 *   Markdown schema's default (one blank line) on the way back. Inside a list
 *   item the adapter derives spacing from the block structure instead (see
 *   `mdListItemChildren`), so two paragraphs stay two;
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
 * be re-parsed as a different block. Trailing whitespace is stripped and soft
 * line breaks keep the source bytes instead of two trailing spaces. The
 * fallback is *not* escaped here: the serializer escapes block starts for every
 * paragraph (`md/serialize.ts`), which keeps the degradation a fixed point
 * even though markdown-it consumes the backslash on the next parse. Nested
 * `attachment` / `image` atoms are written out in their Markdown form
 * (`[file](href)`, `![alt](src)`) instead of vanishing with `textContent`.
 *
 * Module boundary: like `./parse` and `./serialize`, this module is only
 * loaded lazily when a note is opened and never from the first-paint bundle.
 */
import type { Attrs, Mark, Node as PMNode, Schema } from 'prosemirror-model';

import { editorSchema } from '../schema';
import { parseTableSidecar, type TableLayout } from '../tableLayout';
import { bulletListToEditor, isTaskList, parseGfmTable, tableToGfm, taskListToMd, type SourceIssue } from '../source/convert';
import {
  renderImageMarkdown,
  renderLinkMarkdown,
  stripWidthRef,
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
 * Split fallback text on newlines so a degraded block stays readable.
 *
 * Two normalisations make the fallback a fixed point: trailing whitespace is
 * stripped (the same rule as `source/convert.ts`'s `paragraphOfLines`), and the
 * break is a *soft* hard break, which the serializer spells as a plain newline
 * instead of two trailing spaces. Block-marker escaping is deliberately *not*
 * done here: `md/serialize.ts` escapes every paragraph line, so the protection
 * survives the parse that strips the backslash and cannot double up.
 */
function inlineContent(schema: Schema, text: string): PMNode[] {
  if (text.length === 0) return [];
  const out: PMNode[] = [];
  text.split('\n').forEach((line, index) => {
    if (index > 0) out.push(schema.nodes.hard_break.create({ soft: true }));
    const normalized = line.replace(/[ \t]+$/, '');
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
  return stripWidthRef(href).split(/[\\/]/).pop() ?? href;
}

/**
 * Remove line breaks and surrounding whitespace from a run of inline nodes
 * that sat next to an attachment before it was split onto its own line. The
 * original text keeps its marks and wording; only the boundary whitespace
 * (for example the soft-break newline between two attachment links) goes.
 */
function trimAttachmentRun(run: PMNode[], schema: Schema): void {
  const trimStart = (): void => {
    while (run.length > 0) {
      const first = run[0];
      if (first.type.name === 'hard_break') {
        run.shift();
        continue;
      }
      if (first.isText) {
        const text = first.text ?? '';
        const trimmed = text.replace(/^\s+/, '');
        if (trimmed.length === 0) {
          run.shift();
          continue;
        }
        if (trimmed !== text) run[0] = schema.text(trimmed, first.marks);
      }
      return;
    }
  };
  const trimEnd = (): void => {
    while (run.length > 0) {
      const last = run[run.length - 1];
      if (last.type.name === 'hard_break') {
        run.pop();
        continue;
      }
      if (last.isText) {
        const text = last.text ?? '';
        const trimmed = text.replace(/\s+$/, '');
        if (trimmed.length === 0) {
          run.pop();
          continue;
        }
        if (trimmed !== text) run[run.length - 1] = schema.text(trimmed, last.marks);
      }
      return;
    }
  };
  trimStart();
  trimEnd();
}

/**
 * Split an editor paragraph so every attachment card occupies its own
 * paragraph ("one file, one line"). Text or other inline content before,
 * between and after attachments becomes ordinary paragraphs with the same
 * content and marks; boundary line breaks/whitespace are removed so the
 * preceding line's formatting is untouched.
 */
export function splitAttachmentParagraph(schema: Schema, paragraph: PMNode): PMNode[] {
  if (paragraph.type.name !== 'paragraph') return [paragraph];
  let hasAttachment = false;
  paragraph.forEach((child) => {
    if (child.type.name === 'attachment') hasAttachment = true;
  });
  if (!hasAttachment) return [paragraph];

  const blocks: PMNode[] = [];
  let run: PMNode[] = [];
  const flushRun = (): void => {
    trimAttachmentRun(run, schema);
    if (run.length > 0) blocks.push(schema.nodes.paragraph.create(null, run));
    run = [];
  };
  paragraph.forEach((child) => {
    if (child.type.name === 'attachment') {
      flushRun();
      blocks.push(schema.nodes.paragraph.create(null, [child]));
    } else {
      run.push(child);
    }
  });
  flushRun();
  return blocks.length > 0 ? blocks : [schema.nodes.paragraph.create()];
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

  const name = source.type.name;
  if (ctx.target === editorSchema && name === 'bullet_list' && isTaskList(source)) {
    const issues: SourceIssue[] = [];
    const converted = bulletListToEditor(source, issues);
    if (converted) {
      for (const issue of issues) {
        ctx.issues.push({ ...issue, kind: issue.kind === 'unknown_mark' ? 'unknown_mark' : 'unknown_node' });
      }
      return [converted];
    }
  }
  if (ctx.target === mdSchema) {
    if (name === 'table') return [mdSchema.nodes.raw_block.create({ value: tableToGfm(source) })];
    if (name === 'task_list') {
      const issues: SourceIssue[] = [];
      const list = taskListToMd(source, issues);
      for (const issue of issues) {
        ctx.issues.push({ ...issue, kind: issue.kind === 'unknown_mark' ? 'unknown_mark' : 'unknown_node' });
      }
      return [list];
    }
  }

  const type = ctx.target.nodes[name];
  if (!type) return degradeNode(ctx, source);

  const attrs = filterAttrs(type.spec, source.attrs);
  if (source.isLeaf) return [type.create(attrs)];
  const children = convertChildren(ctx, source);
  if (ctx.direction === 'editor-to-md' && source.type.name === 'list_item') {
    return [type.create({ ...attrs, parsed: true }, mdListItemChildren(children))];
  }
  const built = type.create(attrs, children);
  if (ctx.target === editorSchema && name === 'paragraph') {
    return splitAttachmentParagraph(editorSchema, built);
  }
  return [built];
}

/**
 * State the block spacing the Markdown serializer needs inside one list item.
 *
 * The editor schema has no spacing attribute, so the adapter derives it from
 * the block structure: every block after the first is preceded by a blank line,
 * which keeps two paragraphs separate (`- first\n\n  second`). A nested list is
 * the exception — it conventionally sits directly under the paragraph above it
 * (`- first\n  - nested`).
 *
 * The item itself is marked `parsed` (an attribute only the Markdown schema
 * has) so `serializeListItem` reads these values instead of the programmatic
 * compact default. Without it the production save path — which runs through
 * this adapter, not the source bridge — always wrote list items compactly and
 * merged their second paragraph into a soft line break.
 */
function mdListItemChildren(children: PMNode[]): PMNode[] {
  return children.map((child, index) => {
    if (index === 0) return child;
    const nestedList =
      child.type.name === 'bullet_list' || child.type.name === 'ordered_list';
    return child.type.create(
      { ...child.attrs, blankBefore: !nestedList },
      child.content,
      child.marks,
    );
  });
}

function convertChildren(ctx: ConversionContext, source: PMNode): PMNode[] {
  const out: PMNode[] = [];
  const children: PMNode[] = [];
  source.forEach((child) => children.push(child));
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (ctx.target === editorSchema && child.type.name === 'raw_block') {
      // A GFM table followed by our layout sidecar comment (an md html_block)
      // becomes one table node carrying the widths/heights.
      const next = children[i + 1];
      const layout: TableLayout | null =
        next && next.type.name === 'html_block'
          ? parseTableSidecar(String(next.attrs.value ?? ''))
          : null;
      const issues: SourceIssue[] = [];
      const converted = parseGfmTable(String(child.attrs.value ?? ''), issues, layout);
      if (converted) {
        for (const issue of issues) {
          ctx.issues.push({
            ...issue,
            kind: issue.kind === 'unknown_mark' ? 'unknown_mark' : 'unknown_node',
          });
        }
        out.push(converted);
        if (layout !== null) i += 1;
        continue;
      }
    }
    out.push(...convertNode(ctx, child));
  }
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
