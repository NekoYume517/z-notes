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
 * `md/toEditor.ts` (N54) also moves documents between the schemas, but it is
 * the *save* adapter: it intentionally degrades editor-only blocks (a task
 * list or table becomes a text paragraph) because the Markdown schema has no
 * node for them. Source mode cannot accept that — switching views must not
 * destroy a checklist — so this module adds the two conversions above around
 * the same name/attribute mapping instead of calling `convertDoc`.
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
 * one blank line, list markers become `-` / `.`, fences become ``````, and a
 * table's alignment row becomes `---` because the editor schema stores no
 * alignment. Raw HTML and footnote definitions come back as text paragraphs;
 * both are reported in `issues`.
 *
 * Module boundary: imported only by the source-mode feature (itself lazily
 * loaded), never by the first-paint bundle.
 */
import type { Mark, Node as PMNode } from 'prosemirror-model';

import { editorSchema } from '../schema';
import { mdSchema, parseMarkdown } from '../md/parse';
import { serializeMarkdown } from '../md/serialize';

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

export type SourceIssueKind = 'unknown_node' | 'unknown_mark' | 'raw_block' | 'html_block';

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
      return [mdSchema.nodes.hard_break.create()];
    case 'image':
      return [mdSchema.nodes.image.create(filterAttrs(mdSchema.nodes.image.spec, node.attrs))];
    case 'attachment':
      return [mdSchema.nodes.attachment.create(filterAttrs(mdSchema.nodes.attachment.spec, node.attrs))];
    default:
      return [];
  }
}

function toMdBlocks(node: PMNode, issues: SourceIssue[]): PMNode[] {
  const out: PMNode[] = [];
  node.forEach((child) => out.push(...toMdBlock(child, issues)));
  return out;
}

function toMdBlock(node: PMNode, issues: SourceIssue[]): PMNode[] {
  switch (node.type.name) {
    case 'paragraph':
      return [mdSchema.nodes.paragraph.create(null, inlineOf(node))];
    case 'heading':
      return [
        mdSchema.nodes.heading.create(
          { level: clampHeadingLevel(Number(node.attrs.level)) },
          inlineOf(node),
        ),
      ];
    case 'blockquote':
      return [mdSchema.nodes.blockquote.create(null, nonEmptyMdBlocks(node, issues))];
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
      return [mdSchema.nodes.list_item.create(null, nonEmptyMdBlocks(node, issues))];
    case 'task_list':
      return [taskListToMd(node, issues)];
    case 'code_block':
      return [codeBlockToMd(node)];
    case 'hr':
      return [mdSchema.nodes.hr.create()];
    case 'table':
      return [mdSchema.nodes.raw_block.create({ value: tableToGfm(node) })];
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
    items.push(mdSchema.nodes.list_item.create(null, nonEmptyMdBlocks(item, issues)));
  });
  return items;
}

/**
 * A task list is written as a GFM task list: a bullet item whose first
 * paragraph starts with `[ ] ` / `[x] `. Anything after that paragraph keeps
 * its own block structure, so nested lists survive.
 */
function taskListToMd(node: PMNode, issues: SourceIssue[]): PMNode {
  const items: PMNode[] = [];
  node.forEach((item) => {
    const checked = item.attrs.checked === true;
    const blocks = nonEmptyMdBlocks(item, issues);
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
    items.push(mdSchema.nodes.list_item.create(null, blocks));
  });
  return mdSchema.nodes.bullet_list.create({ marker: '-' }, items);
}

function codeBlockToMd(node: PMNode): PMNode {
  const text = node.textContent;
  return mdSchema.nodes.code_block.create(
    { params: String(node.attrs.params ?? ''), fence: '```' },
    text.length > 0 ? mdSchema.text(text) : undefined,
  );
}

function clampHeadingLevel(level: number): number {
  if (!Number.isFinite(level)) return 1;
  return Math.min(6, Math.max(1, Math.trunc(level)));
}

function textLines(text: string): PMNode[] {
  if (text.length === 0) return [];
  return [mdSchema.text(text)];
}

/* -------------------------------------------------------------------------- */
/* Table -> GFM                                                                */
/* -------------------------------------------------------------------------- */

/** Render an editor table as a GFM pipe table (header row first). */
function tableToGfm(table: PMNode): string {
  const rows: string[][] = [];
  table.forEach((row) => {
    const cells: string[] = [];
    row.forEach((cell) => cells.push(cellToMarkdown(cell)));
    rows.push(cells);
  });
  if (rows.length === 0) return '';
  const width = Math.max(1, ...rows.map((row) => row.length));
  const padded = rows.map((row) => {
    const copy = row.slice(0, width);
    while (copy.length < width) copy.push('');
    return copy;
  });
  const lines = [
    gfmRow(padded[0]),
    gfmRow(padded[0].map(() => '---')),
    ...padded.slice(1).map((row) => gfmRow(row)),
  ];
  return lines.join('\n');
}

