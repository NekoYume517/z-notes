/**
 * `@tauri-apps/api/event` replacement for the browser build (N70).
 *
 * The desktop shell subscribes to `sync:doc-update` and `sync:status`. In the
 * browser there is no Tauri event bridge, so this module keeps an in-page
 * listener registry; the WebSocket adapter emits the same event names into it.
 * A browser tab also forwards events across tabs via `BroadcastChannel` when
 * available, so two tabs signed into the same account stay in step.
 */

export interface Event<T> {
  event: string;
  id: number;
  payload: T;
}

export type EventCallback<T> = (event: Event<T>) => void;
export type UnlistenFn = () => void;
export type EventTarget = string | unknown;

type AnyCallback = (event: Event<unknown>) => void;

const listeners = new Map<string, Set<AnyCallback>>();
let nextId = 1;
let channel: BroadcastChannel | null = null;

function broadcastChannel(): BroadcastChannel | null {
  if (channel) return channel;
  if (typeof BroadcastChannel === 'undefined') return null;
  channel = new BroadcastChannel('znotes-events');
  channel.onmessage = (message: MessageEvent) => {
    const data = message.data as { event?: string; payload?: unknown } | null;
    if (data && typeof data.event === 'string') {
      deliver(data.event, data.payload, false);
    }
  };
  return channel;
}

function deliver(name: string, payload: unknown, forward: boolean): void {
  const set = listeners.get(name);
  if (set) {
    for (const callback of [...set]) {
      try {
        callback({ event: name, id: nextId++, payload });
      } catch {
        // One failing listener must not starve the others.
      }
    }
  }
  if (forward) {
    try {
      broadcastChannel()?.postMessage({ event: name, payload });
    } catch {
      // Structured-clone failure only drops the cross-tab copy.
    }
  }
}

export async function listen<T>(
  name: string,
  callback: EventCallback<T>,
  _options?: { target?: EventTarget },
): Promise<UnlistenFn> {
  const set = listeners.get(name) ?? new Set<AnyCallback>();
  const wrapped: AnyCallback = (event) => callback(event as Event<T>);
  set.add(wrapped);
  listeners.set(name, set);
  return () => {
    set.delete(wrapped);
    if (set.size === 0) listeners.delete(name);
  };
}

export async function once<T>(
  name: string,
  callback: EventCallback<T>,
  options?: { target?: EventTarget },
): Promise<UnlistenFn> {
  const stop = await listen<T>(name, (event) => {
    void stop();
    callback(event);
  }, options);
  return stop;
}

/** Emit an in-page event (and forward it to other tabs). */
export async function emit<T>(name: string, payload?: T): Promise<void> {
  deliver(name, payload, true);
}

export async function emitTo<T>(
  _target: EventTarget,
  name: string,
  payload?: T,
): Promise<void> {
  deliver(name, payload, true);
}