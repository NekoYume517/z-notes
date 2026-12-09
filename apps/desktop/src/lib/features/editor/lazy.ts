/**
 * Unified lazy-module loader for the Z-Notes editor's optional renderers (N27).
 *
 * KaTeX and Mermaid are large dependencies that must never enter the first-paint
 * bundle or the editor's initial chunk. Each is loaded through `import()` the
 * first time the editor actually meets matching content (a math or diagram
 * block). This module wraps that pattern once, with the pieces every optional
 * renderer needs:
 *
 *  - a cache, so a package is imported at most once per session;
 *  - in-flight de-duplication, so concurrent first renders share one import;
 *  - a failure record + explicit `reset()`, so a broken load is not retried on
 *    every render but a caller can still recover deliberately;
 *  - a one-shot "first load" hook, used to tell the user roughly how much the
 *    download costs before it starts.
 *
 * The loader itself is pure logic and framework-free: `load` is injected, so it
 * is trivially testable with a mock and never touches a real package on its own.
 */

/** Lifecycle of a lazily loaded module. */
export type LazyState = 'idle' | 'loading' | 'ready' | 'failed';

/** Metadata handed to the one-shot first-load hook. */
export interface LazyFirstLoadInfo {
  /** Human readable package name, e.g. "KaTeX". */
  name: string;
  /** Rough download size label, e.g. "约 280 KB". */
  sizeHint?: string;
}

export interface LazyLoaderOptions<T> {
  /** Display name, used in hints and error context. */
  name: string;
  /**
   * The dynamic import factory, e.g. `() => import('katex')`. It is only ever
   * called from `load()`, and only once until `reset()`.
   */
  load: () => Promise<T>;
  /** Rough size label surfaced in the first-load hint. */
  sizeHint?: string;
  /**
   * Called exactly once, synchronously, right before the first import starts.
   * Use it to show a non-blocking size hint. Errors thrown here are swallowed so
   * a decorative hint can never break rendering.
   */
  onFirstLoad?: (info: LazyFirstLoadInfo) => void;
}

export type LazyListener = (state: LazyState, error?: unknown) => void;

export interface LazyLoader<T> {
  readonly name: string;
  readonly sizeHint: string | undefined;
  readonly state: LazyState;
  /** True once a module has been imported and cached. */
  readonly loaded: boolean;
  /**
   * Import and cache the module. Concurrent calls share one import. Rejects
   * with the underlying error on failure; subsequent calls reject again with
   * the same error until `reset()` is called (no per-render retry storm).
   */
  load(): Promise<T>;
  /** Like `load()`, but resolves to `fallback` instead of rejecting. */
  loadOr(fallback: T): Promise<T>;
  /** The cached module, if already loaded. */
  peek(): T | undefined;
  /** Forget the cache and any failure so the next `load()` retries. */
  reset(): void;
  /** Subscribe to state changes; returns an unsubscribe function. */
  subscribe(listener: LazyListener): () => void;
}

/**
 * Create a cached, failure-aware lazy loader. See the module doc for the
 * contract. The returned object is intentionally small and synchronous except
 * for `load`/`loadOr`.
 */
export function createLazyLoader<T>(options: LazyLoaderOptions<T>): LazyLoader<T> {
  let cached: T | undefined;
  let inflight: Promise<T> | undefined;
  let state: LazyState = 'idle';
  let failure: unknown;
  let announced = false;

  const listeners = new Set<LazyListener>();

  function notify(): void {
    for (const listener of listeners) {
      try {
        listener(state, failure);
      } catch {
        // A misbehaving subscriber must not break other subscribers or loading.
      }
    }
  }

  function start(): Promise<T> {
    if (cached !== undefined) return Promise.resolve(cached);
    if (inflight) return inflight;
    // Failed previously: fail fast with the same error rather than hammering
    // the network on every render. `reset()` clears this.
    if (state === 'failed') return Promise.reject(failure);

    if (!announced) {
      announced = true;
      try {
        options.onFirstLoad?.({ name: options.name, sizeHint: options.sizeHint });
      } catch {
        // Presentation-only; never let it interfere with the import.
      }
    }

    state = 'loading';
    notify();

    // Wrap in a promise chain so a synchronously-throwing `load` is treated as
    // a rejection (and so `inflight` is set before any microtask runs).
    const pending = Promise.resolve().then(() => options.load());
    inflight = pending.then(
      (module) => {
        cached = module;
        failure = undefined;
        state = 'ready';
        inflight = undefined;
        notify();
        return module;
      },
      (error: unknown) => {
        failure = error;
        state = 'failed';
        inflight = undefined;
        notify();
        throw error;
      },
    );
    return inflight;
  }

  return {
    name: options.name,
    sizeHint: options.sizeHint,
    get state() {
      return state;
    },
    get loaded() {
      return cached !== undefined;
    },
    load: start,
    loadOr(fallback: T) {
      return start().catch(() => fallback);
    },
    peek() {
      return cached;
    },
    reset() {
      cached = undefined;
      inflight = undefined;
      failure = undefined;
      state = 'idle';
      // `announced` intentionally stays true: the user has already been told the
      // size once, so a deliberate retry does not nag them again.
      notify();
    },
    subscribe(listener: LazyListener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
