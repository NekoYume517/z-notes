// Unit tests for the debounced layout scheduler (N35): a burst collapses into one
// write, the last value always lands, and a continuous stream is capped by
// `maxWait`.

import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SAVE_DELAY,
  DEFAULT_MAX_WAIT,
  createSaveScheduler,
} from './scheduler';

/** A controllable clock + timer pair for deterministic scheduler tests. */
function fakeTime() {
  let time = 0;
  const timers = new Map<number, { at: number; handler: () => void }>();
  let nextId = 1;

  const now = () => time;
  const setTimer = (handler: () => void, ms: number): unknown => {
    const id = nextId++;
    timers.set(id, { at: time + ms, handler });
    return id;
  };
  const clearTimer = (handle: unknown): void => {
    timers.delete(handle as number);
  };
  const advance = async (ms: number): Promise<void> => {
    time += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= time) {
        timers.delete(id);
        timer.handler();
      }
    }
    // Let the scheduled async save settle.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };
  return { now, setTimer, clearTimer, advance, pending: () => timers.size };
}

describe('createSaveScheduler', () => {
  it('writes only the last value of a burst', async () => {
    const time = fakeTime();
    const save = vi.fn(async (_value: unknown) => {});
    const scheduler = createSaveScheduler<number>(save, time);

    scheduler.push(1);
    scheduler.push(2);
    scheduler.push(3);
    expect(save).not.toHaveBeenCalled();

    await time.advance(DEFAULT_SAVE_DELAY);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(3);
  });

  it('writes a second burst as a separate call', async () => {
    const time = fakeTime();
    const save = vi.fn(async (_value: unknown) => {});
    const scheduler = createSaveScheduler<string>(save, time);

    scheduler.push('a');
    await time.advance(DEFAULT_SAVE_DELAY);
    scheduler.push('b');
    expect(scheduler.pending).toBe(true);
    await time.advance(DEFAULT_SAVE_DELAY);

    expect(save.mock.calls.map((call) => call[0])).toEqual(['a', 'b']);
    expect(scheduler.pending).toBe(false);
  });

  it('does not defer a continuous stream past maxWait', async () => {
    const time = fakeTime();
    const save = vi.fn(async (_value: unknown) => {});
    const scheduler = createSaveScheduler<number>(save, time);

    // Push every 100 ms for longer than maxWait without ever going idle.
    for (let elapsed = 0; elapsed <= DEFAULT_MAX_WAIT; elapsed += 100) {
      scheduler.push(elapsed);
      await time.advance(100);
      if (save.mock.calls.length > 0) break;
    }
    expect(save).toHaveBeenCalled();
    // The first checkpoint fired around maxWait, not after the stream ended.
    expect(time.now()).toBeGreaterThanOrEqual(DEFAULT_MAX_WAIT);
    expect(time.now()).toBeLessThanOrEqual(DEFAULT_MAX_WAIT + 200);
  });

  it('flush writes the pending value immediately', async () => {
    const time = fakeTime();
    const save = vi.fn(async (_value: unknown) => {});
    const scheduler = createSaveScheduler<number>(save, time);

    scheduler.push(7);
    await scheduler.flush();
    expect(save).toHaveBeenCalledWith(7);
    expect(scheduler.pending).toBe(false);
    // Nothing is written twice.
    await time.advance(DEFAULT_MAX_WAIT);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('cancel drops the pending value', async () => {
    const time = fakeTime();
    const save = vi.fn(async (_value: unknown) => {});
    const scheduler = createSaveScheduler<number>(save, time);

    scheduler.push(1);
    scheduler.cancel();
    await time.advance(DEFAULT_MAX_WAIT);
    expect(save).not.toHaveBeenCalled();
    expect(scheduler.pending).toBe(false);
  });

  it('chains a value pushed during an in-flight write', async () => {
    const time = fakeTime();
    let release: (() => void) | null = null;
    const save = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const scheduler = createSaveScheduler<number>(save, time);

    scheduler.push(1);
    await time.advance(DEFAULT_SAVE_DELAY);
    expect(save).toHaveBeenCalledTimes(1);

    scheduler.push(2);
    // The in-flight write has not resolved, so value 2 waits its turn.
    expect(save).toHaveBeenCalledTimes(1);
    release!();
    await time.advance(DEFAULT_SAVE_DELAY);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith(2);
  });

  it('flush resolves even when nothing is pending', async () => {
    const save = vi.fn(async (_value: unknown) => {});
    const scheduler = createSaveScheduler<number>(save, {});
    await expect(scheduler.flush()).resolves.toBeUndefined();
    expect(save).not.toHaveBeenCalled();
  });
});
