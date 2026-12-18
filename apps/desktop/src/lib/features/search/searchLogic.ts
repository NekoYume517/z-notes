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

/**
 * One matching target inside a note. A body hit can carry several targets —
 * one per matching block in document order — while title, tag and attachment
 * hits carry a single one.
 *
 * `anchor` is the backend's zero-based index of the highlighted `[...]` span
 * inside `snippet` that this target is anchored to (a window's leading
 * context may hold other matches before the anchor). Older payloads and test
 * doubles may omit it; it defaults to `0`.
 */
export interface SearchTargetLike {
  snippet: string;
  anchor?: number;
}

/** A target with its anchor normalized to a number. */
export interface SearchTargetRef {
  snippet: string;
  anchor: number;
}

/** The minimal hit shape the target helper reads (keeps callers/tests loose). */
export interface SearchHitTargetSource {
  targets?: readonly SearchTargetLike[];
  snippet?: string;
}

function normalizeAnchor(anchor: unknown): number {
  return typeof anchor === 'number' && Number.isFinite(anchor) && anchor > 0
    ? Math.floor(anchor)
    : 0;
}

/**
 * Every matching target of a hit, in document order, with `anchor` defaulted.
 *
 * Hits from the current backend carry `targets`; older payloads (and test
 * doubles) only have `snippet`, which stands in as the single target.
 */
export function hitTargets(hit: SearchHitTargetSource): SearchTargetRef[] {
  if (hit.targets && hit.targets.length > 0) {
    return hit.targets.map((target) => ({
      snippet: target.snippet,
      anchor: normalizeAnchor(target.anchor),
    }));
  }
  return hit.snippet ? [{ snippet: hit.snippet, anchor: 0 }] : [];
}

/** Result ordering options shown above the result list. */
export interface SearchSortOption {
  value: SearchSortOptionValue;
  label: string;
}

export type SearchSortOptionValue = 'relevance' | 'updated' | 'created';

/** Field filters (multi-select) shown above the result list, in display order. */
export interface SearchFieldOption {
  value: SearchFieldOptionValue;
  label: string;
}

export type SearchFieldOptionValue = 'body' | 'title' | 'tag' | 'attachment';

/** The ordering choices; the first entry is the default. */
export const SEARCH_SORT_OPTIONS: readonly SearchSortOption[] = [
  { value: 'relevance', label: '相关度' },
  { value: 'updated', label: '最近更新' },
  { value: 'created', label: '最近创建' },
];
export const DEFAULT_SEARCH_SORT: SearchSortOptionValue = 'relevance';

/** The match-mode chips; all four are selected by default. */
export const SEARCH_FIELD_OPTIONS: readonly SearchFieldOption[] = [
  { value: 'body', label: '正文' },
  { value: 'title', label: '标题' },
  { value: 'tag', label: '标签' },
  { value: 'attachment', label: '附件' },
];
export const ALL_SEARCH_FIELDS: readonly SearchFieldOptionValue[] = SEARCH_FIELD_OPTIONS.map(
  (option) => option.value,
);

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
  return renderSegments(parseSnippet(marked));
}

function renderSegments(segments: readonly SnippetSegment[]): string {
  return segments
    .map((segment) =>
      segment.hit
        ? `<mark class="search-match">${escapeHtml(segment.text)}</mark>`
        : escapeHtml(segment.text),
    )
    .join('');
}

/**
 * Display-only HTML for a snippet: {@link highlightSnippetHtml} without a
 * trailing ellipsis.
 *
 * The engine appends `…` to a snippet whose window was cut on the right, but
 * the result list fades the right edge out with a mask (the context is
 * visibly clipped), so a second "more text" marker is redundant. A leading
 * `…` (text cut on the left) is kept. The raw snippet is never modified:
 * `snippetNeedle`, `firstHighlight` and `locateSnippetMatch` keep reading the
 * original markers and trailing ellipsis.
 */
export function displaySnippetHtml(marked: string): string {
  const segments = parseSnippet(marked).map((segment) => ({ ...segment }));
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const text = segments[i].text.replace(/…+$/, '');
    if (text.length > 0 || !segments[i].hit) {
      segments[i].text = text;
      break;
    }
    // The trailing ellipsis sat alone in a highlighted run: drop the run and
    // keep trimming whatever precedes it.
    segments.splice(i, 1);
  }
  return renderSegments(segments.filter((segment) => segment.text.length > 0));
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
 * All highlighted spans of a snippet, in order of appearance.
 *
 * Literal brackets stay literal because {@link parseSnippet} honours the
 * engine's `\[` `\]` escaping, and empty spans are skipped so a malformed
 * `[]` never shifts the anchor indexes.
 */
export function snippetHighlights(marked: string): string[] {
  return parseSnippet(marked)
    .filter((segment) => segment.hit && segment.text.length > 0)
    .map((segment) => segment.text);
}

