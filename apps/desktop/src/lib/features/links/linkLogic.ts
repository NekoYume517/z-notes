// Pure helpers for wiki-link autocomplete, the backlinks panel and hover
// previews.
//
// Kept free of Svelte and IPC so every branch is unit-tested directly. The
// components in this folder are thin renderers over these functions plus
// `linksApi`.

import type {
  BacklinkDto,
  LinkCompletionDto,
  OutlinkDto,
  UnresolvedLinkDto,
} from '../../ipc/bindings';

/* -------------------------------------------------------------------------- */
/* Wiki-link inner syntax (mirrors core `md::links::build_link`)               */
/* -------------------------------------------------------------------------- */

/** Parsed pieces of a `[[…]]` bracket payload. */
export interface WikiLinkParts {
  /** Note title before any `#anchor`, trimmed. Empty for `[[#Heading]]`. */
  target: string;
  /** Display alias after the first `|`, or `null`. */
  alias: string | null;
  /** Heading anchor after `#`, or `null`. */
  heading: string | null;
  /** Block id after `#^`, or `null`. */
  block: string | null;
}

/**
 * Split the text between `[[` and `]]` into target / alias / heading / block.
 *
 * Mirrors the Rust parser so hover preview, click navigation and autocomplete
 * agree on `[[Title#Heading|display]]` and `[[Title#^block]]` spellings.
 */
export function parseWikiLinkInner(inner: string): WikiLinkParts {
  const pipe = inner.indexOf('|');
  const left = pipe === -1 ? inner : inner.slice(0, pipe);
  const alias = pipe === -1 ? null : inner.slice(pipe + 1);
  const hash = left.indexOf('#');
  const target = (hash === -1 ? left : left.slice(0, hash)).trim();
  const anchor = hash === -1 ? null : left.slice(hash + 1);
  let heading: string | null = null;
  let block: string | null = null;
  if (anchor !== null) {
    if (anchor.startsWith('^')) block = anchor.slice(1);
    else heading = anchor;
  }
  return { target, alias, heading, block };
}

/** One `[[…]]` token in a textblock string, with string offsets. */
export interface WikiLinkToken extends WikiLinkParts {
  /** Raw bracket payload between `[[` and `]]`. */
  inner: string;
  /** Offset of the first `[`. */
  start: number;
  /** Offset just past the closing `]]`. */
  end: number;
  /** True when prefixed by `!` (`![[embed]]`). */
  embed: boolean;
}

/**
 * Find every single-line `[[…]]` token in `text` left to right.
 *
 * Mirrors the bracket rules of `wikiLinkSpan` / core `extract_links`: nested
 * `[[`/`]]` inside a candidate and spans crossing a newline are rejected (the
 * scan resumes after the opening brackets so a later valid link can still
 * match). The leading `!` of an embed stays outside `start`.
 */
export function findWikiLinks(text: string): WikiLinkToken[] {
  const tokens: WikiLinkToken[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf('[[', cursor);
    if (open === -1) break;
    const close = text.indexOf(']]', open + 2);
    if (close === -1) break;
    const inner = text.slice(open + 2, close);
    if (inner.includes('\n') || inner.includes('[[') || inner.includes(']]')) {
      cursor = open + 2;
      continue;
    }
    const embed = open > 0 && text[open - 1] === '!';
    tokens.push({
      inner,
      ...parseWikiLinkInner(inner),
      start: open,
      end: close + 2,
      embed,
    });
    cursor = close + 2;
  }
  return tokens;
}

/* -------------------------------------------------------------------------- */
/* Outlink / unresolved grouping for the links panel                           */
/* -------------------------------------------------------------------------- */

/** One resolved destination with all distinct targets pointing at it. */
export interface OutlinkGroup {
  noteId: number;
  noteTitle: string;
  /** Distinct `[[target]]` spellings that resolved to this note. */
  targets: string[];
}