function gfmRow(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`;
}

/** Serialize one cell's blocks as inline Markdown, joined with `<br>`. */
function cellToMarkdown(cell: PMNode): string {
  const parts: string[] = [];
  cell.forEach((block) => {
    if (block.type.name === 'paragraph') {
      const paragraph = mdSchema.nodes.paragraph.create(null, inlineOf(block));
      const doc = mdSchema.nodes.doc.create(null, [paragraph]);
      parts.push(serializeMarkdown(doc).replace(/\n$/, ''));
    } else {
      parts.push(block.textContent);
    }
  });
  return escapeCell(parts.join('<br>'));
}

function escapeCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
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
    return [editorSchema.text(node.text ?? '', toEditorMarks(node.marks, issues))];
  }
  switch (node.type.name) {
    case 'hard_break':
      return [editorSchema.nodes.hard_break.create()];
    case 'image':
      return [editorSchema.nodes.image.create(filterAttrs(editorSchema.nodes.image.spec, node.attrs))];
    case 'attachment':
      return [
        editorSchema.nodes.attachment.create(
          filterAttrs(editorSchema.nodes.attachment.spec, node.attrs),
        ),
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
  node.forEach((child) => out.push(...toEditorBlock(child, issues)));
  return out;
}

function toEditorBlock(node: PMNode, issues: SourceIssue[]): PMNode[] {
  switch (node.type.name) {
    case 'paragraph': {
      // A single-row pipe table is still a paragraph to markdown-it (it needs a
      // body row to emit a table token), so recognise it here as well.
      const table = parseGfmTable(paragraphLines(node), issues);
      if (table) return [table];
      return [editorSchema.nodes.paragraph.create(null, editorInlineOf(node, issues))];
    }
    case 'heading':
      return [
        editorSchema.nodes.heading.create(
          { level: clampHeadingLevel(Number(node.attrs.level)) },
          editorInlineOf(node, issues),
        ),
      ];
    case 'blockquote':
      return [editorSchema.nodes.blockquote.create(null, nonEmptyEditorBlocks(node, issues))];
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
    case 'hr':
      return [editorSchema.nodes.hr.create()];
    case 'raw_block': {
      const value = String(node.attrs.value ?? '');
      const table = parseGfmTable(value, issues);
      if (table) return [table];
      issues.push({ kind: 'raw_block', name: 'raw_block', text: value });
      return [paragraphOfLines(value)];
    }
    case 'html_block': {
      const value = String(node.attrs.value ?? '');
      issues.push({ kind: 'html_block', name: 'html_block', text: value });
      return [paragraphOfLines(value)];
    }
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
function bulletListToEditor(node: PMNode, issues: SourceIssue[]): PMNode {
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
        inline.push(editorSchema.text(rest, toEditorMarks(child.marks, issues)));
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

function parseGfmTable(value: string, issues: SourceIssue[]): PMNode | null {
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
  rowCells.forEach((cells, rowIndex) => {
    const normalized = header.map((_, column) => cells[column] ?? '');
    const cellNodes = normalized.map((cellText) => {
      const type =
        rowIndex === 0 ? editorSchema.nodes.table_header : editorSchema.nodes.table_cell;
      return type.create(null, [editorSchema.nodes.paragraph.create(null, cellInline(cellText, issues))]);
    });
    rows.push(editorSchema.nodes.table_row.create(null, cellNodes));
  });
  return editorSchema.nodes.table.create(null, rows);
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

/** Parse a cell's inline Markdown; `<br>` separates the blocks we joined. */
function cellInline(text: string, issues: SourceIssue[]): PMNode[] {
  const segments = text.split(/<br\s*\/?>/i);
  const out: PMNode[] = [];
  segments.forEach((segment, index) => {
    if (index > 0) out.push(editorSchema.nodes.hard_break.create());
    const trimmed = segment.trim();
    if (trimmed.length === 0) return;
    const blocks = toEditorBlocks(parseMarkdown(trimmed), issues);
    const paragraph = blocks.find((block) => block.type === editorSchema.nodes.paragraph);
    if (paragraph) {
      paragraph.forEach((child) => out.push(child));
    } else {
      out.push(editorSchema.text(trimmed));
    }
  });
  return out;
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

/** Editor document -> Markdown source text (the source view's content). */
export function editorDocToSourceMarkdown(doc: PMNode): MarkdownResult {
  const issues: SourceIssue[] = [];
  const blocks = toMdBlocks(doc, issues);
  const mdDoc = mdSchema.nodes.doc.create(
    null,
    blocks.length > 0 ? blocks : [mdSchema.nodes.paragraph.create()],
  );
  return { markdown: serializeMarkdown(mdDoc), issues };
}

/** Markdown source text -> editor document (the document to write back). */
export function sourceMarkdownToEditorDoc(markdown: string): EditorDocResult {
  const issues: SourceIssue[] = [];
  const blocks = toEditorBlocks(parseMarkdown(markdown), issues);
  return {
    doc: editorSchema.nodes.doc.create(
      null,
      blocks.length > 0 ? blocks : [editorSchema.nodes.paragraph.create()],
    ),
    issues,
  };
}

/**
 * Serialize either document flavour: a Markdown-schema document is written
 * directly, an editor document goes through the bridge above.
 */
export function docToSourceMarkdown(doc: PMNode): MarkdownResult {
  if (doc.type.schema === mdSchema) {
    return { markdown: serializeMarkdown(doc), issues: [] };
  }
  return editorDocToSourceMarkdown(doc);
}
