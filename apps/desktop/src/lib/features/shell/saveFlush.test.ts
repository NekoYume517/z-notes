import { describe, expect, it, vi } from 'vitest';

import {
  initialSaveState,
  type Autosave,
  type SaveState,
} from '../editor/autosave';
import {
  attachSaveFlushListeners,
  flushPendingSave,
  focusLeftContainer,
  type SaveFlushDocument,
  type SaveFlushWindow,
} from './saveFlush';

function fakeController(state: SaveState): { controller: Autosave; flush: ReturnType<typeof vi.fn> } {
  const flush = vi.fn(async () => ({ saved: true as const }));
  const controller = {
    state,
    flush,
  } as unknown as Autosave;
  return { controller, flush };
}

function fakeTarget() {
  const listeners = new Map<string, () => void>();
  return {
    addEventListener: vi.fn((type: string, listener: () => void) => {
      listeners.set(type, listener);
    }),
    removeEventListener: vi.fn((type: string) => {
      listeners.delete(type);
    }),
    fire(type: string) {
      listeners.get(type)?.();
    },
    has(type: string) {
      return listeners.has(type);
    },
  };
}

describe('flushPendingSave', () => {
  it('flushes a cleanly pending note immediately', () => {
    const { controller, flush } = fakeController({
      ...initialSaveState('v1'),
      revision: 2,
    });
    expect(flushPendingSave(controller)).toBe(true);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('also flushes while a save is in flight (the controller queues it)', () => {
    const { controller, flush } = fakeController({
      ...initialSaveState('v1'),
      revision: 2,
      status: 'saving',
    });
    expect(flushPendingSave(controller)).toBe(true);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('never writes when the note is clean', () => {
    const { controller, flush } = fakeController(initialSaveState('v1'));
    expect(flushPendingSave(controller)).toBe(false);
    expect(flush).not.toHaveBeenCalled();
  });

  it('never retries a paused conflict or failure blindly', () => {
    const conflict = fakeController({
      ...initialSaveState('v1'),
      revision: 1,
      status: 'conflict',
    });
    const error = fakeController({
      ...initialSaveState('v1'),
      revision: 1,
      status: 'error',
      error: 'disk full',
    });
    expect(flushPendingSave(conflict.controller)).toBe(false);
    expect(flushPendingSave(error.controller)).toBe(false);
    expect(conflict.flush).not.toHaveBeenCalled();
    expect(error.flush).not.toHaveBeenCalled();
  });

  it('ignores a missing controller', () => {
    expect(flushPendingSave(null)).toBe(false);
    expect(flushPendingSave(undefined)).toBe(false);
  });
});

describe('focusLeftContainer', () => {
  it('keeps focus inside the pane (title, toolbar, meta row)', () => {
    const pane = document.createElement('div');
    const toolbar = document.createElement('button');
    pane.appendChild(toolbar);
    expect(focusLeftContainer(pane, toolbar)).toBe(false);
  });

  it('detects focus moving to another element or nowhere', () => {
    const pane = document.createElement('div');
    const outside = document.createElement('button');
    expect(focusLeftContainer(pane, outside)).toBe(true);
    expect(focusLeftContainer(pane, null)).toBe(true);
  });
});

describe('attachSaveFlushListeners', () => {
  function setup(state: SaveState) {
    const { controller, flush } = fakeController(state);
    const win = fakeTarget();
    const docTarget = {
      ...fakeTarget(),
      visibilityState: 'visible' as DocumentVisibilityState,
    };
    const cleanup = attachSaveFlushListeners(
      () => controller,
      {
        windowTarget: win as unknown as SaveFlushWindow,
        documentTarget: docTarget as unknown as SaveFlushDocument,
      },
    );
    return { cleanup, flush, win, docTarget };
  }

  it('saves pending edits when the window loses focus', () => {
    const { cleanup, flush, win } = setup({ ...initialSaveState('v1'), revision: 1 });
    win.fire('blur');
    expect(flush).toHaveBeenCalledTimes(1);
    cleanup();
    expect(win.has('blur')).toBe(false);
  });

  it('saves pending edits when the page is hidden, not when visible', () => {
    const { cleanup, flush, docTarget } = setup({ ...initialSaveState('v1'), revision: 1 });
    docTarget.visibilityState = 'visible';
    docTarget.fire('visibilitychange');
    expect(flush).not.toHaveBeenCalled();
    docTarget.visibilityState = 'hidden';
    docTarget.fire('visibilitychange');
    expect(flush).toHaveBeenCalledTimes(1);
    cleanup();
    expect(docTarget.has('visibilitychange')).toBe(false);
  });

  it('does not flush clean, conflicting or failed notes on blur/hide', () => {
    for (const state of [
      initialSaveState('v1'),
      { ...initialSaveState('v1'), revision: 1, status: 'conflict' as const },
      { ...initialSaveState('v1'), revision: 1, status: 'error' as const, error: 'x' },
    ]) {
      const { cleanup, flush, win, docTarget } = setup(state);
      win.fire('blur');
      docTarget.visibilityState = 'hidden';
      docTarget.fire('visibilitychange');
      expect(flush).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it('tolerates a controller that disappears before an event fires', () => {
    const win = fakeTarget();
    const docTarget = { ...fakeTarget(), visibilityState: 'hidden' as DocumentVisibilityState };
    const cleanup = attachSaveFlushListeners(
      () => null,
      {
        windowTarget: win as unknown as SaveFlushWindow,
        documentTarget: docTarget as unknown as SaveFlushDocument,
      },
    );
    expect(() => {
      win.fire('blur');
      docTarget.fire('visibilitychange');
    }).not.toThrow();
    cleanup();
  });
});
