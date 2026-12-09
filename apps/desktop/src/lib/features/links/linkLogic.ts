// Pure helpers for wiki-link autocomplete, the backlinks panel and hover
// previews.
//
// Kept free of Svelte and IPC so every branch is unit-tested directly. The
// components in this folder are thin renderers over these functions plus
// `linksApi`.

import type {
  BacklinkDto,
  LinkCompletionDto,
  UnresolvedLinkDto,
} from '../../ipc/bindings';

/** One source note with all the distinct targets it links to. */
export interface BacklinkGroup {
  noteId: number;
  noteTitle: string;
  /** Distinct `[[target]]` spellings used by this note, in first-seen order. */
  targets: string[];
}

/**
 * Collapse raw backlink rows into one entry per source note.
 *
 * The backend returns one row per `(source note, target)` pair; the panel wants
 * one row per note with the set of target spellings it used.
 */
export function groupBacklinks(rows: BacklinkDto[]): BacklinkGroup[] {
  const groups = new Map<number, BacklinkGroup>();
  for (const row of rows) {
    let group = groups.get(row.note_id);
    if (!group) {
      group = { noteId: row.note_id, noteTitle: row.note_title, targets: [] };
      groups.set(row.note_id, group);
    }
    if (!group.targets.includes(row.target)) {
      group.targets.push(row.target);
    }
  }
  return [...groups.values()];
}

/** A compact count label for the panel header (`0`, `1`, `99+`). */
export function countLabel(count: number): string {
  if (count <= 0) {
    return '0';
  }
  return count > 99 ? '99+' : String(count);
}

/** Human summary of the unresolved links, or `null` when there are none. */
export function unresolvedSummary(rows: UnresolvedLinkDto[]): string | null {
  if (rows.length === 0) {
    return null;
  }
  if (rows.length === 1) {
    return `1 个未解析链接：${rows[0].target}`;
  }
  return `${rows.length} 个未解析链接`;
}

/** The `[[` fragment being typed, with the byte-independent string offsets. */
export interface LinkTrigger {
  /** Index of the opening `[[` in the text. */
  start: number;
  /** Text typed after `[[` up to the caret. */
  query: string;
}

/**
 * Find the `[[` autocomplete trigger that is open at `caret`.
 *
 * Returns `null` when the caret is not inside an unclosed `[[…` fragment on the
 * current line. A closing `]]` before the caret, or a newline, cancels the
 * trigger. `![[` embeds work too because the offset points at `[[`.
 */
export function findLinkTrigger(text: string, caret: number): LinkTrigger | null {
  const end = Math.max(0, Math.min(caret, text.length));
  const lineStart = text.lastIndexOf('\n', end - 1) + 1;
  const segment = text.slice(lineStart, end);
  const open = segment.lastIndexOf('[[');
  if (open === -1) {
    return null;
  }
  const after = segment.slice(open + 2);
  if (after.includes(']]')) {
    return null;
  }
  return { start: lineStart + open, query: after };
}

/** Result of inserting a completion at the caret. */
export interface CompletionResult {
  text: string;
  /** Caret position after the inserted `[[title]]`. */
  caret: number;
}

/**
 * Replace the open `[[query` fragment with `[[title]]`, leaving the text after
 * the caret untouched. A `null` trigger is a no-op so callers can apply
 * unconditionally.
 */
export function applyCompletion(
  text: string,
  caret: number,
  trigger: LinkTrigger | null,
  title: string,
): CompletionResult {
  if (!trigger) {
    return { text, caret };
  }
  const end = Math.max(0, Math.min(caret, text.length));
  const inserted = `[[${title}]]`;
  return {
    text: text.slice(0, trigger.start) + inserted + text.slice(end),
    caret: trigger.start + inserted.length,
  };
}

/** What a link should display: its alias when present, else the target. */
export function displayLinkText(target: string, alias?: string | null): string {
  const trimmed = alias?.trim();
  return trimmed ? trimmed : target;
}

/** Truncate note body text for a hover preview, collapsing whitespace. */
export function excerpt(text: string, max = 120): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * Rank completion candidates by how early the query appears, then by title
 * length. Used to stabilise a client-side preview before the backend responds.
 */
export function rankCompletions(
  items: LinkCompletionDto[],
  query: string,
): LinkCompletionDto[] {
  const needle = query.trim().toLowerCase();
  const score = (title: string): number => {
    const lower = title.toLowerCase();
    if (!needle) return 0;
    if (lower === needle) return 0;
    if (lower.startsWith(needle)) return 1;
    if (lower.includes(needle)) return 2;
    return 3;
  };
  return [...items].sort((a, b) => {
    const byScore = score(a.title) - score(b.title);
    if (byScore !== 0) return byScore;
    if (a.title.length !== b.title.length) return a.title.length - b.title.length;
    return a.title.localeCompare(b.title);
  });
}
