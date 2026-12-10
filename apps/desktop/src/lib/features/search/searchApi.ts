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

/** Every backend call the search UI needs, fully typed. */
export interface SearchApi {
  /**
   * One page of ranked hits.
   *
   * `limit = 0` uses the backend default (50); the backend caps it at 200.
   * `cursor` is the `next_cursor` of the previous page.
   */
  search(
    dbPath: string,
    query: string,
    limit: number,
    cursor: string | null,
  ): Promise<SearchPageDto>;
}

/** Build a `SearchApi` over the real generated Tauri commands. */
export function createSearchApi(): SearchApi {
  return {
    async search(dbPath, query, limit, cursor) {
      return unwrap(await commands.search(dbPath, query, limit, cursor));
    },
  };
}
