/**
 * Recently opened notes for the quick switcher (N20).
 *
 * Ordering is newest-first, de-duplicated, and capped. Persistence is injected
 * (localStorage in the app, a fake in tests); every storage failure degrades to
 * an in-memory list, because recents are a convenience, never correctness.
 */

export interface RecentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** localStorage key holding recently opened note ids, newest first. */
export const NOTE_RECENTS_KEY = 'znotes.palette.recentNotes';
export const NOTE_RECENTS_LIMIT = 12;

function browserStorage(): RecentStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function parseIds(raw: string | null): number[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const ids: number[] = [];
    for (const value of parsed) {
      if (typeof value === 'number' && Number.isInteger(value) && !ids.includes(value)) {
        ids.push(value);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

export class RecentNotes {
  readonly #storage: RecentStorage | null;
  #ids: number[];

  constructor(storage: RecentStorage | null = browserStorage()) {
    this.#storage = storage;
    let raw: string | null = null;
    try {
      raw = storage?.getItem(NOTE_RECENTS_KEY) ?? null;
    } catch {
      /* storage may be blocked; start with an empty list */
    }
    this.#ids = parseIds(raw);
  }

  /** Note ids, newest first. */
  ids(): number[] {
    return [...this.#ids];
  }

  /** Record an opened note and persist the new order. */
  record(id: number): void {
    if (!Number.isInteger(id)) {
      return;
    }
    this.#ids = [id, ...this.#ids.filter((recent) => recent !== id)].slice(
      0,
      NOTE_RECENTS_LIMIT,
    );
    try {
      this.#storage?.setItem(NOTE_RECENTS_KEY, JSON.stringify(this.#ids));
    } catch {
      /* best-effort: private mode or quota */
    }
  }

  clear(): void {
    this.#ids = [];
    try {
      this.#storage?.setItem(NOTE_RECENTS_KEY, JSON.stringify(this.#ids));
    } catch {
      /* best-effort */
    }
  }
}