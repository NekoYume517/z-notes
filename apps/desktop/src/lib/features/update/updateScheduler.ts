/**
 * Startup + periodic update checks. The scheduler re-evaluates every minute
 * whether `intervalHours` have passed since the last check (persisted by the
 * store), skipping everything when the user turned automatic checks off.
 * The shell pauses it while the window is hidden and stops it on unmount.
 */
import type { UpdateStore } from './updateService';
import { UPDATE_TICK_MS, isUpdateCheckDue } from './updateModel';

export interface UpdateSchedulerSettings {
  autoUpdateCheck: boolean;
  updateIntervalHours: number;
}

export interface UpdateSchedulerOptions {
  store: UpdateStore;
  getSettings: () => UpdateSchedulerSettings;
  /** Injectable clock returning epoch milliseconds. */
  now?: () => number;
  tickMs?: number;
  setInterval?: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (handle: ReturnType<typeof setInterval>) => void;
}

export class UpdateScheduler {
  #store: UpdateStore;
  #getSettings: () => UpdateSchedulerSettings;
  #now: () => number;
  #tickMs: number;
  #setInterval: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  #clearInterval: (handle: ReturnType<typeof setInterval>) => void;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: UpdateSchedulerOptions) {
    this.#store = options.store;
    this.#getSettings = options.getSettings;
    this.#now = options.now ?? (() => Date.now());
    this.#tickMs = options.tickMs ?? UPDATE_TICK_MS;
    this.#setInterval = options.setInterval ?? ((callback, ms) => setInterval(callback, ms));
    this.#clearInterval = options.clearInterval ?? ((handle) => clearInterval(handle));
  }

  /** Check now if automatic checks are on and the interval has elapsed. */
  tick(): void {
    if (!this.#getSettings().autoUpdateCheck) return;
    if (this.#store.phase === 'checking' || this.#store.busy) return;
    const settings = this.#getSettings();
    if (isUpdateCheckDue(this.#store.lastCheckedAt, settings.updateIntervalHours, this.#now())) {
      void this.#store.check({ manual: false });
    }
  }

  /** Run a due check immediately and keep evaluating once per tick. */
  start(): void {
    if (this.#timer !== null) return;
    this.tick();
    this.#timer = this.#setInterval(() => this.tick(), this.#tickMs);
  }

  /** Stop the periodic timer (window hidden or shell unmounted). */
  stop(): void {
    if (this.#timer === null) return;
    this.#clearInterval(this.#timer);
    this.#timer = null;
  }

  setActive(active: boolean): void {
    if (active) this.start();
    else this.stop();
  }

  get running(): boolean {
    return this.#timer !== null;
  }
}

export function createUpdateScheduler(options: UpdateSchedulerOptions): UpdateScheduler {
  return new UpdateScheduler(options);
}
