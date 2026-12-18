// Type-safe IPC accessors for full-text search (N11).
//
// Wraps the generated `search` command (title / tag / body hits with snippets,
// ranked and paged) and unwraps the tauri-specta envelope. Components and tests
// depend on the `SearchApi` interface, which a fake can replace.

import { commands } from '../../ipc/bindings';
import type { AppError, SearchPageDto } from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

/** Result ordering the search command accepts. */
export type SearchSortOption = 'relevance' | 'updated' | 'created';

/** A note field that may produce a hit (an empty selection means all). */
export type SearchFieldOption = 'body' | 'title' | 'tag' | 'attachment';

/** Optional ordering and field filter for one search call. */
export interface SearchOptions {
  sort?: SearchSortOption;
  fields?: readonly SearchFieldOption[];
}

/** Every backend call the search UI needs, fully typed. */
export interface SearchApi {
  /**
   * One page of ranked hits.
   *
   * `limit = 0` uses the backend default (50); the backend caps it at 200.
   * `cursor` is the `next_cursor` of the previous page. `options.sort` picks
   * the ordering (`relevance` when omitted) and `options.fields` restricts
   * which note fields may produce hits (`null` / omitted / empty = all).
   */
  search(
    dbPath: string,
    query: string,
    limit: number,
    cursor: string | null,
    options?: SearchOptions,
  ): Promise<SearchPageDto>;
}

/** Build a `SearchApi` over the real generated Tauri commands. */
export function createSearchApi(): SearchApi {
  return {
    async search(dbPath, query, limit, cursor, options) {
      return unwrap(
        await commands.search(
          dbPath,
          query,
          limit,
          cursor,
          options?.sort ?? null,
          options?.fields ? [...options.fields] : null,
        ),
      );
    },
  };
}
