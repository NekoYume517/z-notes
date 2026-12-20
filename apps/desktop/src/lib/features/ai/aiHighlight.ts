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

function htmlToRanges(html: string, expectedLength: number): AiCodeRange[] {
  if (html === '' || typeof document === 'undefined') return [];
  const container = document.createElement('div');
  container.innerHTML = html;
  const ranges: AiCodeRange[] = [];
  let offset = 0;
  const walk = (node: Node, inherited: readonly string[]): void => {
    if (node.nodeType === 3) {
      const text = node.nodeValue ?? '';
      if (text.length === 0) return;
      if (inherited.length > 0) {
        const from = Math.min(offset, expectedLength);
        const to = Math.min(offset + text.length, expectedLength);
        if (to > from) ranges.push({ from, to, classes: inherited });
      }
      offset += text.length;
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const own = Array.from(element.classList ?? []).filter(Boolean);
    const classes = own.length > 0 ? own : inherited;
    for (const child of Array.from(node.childNodes)) walk(child, classes);
  };
  walk(container, []);
  return ranges;
}

/** Highlight `code` for `language` into non-overlapping text ranges. */
export function highlightAiCode(code: string, language: string | null | undefined): readonly AiCodeRange[] {
  if (code === '' || isPlainTextLanguage(language)) return [];
  const resolved = highlightLanguageFor(language);
  if (resolved === '' || !hljs.getLanguage(resolved)) return [];
  const key = `${resolved}\u0000${code}`;
  const cached = cache.get(key);
  if (cached) return cached;
  let ranges: readonly AiCodeRange[] = [];
  try {
    const result = hljs.highlight(code, { language: resolved, ignoreIllegals: true });
    ranges = htmlToRanges(result.value, code.length);
  } catch {
    ranges = [];
  }
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, ranges);
  return ranges;
}

/** Test helper: drop memoized highlight results. */
export function clearAiHighlightCache(): void {
  cache.clear();
}
