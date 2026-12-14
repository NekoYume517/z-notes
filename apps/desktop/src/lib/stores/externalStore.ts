import { useSyncExternalStore } from 'react';

type Listener = () => void;

export class ExternalStore {
  #version = 0;
  #listeners = new Set<Listener>();

  subscribe = (listener: Listener) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  getSnapshot = () => this.#version;

  protected observe(keys: Array<keyof this>) {
    for (const key of keys) {
      let current = this[key];
      Object.defineProperty(this, key, {
        configurable: true,
        enumerable: true,
        get: () => current,
        set: (next: typeof current) => {
          if (Object.is(current, next)) return;
          current = next;
          this.#version++;
          this.#listeners.forEach(listener => listener());
        },
      });
    }
  }
}

export function useStore<Store extends ExternalStore>(store: Store): Store {
  useSyncExternalStore(store.subscribe, store.getSnapshot);
  return store;
}
