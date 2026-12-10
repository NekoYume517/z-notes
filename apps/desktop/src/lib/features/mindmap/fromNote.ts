/**
 * Markdown note -> simple-mind-map tree (node N24).
 *
 * The note Markdown is the single source of truth; this module only builds the
 * library's native node tree (`{ data: { text }, children: [] }`) from it. No
 * custom data format is introduced — the result is exactly what
 * `new MindMap({ data })` / `mindMap.setData()` expect.
 *
 * Supported note shapes
 * ---------------------
 * - Heading notes: `#`..`######` nest by level (the primary shape). The first
 *   heading (or an explicit `title`) becomes the root; deeper headings become
 *   descendants; equal/shallower levels become siblings.
 * - List notes: top-level unordered list items (`- `, `* `, `+ `) become the
 *   root's children, with deeper indentation nesting under the previous item.
 *   A lone `# title` above the list names the root.
 *
 * `detectNoteMode` chooses the dialect deterministically so the write-back
 * (`toNote`) can use the same one and stay faithful.
 */
import { createNode, type MindMapNode } from './types';

export type NoteMode = 'headings' | 'list';

export interface FromNoteOptions {
  /**
   * Input dialect. `auto` (default) uses headings when the note has more than a
   * single heading, a list when it is a lone title + top-level list (or a bare
   * list), and a single root otherwise.
   */
  mode?: NoteMode | 'auto';
  /** Root label to use when the note itself does not name one. */
  title?: string;
}

interface HeadingLine {
  level: number;
  text: string;
}

interface ListLine {
  indent: number;
  text: string;
}

const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const LIST_RE = /^(\s*)([-*+])\s+(.*)$/;
const TOP_LIST_RE = /^([-*+])\s+/;
const FENCE_RE = /^\s*(```|~~~)/;

function splitLines(markdown: string): string[] {
  return (markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
}

/** Collect ATX headings, ignoring anything inside fenced code blocks. */
function collectHeadings(lines: string[]): HeadingLine[] {
  const headings: HeadingLine[] = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = HEADING_RE.exec(line);
    if (match) {
      headings.push({ level: match[1].length, text: match[2].trim() });
    }
  }
  return headings;
}

/** Collect unordered list items with their indentation width (tabs -> 2 cols). */
function collectListItems(lines: string[]): ListLine[] {
  const items: ListLine[] = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (HEADING_RE.test(line)) continue;
    const match = LIST_RE.exec(line);
    if (match) {
      items.push({ indent: match[1].replace(/\t/g, '  ').length, text: match[3].trim() });
    }
  }
  return items;
}

/**
 * Decide which dialect a note uses. Exported so the component can render and
 * write back with the same shape.
 */
export function detectNoteMode(
  markdown: string,
  requested: NoteMode | 'auto' = 'auto',
): NoteMode {
  if (requested === 'headings' || requested === 'list') return requested;
  const lines = splitLines(markdown);
  const headings = collectHeadings(lines);
  const hasTopLevelList = lines.some((line) => TOP_LIST_RE.test(line));
  // A lone heading acting as a title above a top-level list => list dialect.
  if (hasTopLevelList && headings.length <= 1) return 'list';
  if (headings.length > 0) return 'headings';
  if (hasTopLevelList) return 'list';
  return 'headings';
}

function buildFromHeadings(headings: HeadingLine[], title?: string): MindMapNode {
  if (headings.length === 0) {
    return createNode(title?.trim() || '思维导图');
  }

  let root: MindMapNode;
  let startIndex: number;
  let rootLevel: number;
  if (title && title.trim()) {
    root = createNode(title.trim());
    startIndex = 0;
    rootLevel = 0; // every heading nests beneath the explicit title
  } else {
    root = createNode(headings[0].text || '思维导图');
    startIndex = 1;
    rootLevel = headings[0].level;
  }

  const stack: Array<{ level: number; node: MindMapNode }> = [{ level: rootLevel, node: root }];
  for (let i = startIndex; i < headings.length; i += 1) {
    const heading = headings[i];
    while (stack.length > 1 && stack[stack.length - 1].level >= heading.level) {
      stack.pop();
    }
    const parent = stack[stack.length - 1].node;
    const node = createNode(heading.text || '');
    parent.children.push(node);
    stack.push({ level: heading.level, node });
  }
  return root;
}

function buildFromList(lines: string[], title?: string): MindMapNode {
  const headings = collectHeadings(lines);
  const rootText = title?.trim() || headings[0]?.text || '思维导图';
  const root = createNode(rootText);

  const stack: Array<{ indent: number; node: MindMapNode }> = [{ indent: -1, node: root }];
  for (const item of collectListItems(lines)) {
    while (stack.length > 1 && stack[stack.length - 1].indent >= item.indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1].node;
    const node = createNode(item.text);
    parent.children.push(node);
    stack.push({ indent: item.indent, node });
  }
  return root;
}

/** Parse a Markdown note into a simple-mind-map node tree. */
export function fromNote(markdown: string, options: FromNoteOptions = {}): MindMapNode {
  const lines = splitLines(markdown);
  const mode = detectNoteMode(markdown, options.mode ?? 'auto');
  if (mode === 'list') {
    return buildFromList(lines, options.title);
  }
  return buildFromHeadings(collectHeadings(lines), options.title);
}

/**
 * Whether the note contains any block other than ATX headings.
 *
 * The mind-map tree only captures headings (and list items), so writing it back
 * would drop paragraphs, quotes, lists, tables and code blocks. The host uses
 * this to decide the entry mode:
 *
 * * `false` — a pure outline (only `#`…`######` headings and blank lines): the
 *   map may stay editable and write back.
 * * `true` — the note has body content: open the map read-only so the body is
 *   never rewritten to a heading-only skeleton.
 *
 * A fenced code block counts as body content even when empty (its fence lines
 * are not headings).
 */
export function hasBodyBeyondHeadings(markdown: string): boolean {
  let inFence = false;
  let sawFence = false;
  for (const line of splitLines(markdown)) {
    if (FENCE_RE.test(line)) {
      sawFence = true;
      inFence = !inFence;
      continue;
    }
    if (inFence) return true; // any line inside a code fence is body
    if (line.trim() === '') continue;
    if (HEADING_RE.test(line)) continue;
    return true; // paragraph / list / quote / table / rule / …
  }
  return sawFence;
}
