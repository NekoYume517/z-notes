// Pure helpers for the full-text search panel (N23).
//
// Everything here is DOM-free so the panel and the unit tests share one
// implementation: turning the backend's `[` `]`-marked snippet into highlight
// segments, labelling the match tier, and resolving a note's ancestor folder
// path for the result row.

/** One run of snippet text, either highlighted (a match) or plain. */
export interface SnippetSegment {
  text: string;
  hit: boolean;
}

/** A tree entry as the shell exposes it (only the fields we read). */
export interface TreeEntryLike {
  node: {
    id: number;
    parent_id?: number | null;
    title: string;
    node_type?: string;
  };
}

/**
 * Split a snippet marked with `[` `]` into segments.
 *
 * The engine brackets each hit with `[` `]`, and escapes literal `[`, `]` and
 * `\` in the body as `\[`, `\]` and `\\`. This parser honours those escapes, so
 * a body containing `array[0]` (rendered `array\[0\]`) stays literal text and
 * only genuine markers toggle a highlight. Malformed input is tolerated: a bare
 * `]` stays literal and an unterminated `[` keeps the rest highlighted, so the
 * renderer never shows a stray marker or drops text.
 */
export function parseSnippet(marked: string): SnippetSegment[] {
  const segments: SnippetSegment[] = [];
  let buffer = '';
  let hit = false;
  const flush = (): void => {
    if (buffer.length > 0) {
      segments.push({ text: buffer, hit });
      buffer = '';
    }
  };
  const chars = Array.from(marked);
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i];
    if (char === '\\') {
      const next = chars[i + 1];
      if (next === '\\' || next === '[' || next === ']') {
        buffer += next;
        i += 1;
      } else {
        buffer += '\\';
      }
      continue;
    }
    if (char === '[' && !hit) {
      flush();
      hit = true;
    } else if (char === ']' && hit) {
      flush();
      hit = false;
    } else {
      buffer += char;
    }
  }
  flush();
  return segments;
}

/** HTML metacharacters that must be escaped before text enters markup. */
const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Escape `& < > " '` so a string can be embedded in HTML as text.
 *
 * The snippet highlighter runs this over every text run *before* it inserts the
 * trusted `<mark>` tags, so a note body containing `<script>`, `&`, `<` or `>`
 * is displayed literally and can never break out of the text it belongs to.
 */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

/**
 * Render a `[` `]`-marked snippet as safe HTML with `<mark>` highlights.
 *
 * Each run is HTML-escaped first and only then wrapped in a trusted
 * `<mark class="search-match">`; user content is never interpreted as markup.
 * This is the string counterpart of the Svelte text-node renderer in
 * {@link parseSnippet}; both share the same marker decoding. The engine escapes
 * literal `[` `]` `\` in the body, so a body bracket stays literal text (never a
 * highlight) *and* every `<`, `>`, `&` is escaped before any marker is added.
 */
export function highlightSnippetHtml(marked: string): string {
  return parseSnippet(marked)
    .map((segment) =>
      segment.hit
        ? `<mark class="search-match">${escapeHtml(segment.text)}</mark>`
        : escapeHtml(segment.text),
    )
    .join('');
}

/** The text of the first highlighted span, or `null` when none is marked. */
export function firstHighlight(marked: string): string | null {
  for (const segment of parseSnippet(marked)) {
    if (segment.hit && segment.text.length > 0) {
      return segment.text;
    }
  }
  return null;
}

/**
 * The needle to scroll to when opening a hit: the last genuine highlighted
 * span, or `null` when the snippet marks nothing.
 *
 * This replaces the old `/\[([^\]]+)\]/` regex, which took the first bracket
 * pair and so grabbed `link` from `see [link](url)` or `0` from `array[0]`.
 * Because literal brackets are escaped by the engine (see {@link parseSnippet}),
 * only real matches are highlighted here; taking the last keeps the choice away
 * from any leading prose that might sit near a stray bracket.
 */
export function snippetNeedle(marked: string): string | null {
  let needle: string | null = null;
  for (const segment of parseSnippet(marked)) {
    if (segment.hit && segment.text.length > 0) {
      needle = segment.text;
    }
  }
  return needle;
}

/**
 * Human label for the backend's match kind.
 *
 * `title` / `tag` / `body` / `attachment` (an OCR attachment hit, N47) map to
 * Chinese labels; any unknown kind degrades to `正文`.
 */
export function matchKindLabel(matched: string): string {
  if (matched === 'title') return '标题';
  if (matched === 'tag') return '标签';
  if (matched === 'attachment') return '附件';
  return '正文';
}

/**
 * The `/`-joined ancestor folder titles of a note (`''` when unknown,
 * `根目录` when it sits at the tree root).
 *
 * Walks `parent_id` up the tree with a cycle guard so a corrupted parent chain
 * cannot loop forever.
 */
export function directoryPath(tree: readonly TreeEntryLike[], noteId: number): string {
  const byId = new Map<number, TreeEntryLike['node']>();
  for (const entry of tree) {
    byId.set(entry.node.id, entry.node);
  }
  const note = byId.get(noteId);
  if (!note) return '';
  const parts: string[] = [];
  const seen = new Set<number>([noteId]);
  let cursor = note.parent_id ?? null;
  while (cursor !== null) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const parent = byId.get(cursor);
    if (!parent) break;
    parts.push(parent.title.trim() || '未命名');
    cursor = parent.parent_id ?? null;
  }
  parts.reverse();
  return parts.length > 0 ? parts.join(' / ') : '根目录';
}

/** Actionable hint shown when a search returns nothing. */
export const EMPTY_RESULT_HINT = '试试更短的关键词，或加上 tag: 前缀';

/** One line of grammar help — deliberately terse, not a manual. */
export const SYNTAX_HELP = 'tag:工作 · path:项目/子目录 · ext:pdf · "精确短语" · -排除';
