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
 * The markers from the engine become `hit: true` segments rather than literal
 * brackets. Malformed input is tolerated: an unopened `]` stays literal text
 * and an unterminated `[` simply keeps the rest highlighted, so the renderer
 * never shows a stray marker or drops text.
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
  for (const char of marked) {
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

/** The text of the first highlighted span, or `null` when none is marked. */
export function firstHighlight(marked: string): string | null {
  for (const segment of parseSnippet(marked)) {
    if (segment.hit && segment.text.length > 0) {
      return segment.text;
    }
  }
  return null;
}

/** Human label for the backend's `title` | `tag` | `body` match kind. */
export function matchKindLabel(matched: string): string {
  if (matched === 'title') return '标题';
  if (matched === 'tag') return '标签';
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
