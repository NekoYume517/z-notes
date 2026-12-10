/**
 * Markdown -> whiteboard sections (N35 rework).
 *
 * A whiteboard card anchors to a *section* of the note's Markdown — a heading
 * and the content beneath it, or the leading "正文" section before the first
 * heading. Section identity is structural (heading title path + occurrence), so
 * it survives the editor's wholesale body save, which replaces every block row
 * and mints a new block uid. See `crates/znotes-core/src/db/whiteboard.rs`
 * (`sections_of`), whose algorithm this mirrors **exactly**: the same Markdown
 * must yield the same anchor strings on both sides, or a saved card would not
 * resolve back to its section.
 *
 * Pure (no DOM, no IPC), so the layout rules are testable and the view can
 * memoise per Markdown string.
 */

import type { Section } from './types';

/** Separator between heading-path parts inside an anchor key (U+001F). */
export const ANCHOR_PATH_SEP = '\u001f';

/** Anchor key of the synthetic section holding text before the first heading. */
export const BODY_ANCHOR = 'section:body#0';

interface Line {
  /** Line text without its trailing newline (CR stripped). */
  text: string;
  /** UTF-16 start index of the line in the source string. */
  start: number;
}

/** Split a document into lines with their start offsets. */
function splitLines(markdown: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start <= markdown.length) {
    const newline = markdown.indexOf('\n', start);
    if (newline === -1) {
      lines.push({ text: markdown.slice(start), start });
      break;
    }
    lines.push({ text: markdown.slice(start, newline), start });
    start = newline + 1;
  }
  return lines;
}

/**
 * Where the body begins, skipping a leading `---` frontmatter block.
 *
 * Mirrors the core frontmatter scanner for the common case: a document whose
 * first line is `---` skips to the line after the next `---`. Anything else is
 * body from index 0.
 */
function bodyStartOffset(lines: readonly Line[]): number {
  if (lines.length === 0) return 0;
  if (lines[0].text.trim() !== '---') return 0;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].text.trim() === '---') {
      const closing = lines[index].start + lines[index].text.length;
      // Skip the newline after the closing delimiter if present.
      return lines[index + 1] ? closing + 1 : closing;
    }
  }
  return 0;
}

interface HeadingLine {
  /** 1..=6. */
  level: number;
  /** Cleaned heading text. */
  text: string;
  /** Index into `lines`. */
  lineIndex: number;
}

/** Clean a heading's text the way the core parser does (trim, drop closing #s). */
function cleanHeadingText(rest: string): string {
  const trimmed = rest.trim();
  const withoutHashes = trimmed.replace(/#+$/, '');
  if (withoutHashes.length !== trimmed.length) {
    const tail = withoutHashes.slice(-1);
    if (withoutHashes.length === 0 || tail === ' ' || tail === '\t') {
      return withoutHashes.trimEnd();
    }
  }
  return trimmed;
}

/** Parse one line as an ATX heading, or `null`. */
function parseHeadingLine(line: string): { level: number; text: string } | null {
  const text = line.replace(/\r$/, '');
  let index = 0;
  while (index < text.length && text[index] === ' ') index += 1;
  // Four or more leading spaces is an indented code block, not a heading.
  if (index > 3) return null;
  let level = 0;
  while (index + level < text.length && text[index + level] === '#') level += 1;
  if (level === 0 || level > 6) return null;
  const after = index + level;
  if (after < text.length && text[after] !== ' ' && text[after] !== '\t') return null;
  return { level, text: cleanHeadingText(text.slice(after)) };
}

/**
 * Split Markdown into whiteboard sections.
 *
 * Returns the leading body section (when there is text before the first
 * heading, or when the document has no headings at all) followed by one section
 * per ATX heading. Empty sections (a heading with nothing beneath it) are kept:
 * they are still cards.
 */
export function sectionsOf(markdown: string): Section[] {
  const source = markdown ?? '';
  const lines = splitLines(source);
  const bodyStart = bodyStartOffset(lines);
  const bodyLines = lines.filter((line) => line.start >= bodyStart);

  const headings: HeadingLine[] = [];
  bodyLines.forEach((line, index) => {
    // `index` indexes `bodyLines`, which is what section slicing uses below.
    const parsed = parseHeadingLine(line.text);
    if (parsed) headings.push({ level: parsed.level, text: parsed.text, lineIndex: index });
  });

  const sections: Section[] = [];

  const firstHeadingIndex = headings.length > 0 ? headings[0].lineIndex : bodyLines.length;
  const leading = bodyLines
    .slice(0, firstHeadingIndex)
    .map((line) => line.text)
    .join('\n')
    .trim();
  if (leading.length > 0 || headings.length === 0) {
    sections.push({ anchor: BODY_ANCHOR, level: 0, title: '正文', text: leading });
  }

  const stack: Array<{ level: number; text: string }> = [];
  const counts = new Map<string, number>();

  headings.forEach((heading, position) => {
    const nextLineIndex =
      position + 1 < headings.length ? headings[position + 1].lineIndex : bodyLines.length;
    const text = bodyLines
      .slice(heading.lineIndex + 1, nextLineIndex)
      .map((line) => line.text)
      .join('\n')
      .trim();

    while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) {
      stack.pop();
    }
    const parts: string[] = stack.map((item) => `${item.level}:${item.text}`);
    parts.push(`${heading.level}:${heading.text}`);
    const pathKey = parts.join(ANCHOR_PATH_SEP);

    const occurrence = counts.get(pathKey) ?? 0;
    counts.set(pathKey, occurrence + 1);
    const anchor = `section:${pathKey}#${occurrence}`;

    stack.push({ level: heading.level, text: heading.text });
    sections.push({ anchor, level: heading.level, title: heading.text, text });
  });

  return sections;
}
