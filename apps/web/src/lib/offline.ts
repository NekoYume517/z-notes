/**
 * Pure projections from the local cache back into the IPC DTO shapes the
 * desktop shell renders (N70). Keeping this module free of IndexedDB and fetch
 * lets the offline paths be unit tested without a browser.
 */

import type { CachedNote, CachedSummary } from './cache';

/** First meaningful line of a Markdown body, matching the server's rule. */
export function titleFromMarkdown(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const title = trimmed
      .replace(/^#+/, '')
      .replace(/^>+/, '')
      .trim()
      .replace(/^[-*]\s+/, '')
      .trim();
    if (title) return [...title].slice(0, 120).join('');
  }
  return '无标题笔记';
}

const EPOCH = '1970-01-01T00:00:00.000Z';

/** ISO-8601 UTC with milliseconds, matching the server. */
export function isoFromMillis(ms: number): string {
  if (!Number.isFinite(ms)) return EPOCH;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return EPOCH;
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${pad(date.getUTCMilliseconds(), 3)}Z`;
}

function nodeView(note: CachedNote | CachedSummary): Record<string, unknown> {
  return {
    id: note.id,
    uid: `web-note-${note.id}`,
    parent_id: 0,
    node_type: 'note',
    title: note.title,
    icon: null,
    sort: note.id,
    created_at: isoFromMillis(note.createdAt),
    updated_at: isoFromMillis(note.updatedAt),
    deleted: false,
  };
}

function summaryView(note: CachedNote | CachedSummary): Record<string, unknown> {
  return {
    id: note.id,
    uid: `web-note-${note.id}`,
    parent_id: 0,
    title: note.title,
    sort: note.id,
    created_at: isoFromMillis(note.createdAt),
    updated_at: isoFromMillis(note.updatedAt),
  };
}

/** Cached body → the one-raw-block note DTO the shell renders. */
export function noteDtoFromCache(note: CachedNote): Record<string, unknown> {
  const node = nodeView(note);
  node.updated_at = note.version || isoFromMillis(note.updatedAt);
  return {
    node,
    blocks: [
      {
        id: 1,
        uid: `block-${note.id}`,
        block_type: 'raw_block',
        sort: 0,
        content: note.markdown,
        props: '{}',
        parent_block_id: null,
      },
    ],
  };
}

/** Offline tree: the root folder plus every cached note, newest first. */
export function treeFromCache(notes: CachedNote[]): Array<Record<string, unknown>> {
  const now = isoFromMillis(Date.now());
  const tree: Array<Record<string, unknown>> = [
    {
      node: {
        id: 0,
        uid: 'web-root',
        parent_id: null,
        node_type: 'folder',
        title: '全部笔记',
        icon: null,
        sort: 0,
        created_at: now,
        updated_at: now,
        deleted: false,
      },
      depth: 0,
    },
  ];
  for (const note of sortSummaries(notes, 'updated', true)) {
    tree.push({ node: nodeView(note), depth: 1 });
  }
  return tree;
}

export function sortSummaries<T extends CachedSummary>(
  notes: T[],
  sort: string,
  desc: boolean,
): T[] {
  const copy = [...notes];
  copy.sort((a, b) => {
    if (sort === 'title') return a.title.localeCompare(b.title) || a.id - b.id;
    if (sort === 'created') return a.createdAt - b.createdAt || a.id - b.id;
    return a.updatedAt - b.updatedAt || a.id - b.id;
  });
  if (desc) copy.reverse();
  return copy;
}

export interface CursorLike {
  sort_value?: string;
  id: number;
}

/** Page one cached list exactly as `list_notes` would. */
export function pageFromCache<T extends CachedSummary>(
  notes: T[],
  sort: string,
  desc: boolean,
  limit: number,
  cursor: CursorLike | null | undefined,
): { notes: Array<Record<string, unknown>>; next_cursor: CursorLike | null; has_more: boolean } {
  const sorted = sortSummaries(notes, sort, desc);
  const size = Math.max(1, Math.min(200, limit || 50));
  let start = 0;
  if (cursor) {
    const index = sorted.findIndex((note) => note.id === cursor.id);
    if (index >= 0) start = index + 1;
  }
  const page = sorted.slice(start, start + size);
  const hasMore = start + size < sorted.length;
  return {
    notes: page.map(summaryView),
    next_cursor: hasMore && page.length > 0
      ? {
          sort_value:
            sort === 'title'
              ? page[page.length - 1].title
              : String(sort === 'created' ? page[page.length - 1].createdAt : page[page.length - 1].updatedAt),
          id: page[page.length - 1].id,
        }
      : null,
    has_more: hasMore,
  };
}

/** Offline `list_notes_page` (items + total). */
export function listPageFromCache<T extends CachedSummary>(
  notes: T[],
  sort: string,
  desc: boolean,
  limit: number,
  cursor: CursorLike | null | undefined,
): { items: Array<Record<string, unknown>>; total: number; next_cursor: CursorLike | null } {
  const page = pageFromCache(notes, sort, desc, limit, cursor);
  return { items: page.notes, total: notes.length, next_cursor: page.next_cursor };
}

/** Offline full-text search over cached titles and bodies. */
export function searchCache(
  notes: CachedNote[],
  query: string,
  limit: number,
): Array<Record<string, unknown>> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const hits: Array<Record<string, unknown>> = [];
  for (const note of sortSummaries(notes, 'updated', true)) {
    if (hits.length >= Math.max(1, Math.min(100, limit || 50))) break;
    const titleMatch = note.title.toLowerCase().includes(needle);
    const position = note.markdown.toLowerCase().indexOf(needle);
    if (!titleMatch && position < 0) continue;
    const matched = titleMatch ? 'title' : 'body';
    const snippet = titleMatch
      ? note.title
      : note.markdown
          .slice(Math.max(0, position - 30), position + needle.length + 30)
          .replace(/\s+/g, ' ');
    hits.push({
      node_id: note.id,
      uid: `web-note-${note.id}`,
      title: note.title,
      matched,
      snippet,
      rank: null,
    });
  }
  return hits;
}

/** Stamp returned to the editor for an offline save. */
export function offlineVersion(now: number = Date.now()): string {
  return `offline-${now}`;
}

export function isOfflineVersion(version: string): boolean {
  return version.startsWith('offline-');
}