/**
 * The needle for a target anchored at the `anchor`-th highlighted span of the
 * snippet (zero-based).
 *
 * A backend target carries `anchor`, the index of the highlighted `[...]`
 * span that target stands for: a window's leading context can hold other
 * matches before the anchor, so picking the first or last span would jump to
 * the wrong paragraph. An out-of-range anchor clamps to the last span; a
 * snippet with no highlighted span returns `null`.
 */
export function snippetNeedleAt(marked: string, anchor = 0): string | null {
  const spans = snippetHighlights(marked);
  if (spans.length === 0) return null;
  const index = Math.min(Math.max(0, Math.floor(anchor) || 0), spans.length - 1);
  return spans[index];
}

/** Characters of surrounding context compared when picking an occurrence. */
const OCCURRENCE_CONTEXT = 24;
/** Raw characters of editor text inspected around one candidate occurrence. */
const OCCURRENCE_WINDOW = 160;

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ');
}

function commonSuffixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length, OCCURRENCE_CONTEXT);
  let n = 0;
  while (n < max && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1;
  return n;
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length, OCCURRENCE_CONTEXT);
  let n = 0;
  while (n < max && a[n] === b[n]) n += 1;
  return n;
}

function occurrenceIndexes(haystack: string, needle: string): number[] {
  const out: number[] = [];
  if (needle.length === 0) return out;
  let from = 0;
  while (from <= haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    out.push(at);
    from = at + needle.length;
  }
  if (out.length === 0) {
    // Case-insensitive fallback (only when lowercasing keeps offsets aligned).
    const lowerHay = haystack.toLowerCase();
    const lowerNeedle = needle.toLowerCase();
    if (lowerHay.length === haystack.length && lowerNeedle.length === needle.length) {
      let f = 0;
      while (f <= lowerHay.length) {
        const at = lowerHay.indexOf(lowerNeedle, f);
        if (at < 0) break;
        out.push(at);
        f = at + needle.length;
      }
    }
  }
  return out;
}

/**
 * Locate the occurrence of a snippet's anchored match inside the editor's full
 * text.
 *
 * The needle is the highlighted span at `anchor` (see {@link snippetNeedleAt})
 * — zero by default, which is the first genuine match; the old behaviour of
 * taking the last span was wrong when a window's leading context contains
 * other matches before the target. When the needle occurs several times — a
 * note with several matching blocks — the sentences around each candidate are
 * compared with the anchored span's own surrounding context, and the
 * best-scoring occurrence wins. `preferredOccurrence` (the target's index
 * within the hit) breaks ties between identical contexts so sibling targets
 * pick distinct occurrences.
 *
 * Returns the start offset in `fullText`, or `null` when the needle is absent.
 */
export function locateSnippetMatch(
  fullText: string,
  markedSnippet: string,
  preferredOccurrence = 0,
  anchor = 0,
): number | null {
  const segments = parseSnippet(markedSnippet);
  const plain = segments.map((segment) => segment.text).join('');
  const spans: Array<{ start: number; needle: string }> = [];
  let offset = 0;
  for (const segment of segments) {
    if (segment.hit && segment.text.length > 0) {
      spans.push({ start: offset, needle: segment.text });
    }
    offset += segment.text.length;
  }
  if (spans.length === 0) return null;
  const anchorIndex = Math.min(Math.max(0, Math.floor(anchor) || 0), spans.length - 1);
  const { start: hitStart, needle } = spans[anchorIndex];

  const occurrences = occurrenceIndexes(fullText, needle);
  if (occurrences.length === 0) return null;

  // Context for the anchored span: the sentence before/after *that* span
  // (other spans in the same window are usually other targets, not this one's
  // neighbours, so the anchored span's own surrounding text is the best signal).
  const beforeNorm = collapseWhitespace(plain.slice(0, hitStart)).trimEnd();
  const afterNorm = collapseWhitespace(plain.slice(hitStart + needle.length)).trimStart();
  let bestScore = -1;
  let best: number[] = [];
  for (const at of occurrences) {
    const beforeNow = collapseWhitespace(
      fullText.slice(Math.max(0, at - OCCURRENCE_WINDOW), at),
    ).trimEnd();
    const afterNow = collapseWhitespace(
      fullText.slice(at + needle.length, at + needle.length + OCCURRENCE_WINDOW),
    ).trimStart();
    const score =
      commonSuffixLength(beforeNorm, beforeNow) + commonPrefixLength(afterNorm, afterNow);
    if (score > bestScore) {
      bestScore = score;
      best = [at];
    } else if (score === bestScore) {
      best.push(at);
    }
  }
  if (best.length === 0) return null;
  const pick = Math.min(Math.max(0, preferredOccurrence), best.length - 1);
  return best[pick];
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
