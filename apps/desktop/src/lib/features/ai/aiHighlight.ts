/**
 * Lightweight syntax highlighting for AI chat code blocks.
 *
 * Uses the same highlight.js common bundle + language normalisation as the
 * editor, but returns plain UTF-16 ranges instead of HTML so the React
 * renderer can emit escaped <span> elements (no dangerouslySetInnerHTML, no
 * XSS surface from model output).
 */
import hljs from 'highlight.js/lib/common';
import { highlightLanguageFor, isPlainTextLanguage } from '../editor/codeLanguages';

export interface AiCodeRange {
  from: number;
  to: number;
  classes: readonly string[];
}

const CACHE_LIMIT = 80;
const cache = new Map<string, readonly AiCodeRange[]>();

const HTML_TOKEN =
  /<\/?span\b[^>]*>|&(?:[a-zA-Z][a-zA-Z0-9]*|#\d+|#[xX][0-9a-fA-F]+);|&|[^<&]+/g;

/** Decode the HTML entities highlight.js emits (plus numeric references). */
function decodeEntity(entity: string): string {
  switch (entity) {
    case '&amp;':
      return '&';
    case '&lt;':
      return '<';
    case '&gt;':
      return '>';
    case '&quot;':
      return '"';
    case '&#x27;':
    case '&#39;':
      return "'";
    case '&nbsp;':
      return ' ';
    default:
      break;
  }
  const numeric = /^&#(?:[xX]([0-9a-fA-F]+)|(\d+));$/.exec(entity);
  if (numeric) {
    const code = numeric[1] ? Number.parseInt(numeric[1], 16) : Number.parseInt(numeric[2], 10);
    if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
      try {
        return String.fromCodePoint(code);
      } catch {
        return entity;
      }
    }
  }
  return entity;
}

/**
 * Convert highlight.js HTML into plain UTF-16 ranges by scanning the string.
 *
 * The previous implementation assigned the HTML to an off-screen element and
 * walked the resulting DOM; a 90 KB code block created ~7k detached nodes on
 * every streaming tick. Scanning the string is allocation-light, needs no DOM
 * (so it also works in jsdom / workers) and keeps exact entity-decoded offsets.
 */
function htmlToRanges(html: string, expectedLength: number): AiCodeRange[] {
  if (html === '') return [];
  const ranges: AiCodeRange[] = [];
  const stack: Array<readonly string[]> = [];
  let offset = 0;
  let match: RegExpExecArray | null;
  HTML_TOKEN.lastIndex = 0;
  while ((match = HTML_TOKEN.exec(html)) !== null) {
    const token = match[0];
    if (token.startsWith('<')) {
      if (token.startsWith('</')) {
        stack.pop();
        continue;
      }
      const classMatch = /class="([^"]*)"/.exec(token);
      const own = classMatch ? classMatch[1].split(/\s+/).filter(Boolean) : [];
      const inherited = stack.length > 0 ? stack[stack.length - 1] : [];
      stack.push(own.length > 0 ? own : inherited);
      continue;
    }
    const text = token.startsWith('&') ? decodeEntity(token) : token;
    const length = text.length;
    if (length === 0) continue;
    const classes = stack.length > 0 ? stack[stack.length - 1] : [];
    if (classes.length > 0) {
      const from = Math.min(offset, expectedLength);
      const to = Math.min(offset + length, expectedLength);
      if (to > from) {
        const previous = ranges[ranges.length - 1];
        // Adjacent text/entity tokens within one span form one range.
        if (previous && previous.to === from && previous.classes === classes) {
          ranges[ranges.length - 1] = { from: previous.from, to, classes };
        } else {
          ranges.push({ from, to, classes });
        }
      }
    }
    offset += length;
  }
  return ranges;
}

/** Cache key for a highlight request, or null when nothing should be highlighted. */
function cacheKey(code: string, language: string | null | undefined): string | null {
  if (code === '' || isPlainTextLanguage(language)) return null;
  const resolved = highlightLanguageFor(language);
  if (resolved === '' || !hljs.getLanguage(resolved)) return null;
  return `${resolved}\u0000${code}`;
}

function storeRanges(key: string, ranges: readonly AiCodeRange[]): void {
  if (cache.has(key)) cache.delete(key);
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, ranges);
}

/**
 * Return previously computed ranges without doing any work. Lets a code card
 * render highlighted output synchronously on remount / reopen while fresh
 * blocks can defer their first highlight off the critical path.
 */
export function peekAiHighlight(
  code: string,
  language: string | null | undefined,
): readonly AiCodeRange[] | null {
  const key = cacheKey(code, language);
  if (key === null) return [];
  const cached = cache.get(key);
  if (!cached) return null;
  cache.delete(key);
  cache.set(key, cached);
  return cached;
}

/** Highlight `code` for `language` into non-overlapping text ranges. */
export function highlightAiCode(code: string, language: string | null | undefined): readonly AiCodeRange[] {
  const key = cacheKey(code, language);
  if (key === null) return [];
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const resolved = highlightLanguageFor(language);
  let ranges: readonly AiCodeRange[] = [];
  try {
    const result = hljs.highlight(code, { language: resolved, ignoreIllegals: true });
    ranges = htmlToRanges(result.value, code.length);
  } catch {
    ranges = [];
  }
  storeRanges(key, ranges);
  return ranges;
}

/** Test helper: drop memoized highlight results. */
export function clearAiHighlightCache(): void {
  cache.clear();
}
