import { describe, expect, it } from 'vitest';

import {
  NOTE_RECENTS_KEY,
  NOTE_RECENTS_LIMIT,
  RecentNotes,
  type RecentStorage,
} from './recents';

function createStorage(initial: Record<string, string> = {}): RecentStorage & {
  readonly data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe('RecentNotes', () => {
  it('starts empty and records ids newest first without duplicates', () => {
    const recents = new RecentNotes(null);
    expect(recents.ids()).toEqual([]);
    recents.record(4);
    recents.record(7);
    recents.record(4);
    expect(recents.ids()).toEqual([4, 7]);
  });

  it('caps the list', () => {
    const recents = new RecentNotes(null);
    for (let id = 0; id < NOTE_RECENTS_LIMIT + 4; id += 1) {
      recents.record(id);
    }
    expect(recents.ids()).toHaveLength(NOTE_RECENTS_LIMIT);
    expect(recents.ids()[0]).toBe(NOTE_RECENTS_LIMIT + 3);
  });

  it('persists and restores across instances', () => {
    const storage = createStorage();
    const recents = new RecentNotes(storage);
    recents.record(11);
    recents.record(22);

    expect(JSON.parse(storage.data.get(NOTE_RECENTS_KEY) ?? '[]')).toEqual([22, 11]);
    expect(new RecentNotes(storage).ids()).toEqual([22, 11]);
  });

  it('ignores corrupt, non-numeric and non-finite entries', () => {
    expect(
      new RecentNotes(createStorage({ [NOTE_RECENTS_KEY]: '{ nope' })).ids(),
    ).toEqual([]);
    expect(
      new RecentNotes(createStorage({ [NOTE_RECENTS_KEY]: '{"a":1}' })).ids(),
    ).toEqual([]);
    expect(
      new RecentNotes(
        createStorage({ [NOTE_RECENTS_KEY]: '[1,"2",null,3.5,1e999,4]' }),
      ).ids(),
    ).toEqual([1, 4]);
  });

  it('refuses non-finite ids', () => {
    const recents = new RecentNotes(null);
    recents.record(Number.NaN);
    recents.record(Number.POSITIVE_INFINITY);
    expect(recents.ids()).toEqual([]);
  });

  it('survives unavailable storage', () => {
    const broken: RecentStorage = {
      getItem() {
        throw new Error('blocked');
      },
      setItem() {
        throw new Error('blocked');
      },
    };
    const recents = new RecentNotes(broken);
    expect(recents.ids()).toEqual([]);
    expect(() => recents.record(5)).not.toThrow();
    expect(() => recents.clear()).not.toThrow();
    expect(recents.ids()).toEqual([]);
  });

  it('clear empties both memory and storage', () => {
    const storage = createStorage();
    const recents = new RecentNotes(storage);
    recents.record(1);
    recents.clear();
    expect(recents.ids()).toEqual([]);
    expect(JSON.parse(storage.data.get(NOTE_RECENTS_KEY) ?? 'null')).toEqual([]);
  });
});