/** Outgoing links split into resolved destination groups and unresolved targets. */
export interface GroupedOutlinks {
  resolved: OutlinkGroup[];
  unresolved: string[];
}

/** Collapse raw outgoing-link rows into resolved groups + distinct unresolved targets. */
export function groupOutlinks(rows: readonly OutlinkDto[]): GroupedOutlinks {
  const byNote = new Map<number, OutlinkGroup>();
  const resolved: OutlinkGroup[] = [];
  const unresolved: string[] = [];
  const unresolvedSeen = new Set<string>();
  for (const row of rows) {
    const noteId = row.note_id ?? null;
    const title = (row.note_title ?? '').trim();
    if (noteId !== null && title.length > 0) {
      let group = byNote.get(noteId);
      if (!group) {
        group = { noteId, noteTitle: title, targets: [] };
        byNote.set(noteId, group);
        resolved.push(group);
      }
      if (!group.targets.includes(row.target)) {
        group.targets.push(row.target);
      }
      continue;
    }
    if (!unresolvedSeen.has(row.target)) {
      unresolvedSeen.add(row.target);
      unresolved.push(row.target);
    }
  }
  return { resolved, unresolved };
}

/** Distinct unresolved target spellings from the unresolved-link rows. */
export function unresolvedTargets(rows: readonly UnresolvedLinkDto[]): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (!out.includes(row.target)) out.push(row.target);
  }
  return out;
}

/** Count distinct outgoing link targets (resolved + unresolved). */
export function outgoingLinkCount(grouped: GroupedOutlinks): number {
  const targets = new Set<string>();
  for (const group of grouped.resolved) {
    for (const target of group.targets) targets.add(target);
  }
  for (const target of grouped.unresolved) targets.add(target);
  return targets.size;
}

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

/** Where Clicking an incoming/outgoing link should jump inside the note. */
export interface BacklinkOpenTarget {
  heading?: string | null;
  block?: string | null;
  snippet?: string | null;
}

/** One incoming-link occurrence with its location context. */
export interface BacklinkEntry {
  noteId: number;
  noteTitle: string;
  target: string;
  blockUid: string;
  snippet: string;
  heading: string | null;
  headingLevel: number | null;
  blockId: string | null;
}

/** Flatten backend backlink rows (one per link position) into panel entries. */
export function backlinkEntries(rows: readonly BacklinkDto[]): BacklinkEntry[] {
  return rows.map((row) => ({
    noteId: row.note_id,
    noteTitle: row.note_title,
    target: row.target,
    blockUid: row.block_uid ?? '',
    snippet: (row.snippet ?? '').trim(),
    heading: (row.heading ?? '').trim() || null,
    headingLevel: row.heading_level ?? null,
    blockId: (row.block_id ?? '').trim() || null,
  }));
}

/** Jump target for one incoming-link entry (heading → block → snippet). */
export function backlinkOpenTarget(entry: BacklinkEntry): BacklinkOpenTarget {
  const target: BacklinkOpenTarget = {};
  if (entry.heading) target.heading = entry.heading;
  if (entry.blockId) target.block = entry.blockId;
  if (entry.snippet) target.snippet = entry.snippet;
  return target;
}

/** Parse an outgoing link spelling into its heading/block jump target. */
export function outlinkOpenTarget(target: string): BacklinkOpenTarget {
  const parsed = parseWikiLinkInner(target);
  const out: BacklinkOpenTarget = {};
  const heading = parsed.heading?.trim();
  const block = parsed.block?.trim();
  if (heading) out.heading = heading;
  if (block) out.block = block;
  return out;
}

/** Pick the anchored spelling among a group's targets (first with heading/block). */
export function outlinkGroupOpenTarget(targets: readonly string[]): BacklinkOpenTarget {
  for (const target of targets) {
    const parsed = outlinkOpenTarget(target);
    if (parsed.heading || parsed.block) return parsed;
  }
  return {};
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
