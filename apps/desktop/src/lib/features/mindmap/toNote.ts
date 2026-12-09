/**
 * simple-mind-map tree -> Markdown note (node N24).
 *
 * The inverse boundary of `fromNote`: whatever the library currently holds is
 * written back as Markdown so the note stays the single source of truth. The
 * library's tree shape (`{ data: { text }, children: [] }`) is read directly;
 * extra library props (uid, expand, style…) are ignored.
 *
 * Two output dialects mirror `fromNote`:
 * - `headings` (default) — depth 0 -> `#`, depth 1 -> `##`, … capped at `######`.
 * - `list` — the root becomes a `# title` line, children become a nested
 *   unordered list.
 */
import type { MindMapNode } from './types';

export interface ToNoteOptions {
  style?: 'headings' | 'list';
  /** Line ending for the emitted note; defaults to LF. */
  eol?: '\n' | '\r\n';
}

const HTML_ENTITY: Array<[RegExp, string]> = [
  [/&nbsp;/gi, ' '],
  [/&lt;/gi, '<'],
  [/&gt;/gi, '>'],
  [/&quot;/gi, '"'],
  [/&#39;/gi, "'"],
  [/&amp;/gi, '&'],
];

/**
 * Node label as Markdown-safe plain text. The RichText plugin stores HTML in
 * `data.text`; flatten it to text so headings/lists stay valid Markdown.
 */
function plainText(node: MindMapNode): string {
  const raw = typeof node?.data?.text === 'string' ? node.data.text : '';
  const trimmed = raw.trim();
  let text = trimmed;
  if (/<[a-z][\s\S]*>/i.test(trimmed)) {
    text = trimmed.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '');
    for (const [pattern, replacement] of HTML_ENTITY) {
      text = text.replace(pattern, replacement);
    }
  }
  return text.replace(/\s+/g, ' ').trim();
}

function childrenOf(node: MindMapNode): MindMapNode[] {
  return Array.isArray(node?.children) ? node.children : [];
}

function toHeadings(root: MindMapNode): string[] {
  const lines: string[] = [];
  const walk = (node: MindMapNode, depth: number): void => {
    const level = Math.min(depth + 1, 6);
    lines.push(`${'#'.repeat(level)} ${plainText(node)}`.trimEnd());
    for (const child of childrenOf(node)) walk(child, depth + 1);
  };
  walk(root, 0);
  return lines;
}

function toList(root: MindMapNode): string[] {
  const lines: string[] = [`# ${plainText(root)}`.trimEnd()];
  const walk = (node: MindMapNode, depth: number): void => {
    for (const child of childrenOf(node)) {
      lines.push(`${'  '.repeat(depth)}- ${plainText(child)}`.trimEnd());
      walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return lines;
}

/** Serialize a simple-mind-map node tree back to a Markdown note. */
export function toNote(root: MindMapNode, options: ToNoteOptions = {}): string {
  if (!root || typeof root !== 'object') return '';
  const style = options.style ?? 'headings';
  const eol = options.eol ?? '\n';
  const lines = style === 'list' ? toList(root) : toHeadings(root);
  return `${lines.join(eol)}${eol}`;
}