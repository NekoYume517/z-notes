/**
 * Debounced layout persistence (node N35).
 *
 * A drag fires pointer events at frame rate; writing every one would mean ~120
 * IPC calls per second and a database write per frame. This scheduler collapses
 * a burst of changes into a single write once the gesture settles, while
 * guaranteeing the *last* value always lands:
 *
 *   push(1) push(2) … push(n) ──(idle `delay`)──> save(n)
 *
 * It also caps how long a continuous stream can defer a write (`maxWait`), so a
 * long uninterrupted drag still checkpoints instead of waiting for pointerup.
 * Writes never overlap: a value pushed while a write is in flight is written
 * after it resolves.
 *
 * The clock and timers are injectable, so tests drive it without real time.
 */

export interface SchedulerOptions {
  /** Idle delay before a burst is written. Defaults to 400 ms. */
  delay?: number;
  /** Hard cap on how long one pending change may wait. Defaults to 2000 ms. */
  maxWait?: number;
  /** `setTimeout` replacement (tests pass a controllable one). */
  setTimer?: (handler: () => void, ms: number) => unknown;
  /** `clearTimeout` replacement. */
  clearTimer?: (handle: unknown) => void;
  /** Clock used for the `maxWait` cap. Defaults to `Date.now`. */
  now?: () => number;
}

/** The scheduler handle returned by {@link createSaveScheduler}. */
export interface SaveScheduler<T> {
  /** Record a new value; the latest one is what gets saved. */
  push(value: T): void;
  /** Write the pending value immediately (e.g. on view switch or unmount). */
  flush(): Promise<void>;
  /** Drop any pending value without writing it. */
  cancel(): void;
  /** Whether a value is waiting to be written. */
  readonly pending: boolean;
}

/** Default idle delay between the last change and the write. */
export const DEFAULT_SAVE_DELAY = 400;
/** Default cap on how long a change may be deferred. */
export const DEFAULT_MAX_WAIT = 2000;

/**
 * Build a coalescing save scheduler.
 *
 * `save` is called with the most recent pushed value, never with an older one.
 * A failed write leaves the scheduler idle: the next `push` or `flush` writes
 * the fresh value, and `flush` rethrows the failure.
 */
export function createSaveScheduler<T>(
  save: (value: T) => Promise<void>,
  options: SchedulerOptions = {},
): SaveScheduler<T> {
  const delay = Math.max(0, options.delay ?? DEFAULT_SAVE_DELAY);
  const maxWait = Math.max(delay, options.maxWait ?? DEFAULT_MAX_WAIT);
  const setTimer = options.setTimer ?? ((handler, ms) => setTimeout(handler, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as never));
  const now = options.now ?? (() => Date.now());

  let latest: T | undefined;
  let hasValue = false;
  let firstPushedAt = 0;
  let timer: unknown = null;
  let active: Promise<void> | null = null;

  const stopTimer = (): void => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  /** Drain every queued value, one write at a time. */
  const drain = (): Promise<void> => {
    if (active) return active;
    const task = (async () => {
      while (hasValue) {
        const value = latest as T;
        latest = undefined;
        hasValue = false;
        await save(value);
      }
    })();
    active = task.finally(() => {
      active = null;
      // A push that arrived during the very last write still needs a timer.
      if (hasValue && timer === null) schedule();
    });
    return active;
  };

  const schedule = (): void => {
    stopTimer();
    const waited = now() - firstPushedAt;
    const remaining = Math.max(0, maxWait - waited);
    timer = setTimer(() => {
      timer = null;
      void drain();
    }, Math.min(delay, remaining));
  };

  return {
    push(value: T) {
      latest = value;
      if (!hasValue) firstPushedAt = now();
      hasValue = true;
      if (active) return; // the in-flight drain picks this value up
      schedule();
    },
    async flush() {
      stopTimer();
      if (active) await active;
      await drain();
    },
    cancel() {
      stopTimer();
      hasValue = false;
      latest = undefined;
    },
    get pending() {
      return hasValue;
    },
  };
}
