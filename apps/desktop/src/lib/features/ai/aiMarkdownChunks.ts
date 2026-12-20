/**
 * Split Markdown into independently renderable top-level chunks.
 *
 * Streaming replies arrive a few characters at a time. Re-parsing and
 * re-rendering the whole answer on every tick is O(n²) work (and repeatedly
 * re-highlights every growing code block). Splitting at safe top-level blank
 * lines lets completed blocks stay memoized while only the live tail is parsed
 * again.
 *
 * A boundary is only placed where CommonMark definitely starts a new
 * top-level block: outside fenced code, after a blank line, and before a line
 * that cannot continue a list, blockquote, indented code block or table.
 * Documents with link reference definitions are kept as one chunk because
 * references can cross block boundaries.
 */

interface Fence {
  char: string;
  length: number;
}

function fenceOpen(line: string): Fence | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  // A backtick fence's info string may not contain backticks.
  if (match[1][0] === '`' && match[2].includes('`')) return null;
  return { char: match[1][0], length: match[1].length };
}

function fenceClose(line: string, fence: Fence): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!match && match[1][0] === fence.char && match[1].length >= fence.length;
}

function isListMarker(line: string): boolean {
  return /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(line);
}

function isLinkReferenceDefinition(line: string): boolean {
  return /^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S/.test(line);
}

/**
 * Split `text` into chunks whose concatenation is exactly `text`. Returns a
 * single chunk when no safe boundary exists.
 */
export function splitMarkdownChunks(text: string): string[] {
  if (!text) return [''];
  if (/^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S/m.test(text)) return [text];

  const boundaries: number[] = [];
  let pos = 0;
  let fence: Fence | null = null;
  let blankNext = -1;
  let sawNonBlank = false;

  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(pos, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const nextPos = nl === -1 ? text.length : nl + 1;

    if (fence) {
      if (fenceClose(line, fence)) fence = null;
      blankNext = -1;
      sawNonBlank = true;
      pos = nextPos;
      continue;
    }

    if (line.trim() === '') {
      blankNext = nextPos;
      pos = nextPos;
      continue;
    }

    const open = fenceOpen(line);
    if (open) fence = open;

    if (blankNext !== -1) {
      const indented = /^[ \t]/.test(line);
      const continuesList = isListMarker(line);
      const continuesQuote = line.startsWith('>');
      const continuesTable = line.startsWith('|');
      const linkDefinition = isLinkReferenceDefinition(line);
      if (
        sawNonBlank &&
        !indented &&
        !continuesList &&
        !continuesQuote &&
        !continuesTable &&
        !linkDefinition &&
        blankNext > 0 &&
        blankNext < text.length
      ) {
        boundaries.push(blankNext);
      }
      blankNext = -1;
    }
    sawNonBlank = true;
    pos = nextPos;
  }

  if (boundaries.length === 0) return [text];
  const chunks: string[] = [];
  let start = 0;
  for (const boundary of boundaries) {
    if (boundary > start) {
      chunks.push(text.slice(start, boundary));
      start = boundary;
    }
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks.length > 0 ? chunks : [text];
}
