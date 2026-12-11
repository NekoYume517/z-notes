import { describe, expect, it } from 'vitest';

import { createAutosave, type AutosaveTimers } from '../editor/autosave';

class Clock {
  time = 0;
  #tasks: Array<{ id: number; at: number; fn: () => void }> = [];
  #next = 1;
  timers: AutosaveTimers = {
    set: (fn, ms) => {
      const id = this.#next++;
      this.#tasks.push({ id, at: this.time + ms, fn });
      return id;
    },
    clear: (handle) => {
      this.#tasks = this.#tasks.filter((task) => task.id !== handle);
    },
  };
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const due = this.#tasks
        .filter((task) => task.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.#tasks = this.#tasks.filter((task) => task !== due);
      this.time = due.at;
      due.fn();
    }
    this.time = target;
  }
}

async function settle(rounds = 12): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

describe('autosave setTiming', () => {
  it('re-arms a pending save with the new delay', async () => {
    const clock = new Clock();
    let content = 'one';
    let saves = 0;
    const autosave = createAutosave({
      backend: {
        save: async () => {
          saves += 1;
          return { version: 'v' + saves };
        },
        writeDraft: async () => undefined,
        deleteDraft: async () => undefined,
      },
      getContent: () => content,
      debounceMs: 500,
      snapshotMs: 5000,
      timers: clock.timers,
    });

    content = 'two';
    autosave.change();
    clock.advance(200);
    expect(saves).toBe(0);

    autosave.setTiming({ debounceMs: 1000 });
    clock.advance(999);
    await settle();
    expect(saves).toBe(0);
    clock.advance(1);
    await settle();
    expect(saves).toBe(1);
    autosave.dispose();
  });
});
