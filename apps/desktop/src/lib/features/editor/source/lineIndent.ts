/**
 * Source-mode line indentation helpers for Ctrl+] / Ctrl+[.
 *
 * The Markdown source view edits raw text, where nesting is expressed by
 * leading spaces. Only list lines are indented (ordinary paragraphs keep their
 * flush-left spelling instead of turning into indented code blocks). Nested
 * lists move by the previous item's content column so ordered markers such as
 * `1. ` and `10. ` stay valid; a selection moves together by one delta so its
 * internal hierarchy is preserved.
 */

export interface LineIndentEdit {
  from: number;
  to: number;
  insert: string;
}

interface DocLine {
  from: number;
  text: string;
  whitespace: string;
  width: number;
  /** Content column when the line starts with a list marker. */
  contentColumn: number | null;
}

const LIST_MARKER = /^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+|$)/;

function indentWidth(whitespace: string): number {
  let width = 0;
  for (const char of whitespace) width += char === '\t' ? 4 : 1;
  return width;
}

function parseDocLines(doc: string): DocLine[] {
  const lines: DocLine[] = [];
  let from = 0;
  for (const raw of doc.split('\n')) {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const whitespace = /^[ \t]*/.exec(text)?.[0] ?? '';
    const match = LIST_MARKER.exec(text);
    let contentColumn: number | null = null;
    if (match) {
      const gap = Math.min(Math.max(match[3].length, 1), 4);
      contentColumn = indentWidth(match[1]) + match[2].length + gap;
    }
    lines.push({
      from,
      text,
      whitespace,
      width: indentWidth(whitespace),
      contentColumn,
    });
    from += raw.length + 1;
  }
  return lines;
}

function lineIndexAt(doc: string, pos: number): number {
  const limit = Math.min(Math.max(pos, 0), doc.length);
  let index = 0;
  for (let i = 0; i < limit; i += 1) {
    if (doc[i] === '\n') index += 1;
  }
  return index;
}

function removedWhitespaceLength(whitespace: string, amount: number): number {
  let removed = 0;
  let index = 0;
  while (index < whitespace.length && removed < amount) {
    const width = whitespace[index] === '\t' ? 4 : 1;
    if (removed + width > amount) break;
    removed += width;
    index += 1;
  }
  return index;
}

/**
 * Compute text edits that indent (direction 1) or outdent (direction -1) the
 * selected Markdown lines. Returns an empty list when nothing can move (for
 * example, outside a list or on the first item of a list).
 */
export function computeLineIndentEdits(
  doc: string,
  from: number,
  to: number,
  direction: 1 | -1,
): LineIndentEdit[] {
  const start = Math.min(Math.max(from, 0), doc.length);
  const end = Math.min(Math.max(to, 0), doc.length);
  const lastPosition = end > start && doc[end - 1] === '\n' ? end - 1 : end;
  const firstIndex = lineIndexAt(doc, start);
  const lastIndex = lineIndexAt(doc, lastPosition);
  const lines = parseDocLines(doc);
  const selected: Array<{ line: DocLine; index: number }> = [];
  for (let index = firstIndex; index <= lastIndex && index < lines.length; index += 1) {
    const line = lines[index];
    if (line.text.trim().length > 0) selected.push({ line, index });
  }
  if (selected.length === 0) return [];

  const anchor = selected[0].line;
  if (anchor.contentColumn === null) return [];

  let delta = 0;
  if (direction > 0) {
    let target = anchor.width + 2;
    for (let index = selected[0].index - 1; index >= 0; index -= 1) {
      const candidate = lines[index];
      if (candidate.text.trim().length === 0) continue;
      if (candidate.contentColumn !== null && candidate.width <= anchor.width) {
        if (candidate.contentColumn > anchor.width) target = candidate.contentColumn;
        break;
      }
    }
    delta = target - anchor.width;
    if (delta <= 0) delta = 2;
  } else {
    if (anchor.width <= 0) return [];
    let target = 0;
    for (let index = selected[0].index - 1; index >= 0; index -= 1) {
      const candidate = lines[index];
      if (candidate.text.trim().length === 0) continue;
      if (candidate.contentColumn !== null && candidate.width < anchor.width) {
        target = candidate.width;
        break;
      }
    }
    delta = anchor.width - target;
    if (delta <= 0) return [];
  }

  const edits: LineIndentEdit[] = [];
  for (const { line } of selected) {
    if (direction > 0) {
      edits.push({
        from: line.from + line.whitespace.length,
        to: line.from + line.whitespace.length,
        insert: ' '.repeat(delta),
      });
    } else {
      const remove = removedWhitespaceLength(line.whitespace, delta);
      if (remove > 0) {
        edits.push({ from: line.from, to: line.from + remove, insert: '' });
      }
    }
  }
  return edits;
}
