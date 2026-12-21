import { describe, expect, it, vi } from 'vitest';
import { UpdateStore, type UpdateApi } from './updateService';
import { UpdateScheduler } from './updateScheduler';
import { UPDATE_TICK_MS } from './updateModel';

const INFO = {
  current_version: '0.1.0',
  latest_version: '0.1.0',
  has_update: false,
  release_url: 'https://github.com/NekoYume517/z-notes/releases',
  release_name: '',
  notes: '',
  published_at: null,
  asset: null,
  checked_at: 1_700_000_000,
};

function fakeApi() {
  const api: UpdateApi = {
    check: vi.fn(async () => ({ ...INFO })),
    download: vi.fn(),
    install: vi.fn(),
    openRelease: vi.fn(),
    listenProgress: vi.fn(async () => () => {}),
  };
  return api;
}

function fakeTimers() {
  let callback: (() => void) | null = null;
  let intervalMs = 0;
  const cleared: unknown[] = [];
  const set = vi.fn((cb: () => void, ms: number) => {
    callback = cb;
    intervalMs = ms;
    return 42 as unknown as ReturnType<typeof setInterval>;
  });
  const clear = vi.fn((handle: ReturnType<typeof setInterval>) => {
    cleared.push(handle);
  });
  return {
    set,
    clear,
    cleared,
    get intervalMs() {
      return intervalMs;
    },
    fire() {
      callback?.();
    },
  };
}

describe('UpdateScheduler', () => {
  it('checks immediately on start when no previous check exists, then every minute', async () => {
    const api = fakeApi();
    const store = new UpdateStore({ api, storage: null, now: () => 1_700_000_000_000 });
    const timers = fakeTimers();
    const scheduler = new UpdateScheduler({
      store,
      getSettings: () => ({ autoUpdateCheck: true, updateIntervalHours: 12 }),
      now: () => 1_700_000_000_000,
      setInterval: timers.set,
      clearInterval: timers.clear,
    });
    scheduler.start();
    expect(api.check).toHaveBeenCalledTimes(1);
    expect(timers.set).toHaveBeenCalledWith(expect.any(Function), UPDATE_TICK_MS);
    expect(timers.intervalMs).toBe(60_000);
    expect(scheduler.running).toBe(true);
    await vi.waitFor(() => expect(store.phase).toBe('latest'));

    // Still within the 12h window: firing the timer does not check again.
    timers.fire();
    expect(api.check).toHaveBeenCalledTimes(1);

    scheduler.stop();
    expect(timers.clear).toHaveBeenCalledWith(42);
    expect(scheduler.running).toBe(false);
  });

  it('waits the configured interval before the next automatic check', async () => {
    let now = 1_700_000_000_000;
    const api = fakeApi();
    const store = new UpdateStore({ api, storage: null, now: () => now });
    const timers = fakeTimers();
    let intervalHours = 12;
    const scheduler = new UpdateScheduler({
      store,
      getSettings: () => ({ autoUpdateCheck: true, updateIntervalHours: intervalHours }),
      now: () => now,
      setInterval: timers.set,
      clearInterval: timers.clear,
    });
    scheduler.start();
    await vi.waitFor(() => expect(store.phase).toBe('latest'));

    now += 11 * 60 * 60 * 1000;
    timers.fire();
    expect(api.check).toHaveBeenCalledTimes(1);

    now += 60 * 60 * 1000;
    timers.fire();
    await vi.waitFor(() => expect(api.check).toHaveBeenCalledTimes(2));

    // Switching to the 6h cadence makes the next tick due sooner.
    await vi.waitFor(() => expect(store.phase).toBe('latest'));
    intervalHours = 6;
    now += 6 * 60 * 60 * 1000;
    timers.fire();
    await vi.waitFor(() => expect(api.check).toHaveBeenCalledTimes(3));
    scheduler.stop();
  });

  it('does nothing while automatic checks are turned off', async () => {
    const api = fakeApi();
    const store = new UpdateStore({ api, storage: null, now: () => 1_700_000_000_000 });
    const timers = fakeTimers();
    const scheduler = new UpdateScheduler({
      store,
      getSettings: () => ({ autoUpdateCheck: false, updateIntervalHours: 12 }),
      now: () => 1_700_000_000_000,
      setInterval: timers.set,
      clearInterval: timers.clear,
    });
    scheduler.start();
    expect(api.check).not.toHaveBeenCalled();
    timers.fire();
    expect(api.check).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it('pauses and resumes with window visibility without duplicating timers', async () => {
    const api = fakeApi();
    const store = new UpdateStore({ api, storage: null, now: () => 1_700_000_000_000 });
    const timers = fakeTimers();
    const scheduler = new UpdateScheduler({
      store,
      getSettings: () => ({ autoUpdateCheck: true, updateIntervalHours: 12 }),
      now: () => 1_700_000_000_000,
      setInterval: timers.set,
      clearInterval: timers.clear,
    });
    scheduler.start();
    scheduler.start();
    expect(timers.set).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(store.phase).toBe('latest'));
    scheduler.setActive(false);
    expect(scheduler.running).toBe(false);
    scheduler.setActive(false);
    expect(timers.clear).toHaveBeenCalledTimes(1);
    scheduler.setActive(true);
    expect(timers.set).toHaveBeenCalledTimes(2);
    expect(api.check).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('skips a tick while a check or install is already running', async () => {
    const api = fakeApi();
    const store = new UpdateStore({ api, storage: null, now: () => 1_700_000_000_000 });
    const timers = fakeTimers();
    store.phase = 'checking';
    const scheduler = new UpdateScheduler({
      store,
      getSettings: () => ({ autoUpdateCheck: true, updateIntervalHours: 12 }),
      now: () => 1_700_000_000_000,
      setInterval: timers.set,
      clearInterval: timers.clear,
    });
    scheduler.tick();
    expect(api.check).not.toHaveBeenCalled();
    store.phase = 'idle';
    store.installPhase = 'downloading';
    scheduler.tick();
    expect(api.check).not.toHaveBeenCalled();
  });
});
