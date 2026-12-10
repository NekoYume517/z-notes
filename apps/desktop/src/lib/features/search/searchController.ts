// Debounced, cancellable search runner for the search panel (N23).
//
// The panel fires a search on every keystroke. Two requirements shape this
// module:
//
// * **300 ms debounce** — a burst of keystrokes issues a single backend call.
// * **Stale requests are discarded** — the Tauri command is not abortable, so a
//   monotonically increasing generation makes any reply older than the latest
//   scheduled query a no-op. In practice the in-flight request is "cancelled"
//   from the UI's point of view even though the backend finishes it.

import type { SearchPageDto } from '../../ipc/bindings';

/** Default debounce, in milliseconds. */
export const SEARCH_DEBOUNCE_MS = 300;

export interface SearchRunnerOptions {
  /** Run one query against the backend (the raw query string, syntax intact). */
  search: (query: string) => Promise<SearchPageDto>;
  /** Called with the page of the newest request only. */
  onResult: (page: SearchPageDto) => void;
  /** Called when a search starts (`true`) and settles (`false`). */
  onLoading?: (loading: boolean) => void;
  /** Called when the newest request fails. */
  onError?: (error: unknown) => void;
  /** Override the debounce interval (tests). */
  delay?: number;
}

/** Debounce + stale-response guard around one search API call. */
export class SearchRunner {
  readonly #options: SearchRunnerOptions;
  readonly #delay: number;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #generation = 0;
  #disposed = false;

  constructor(options: SearchRunnerOptions) {
    this.#options = options;
    this.#delay = options.delay ?? SEARCH_DEBOUNCE_MS;
  }

  /** Queue `query` to run after the debounce interval, cancelling the last. */
  schedule(query: string): void {
    if (this.#disposed) return;
    this.#clearTimer();
    // Invalidate any in-flight request now, so an older reply that arrives
    // during the debounce window cannot paint over the newer query.
    this.#generation += 1;
    this.#options.onLoading?.(true);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#run(query);
    }, this.#delay);
  }

  /** Drop the pending debounce and ignore the in-flight response. */
  cancel(): void {
    this.#clearTimer();
    this.#generation += 1;
    this.#options.onLoading?.(false);
  }

  /** Permanently stop this runner. */
  dispose(): void {
    this.#disposed = true;
    this.cancel();
  }

  #clearTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  async #run(query: string): Promise<void> {
    const generation = ++this.#generation;
    try {
      const page = await this.#options.search(query);
      if (this.#disposed || generation !== this.#generation) return;
      this.#options.onLoading?.(false);
      this.#options.onResult(page);
    } catch (error) {
      if (this.#disposed || generation !== this.#generation) return;
      this.#options.onLoading?.(false);
      this.#options.onError?.(error);
    }
  }
}
