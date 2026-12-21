/**
 * N14 autosave tests: the pure save state machine, the debounce/queue
 * controller (driven by an injected clock and fake backend), crash-snapshot
 * cadence, conflict resolution and the startup-recovery helpers.
 */
import { describe, expect, it, vi } from 'vitest';

import { mergeNoteText } from '../sync/noteMerge';
import {
  AUTOSAVE_DEBOUNCE_MS,
  AUTOSAVE_SNAPSHOT_MS,
  AutosaveConflictError,
  CONFLICT_ACTIONS,
  CONFLICT_PROMPT,
  conflictRemoteVersion,
  createAutosave,
  createTauriAutosaveBackend,
  draftDisplayTitle,
  draftNoteAvailable,
  draftRecoveryPrompt,
  draftSavedAtLabel,
  initialSaveState,
  isAutosaveConflict,
  isSavePending,
  pendingRecoveryDrafts,
  reduceSaveState,
  saveIndicatorFor,
  saveStateUiKey,
  saveStatusLabel,
  type AutosaveBackend,
  type AutosaveOptions,
  type AutosaveTimers,
  type SaveState,
} from './autosave';

/* -------------------------------------------------------------------------- */
/* Test doubles                                                                */
/* -------------------------------------------------------------------------- */

interface TimerTask {
  id: number;
  at: number;
  callback: () => void;
}

/** Deterministic replacement for setTimeout/clearTimeout. */
class FakeClock {
  time = 0;
  #tasks: TimerTask[] = [];
  #nextId = 1;

  readonly timers: AutosaveTimers = {
    set: (callback, ms) => {
      const id = this.#nextId++;
      this.#tasks.push({ id, at: this.time + ms, callback });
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
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.#tasks = this.#tasks.filter((task) => task !== due);
      this.time = due.at;
      due.callback();
    }
    this.time = target;
  }

  get pendingTimers(): number {
    return this.#tasks.length;
  }
}

/** Let every already-resolvable promise chain run. */
async function settle(rounds = 24): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface SaveCall {
  content: string;
  expectedVersion: string | null;
}

interface DraftCall {
  content: string;
  baseVersion: string | null;
}

interface Harness {
  clock: FakeClock;
  autosave: ReturnType<typeof createAutosave>;
  saves: SaveCall[];
  drafts: DraftCall[];
  deleted: number;
  setContent(value: string): void;
  backend: AutosaveBackend;
}

function harness(
  options: Partial<AutosaveOptions> & { save?: AutosaveBackend['save'] } = {},
): Harness {
  const clock = new FakeClock();
  let content = 'initial';
  const saves: SaveCall[] = [];
  const drafts: DraftCall[] = [];
  const state = { deleted: 0 };

  const backend: AutosaveBackend = {
    save:
      options.save ??
      (async (next, expectedVersion) => {
        saves.push({ content: next, expectedVersion });
        return { version: `v${saves.length}` };
      }),
    async writeDraft(next, baseVersion) {
      drafts.push({ content: next, baseVersion });
    },
    async deleteDraft() {
      state.deleted += 1;
    },
  };

  const { save: _saveOverride, ...rest } = options;
  const autosave = createAutosave({
    backend,
    getContent: () => content,
    version: 'v0',
    timers: clock.timers,
    ...rest,
  });

  return {
    clock,
    autosave,
    saves,
    drafts,
    get deleted() {
      return state.deleted;
    },
    setContent(value) {
      content = value;
    },
    backend,
  };
}

/* -------------------------------------------------------------------------- */
/* State machine                                                               */
/* -------------------------------------------------------------------------- */

describe('save state machine', () => {
  it('starts idle, clean and versioned', () => {
    const state = initialSaveState('v1');
    expect(state).toEqual({
      status: 'idle',
      revision: 0,
      savedRevision: 0,
      version: 'v1',
      error: null,
      conflict: null,
    });
    expect(isSavePending(state)).toBe(false);
  });

  it('marks an edit pending without claiming it was saved', () => {
    const state = reduceSaveState(initialSaveState('v1'), { type: 'edit', revision: 1 });
    expect(state.status).toBe('idle');
    expect(isSavePending(state)).toBe(true);
  });

  it('keeps the edit while a save is in flight', () => {
    let state = reduceSaveState(initialSaveState('v1'), { type: 'edit', revision: 1 });
    state = reduceSaveState(state, { type: 'save-started', revision: 1 });
    state = reduceSaveState(state, { type: 'edit', revision: 2 });
    expect(state.status).toBe('saving');
    expect(state.revision).toBe(2);
  });

  it('only reports saved once the newest revision reached the disk', () => {
    let state = reduceSaveState(initialSaveState('v1'), { type: 'edit', revision: 1 });
    state = reduceSaveState(state, { type: 'save-started', revision: 1 });
    state = reduceSaveState(state, { type: 'edit', revision: 2 });
    state = reduceSaveState(state, { type: 'save-succeeded', revision: 1, version: 'v2' });
    expect(state.status).toBe('idle');
    expect(state.version).toBe('v2');
    expect(isSavePending(state)).toBe(true);

    state = reduceSaveState(state, { type: 'save-succeeded', revision: 2, version: 'v3' });
    expect(state.status).toBe('saved');
    expect(isSavePending(state)).toBe(false);
  });

  it('enters conflict without overwriting or forgetting the local content', () => {
    let state = reduceSaveState(initialSaveState('v1'), { type: 'edit', revision: 1 });
    state = reduceSaveState(state, { type: 'save-started', revision: 1 });
    state = reduceSaveState(state, {
      type: 'save-conflicted',
      revision: 1,
      expectedVersion: 'v1',
      remoteVersion: 'v9',
      localContent: 'local text',
    });
    expect(state.status).toBe('conflict');
    expect(state.conflict).toEqual({
      expectedVersion: 'v1',
      remoteVersion: 'v9',
      localContent: 'local text',
    });
    expect(isSavePending(state)).toBe(true);
    expect(state.version).toBe('v1');
  });

  it('stays conflicted when the user keeps typing', () => {
    let state = reduceSaveState(initialSaveState('v1'), { type: 'edit', revision: 1 });
    state = reduceSaveState(state, {
      type: 'save-conflicted',
      revision: 1,
      expectedVersion: 'v1',
      remoteVersion: null,
      localContent: 'a',
    });
    state = reduceSaveState(state, { type: 'edit', revision: 2 });
    state = reduceSaveState(state, { type: 'save-started', revision: 2 });
    expect(state.status).toBe('conflict');
    expect(state.revision).toBe(2);
  });

  it('keep-local retries against the reported remote version', () => {
    let state = reduceSaveState(initialSaveState('v1'), { type: 'edit', revision: 1 });
    state = reduceSaveState(state, {
      type: 'save-conflicted',
      revision: 1,
      expectedVersion: 'v1',
      remoteVersion: 'v9',
      localContent: 'a',
    });
    state = reduceSaveState(state, { type: 'keep-local' });
    expect(state.status).toBe('saving');
    expect(state.version).toBe('v9');
    expect(state.conflict).toBeNull();
  });

  it('keep-local without a reported version forces the next write', () => {
    let state = reduceSaveState(initialSaveState('v1'), { type: 'edit', revision: 1 });
    state = reduceSaveState(state, {
      type: 'save-conflicted',
      revision: 1,
      expectedVersion: 'v1',
      remoteVersion: null,
      localContent: 'a',
    });
    state = reduceSaveState(state, { type: 'keep-local' });
    expect(state.version).toBeNull();
  });

  it('discard-local adopts the reloaded version and drops pending edits', () => {
    let state = reduceSaveState(initialSaveState('v1'), { type: 'edit', revision: 1 });
    state = reduceSaveState(state, {
      type: 'save-conflicted',
      revision: 1,
      expectedVersion: 'v1',
      remoteVersion: 'v9',
      localContent: 'a',
    });
    state = reduceSaveState(state, { type: 'discard-local', version: 'v9' });
    expect(state.status).toBe('idle');
    expect(state.version).toBe('v9');
    expect(isSavePending(state)).toBe(false);
    expect(state.conflict).toBeNull();
  });

  it('records failures and lets the next edit retry', () => {
    let state = reduceSaveState(initialSaveState('v1'), { type: 'edit', revision: 1 });
    state = reduceSaveState(state, { type: 'save-failed', revision: 1, message: 'disk full' });
    expect(state.status).toBe('error');
    expect(state.error).toBe('disk full');

    state = reduceSaveState(state, { type: 'edit', revision: 2 });
    expect(state.status).toBe('idle');
    expect(state.error).toBeNull();
  });
});

describe('status labels', () => {
  it('describes every state without animation', () => {
    expect(saveStatusLabel(initialSaveState('v1'))).toBe('就绪');
    expect(saveStatusLabel({ ...initialSaveState('v1'), revision: 1 })).toBe('待保存');
    expect(saveStatusLabel({ ...initialSaveState('v1'), status: 'saving' })).toBe('保存中…');
    expect(saveStatusLabel({ ...initialSaveState('v1'), status: 'saved' })).toBe('已保存');
    expect(saveStatusLabel({ ...initialSaveState('v1'), status: 'conflict' })).toBe('内容冲突');
    expect(saveStatusLabel({ ...initialSaveState('v1'), status: 'error' })).toBe('保存失败');
  });

  it('offers exactly the two conflict actions', () => {
    expect(CONFLICT_ACTIONS).toEqual({ keepLocal: '保留本地', discardLocal: '放弃本地' });
    expect(CONFLICT_PROMPT).toContain('外部修改');
  });
});

/* -------------------------------------------------------------------------- */
/* Debounce and queueing                                                       */
/* -------------------------------------------------------------------------- */

describe('debounced saving', () => {
  it('saves once, 500ms after the last change, with the last content', async () => {
    const h = harness();
    h.setContent('a');
    h.autosave.change();
    h.clock.advance(200);
    h.setContent('ab');
    h.autosave.change();
    h.clock.advance(200);
    h.setContent('abc');
    h.autosave.change();

    h.clock.advance(AUTOSAVE_DEBOUNCE_MS - 1);
    await settle();
    expect(h.saves).toEqual([]);

    h.clock.advance(1);
    await settle();
    expect(h.saves).toEqual([{ content: 'abc', expectedVersion: 'v0' }]);
    expect(h.autosave.state.status).toBe('saved');
  });

  it('tracks the text of the last successful write, seeded from the load', async () => {
    const h = harness({ initialContent: 'loaded' });
    expect(h.autosave.lastSavedContent).toBe('loaded');

    h.setContent('edited');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();

    expect(h.autosave.lastSavedContent).toBe('edited');
  });

  it('leaves the saved-content baseline untouched when a save fails', async () => {
    const h = harness({
      initialContent: 'on disk',
      save: async () => {
        throw new Error('disk full');
      },
    });
    h.setContent('unsaved');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();

    expect(h.autosave.state.status).toBe('error');
    expect(h.autosave.lastSavedContent).toBe('on disk');
  });

  it('carries the version returned by the previous save', async () => {
    const h = harness();
    h.setContent('one');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();

    h.setContent('two');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();

    expect(h.saves).toEqual([
      { content: 'one', expectedVersion: 'v0' },
      { content: 'two', expectedVersion: 'v1' },
    ]);
  });

  it('queues a change that lands while a save is in flight', async () => {
    const first = deferred<{ version: string }>();
    const calls: SaveCall[] = [];
    const h = harness({
      save: (content, expectedVersion) => {
        calls.push({ content, expectedVersion });
        return calls.length === 1 ? first.promise : Promise.resolve({ version: 'v2' });
      },
    });

    h.setContent('first');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();
    expect(calls).toHaveLength(1);
    expect(h.autosave.state.status).toBe('saving');

    h.setContent('second');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();
    expect(calls).toHaveLength(1);

    first.resolve({ version: 'v1' });
    await settle();
    expect(calls).toEqual([
      { content: 'first', expectedVersion: 'v0' },
      { content: 'second', expectedVersion: 'v1' },
    ]);
    expect(h.autosave.state.status).toBe('saved');
  });

  it('flush writes immediately instead of waiting for the debounce', async () => {
    const h = harness();
    h.setContent('latest');
    h.autosave.change();

    const result = await h.autosave.flush();
    expect(result).toEqual({ saved: true });
    expect(h.saves).toEqual([{ content: 'latest', expectedVersion: 'v0' }]);
    expect(h.clock.pendingTimers).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Conflict handling                                                           */
/* -------------------------------------------------------------------------- */

describe('conflict handling', () => {
  function conflictingHarness(remoteVersion: string | null = 'remote-9') {
    return harness({
      save: async () => {
        throw new AutosaveConflictError('note changed outside the editor', remoteVersion);
      },
    });
  }

  it('pauses autosave and keeps the local content', async () => {
    const h = conflictingHarness();
    h.setContent('local');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();

    expect(h.autosave.state.status).toBe('conflict');
    expect(h.autosave.state.conflict).toEqual({
      expectedVersion: 'v0',
      remoteVersion: 'remote-9',
      localContent: 'local',
    });

    h.setContent('local, still typing');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_SNAPSHOT_MS * 2);
    await settle();
    expect(h.autosave.state.status).toBe('conflict');
  });

  it('keep-local overwrites with the reported remote version', async () => {
    let conflict = true;
    const calls: SaveCall[] = [];
    const h = harness({
      save: async (content, expectedVersion) => {
        calls.push({ content, expectedVersion });
        if (conflict) throw new AutosaveConflictError('conflict', 'remote-9');
        return { version: 'v10' };
      },
    });

    h.setContent('local');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();
    expect(h.autosave.state.status).toBe('conflict');

    conflict = false;
    h.setContent('local v2');
    h.autosave.change();
    await h.autosave.keepLocal();
    await settle();

    expect(calls.at(-1)).toEqual({ content: 'local v2', expectedVersion: 'remote-9' });
    expect(h.autosave.state.status).toBe('saved');
  });

  it('discard-local reloads the note and clears the conflict', async () => {
    const reload = vi.fn(async () => ({ version: 'remote-9' }));
    const h = harness({
      save: async () => {
        throw new AutosaveConflictError('conflict', 'remote-9');
      },
      reload,
    });

    h.setContent('local');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();

    await h.autosave.discardLocal();
    await settle();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(h.autosave.state.status).toBe('idle');
    expect(h.autosave.state.conflict).toBeNull();
    expect(h.autosave.state.version).toBe('remote-9');
    expect(isSavePending(h.autosave.state)).toBe(false);
    expect(h.deleted).toBe(1);
  });
});

/* -------------------------------------------------------------------------- */
/* Crash snapshots                                                             */
/* -------------------------------------------------------------------------- */

describe('crash snapshots', () => {
  it('writes a snapshot every 5s while dirty', async () => {
    const pendingSave = deferred<{ version: string }>();
    const h = harness({ save: () => pendingSave.promise });

    h.setContent('draft 1');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_SNAPSHOT_MS);
    await settle();
    expect(h.drafts).toEqual([{ content: 'draft 1', baseVersion: 'v0' }]);

    h.setContent('draft 2');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_SNAPSHOT_MS);
    await settle();
    expect(h.drafts).toEqual([
      { content: 'draft 1', baseVersion: 'v0' },
      { content: 'draft 2', baseVersion: 'v0' },
    ]);
    expect(h.deleted).toBe(0);
  });

  it('deletes the snapshot and stops snapshotting after a successful save', async () => {
    const h = harness();
    h.setContent('saved content');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();

    expect(h.autosave.state.status).toBe('saved');
    expect(h.deleted).toBe(1);

    h.clock.advance(AUTOSAVE_SNAPSHOT_MS * 3);
    await settle();
    expect(h.drafts).toEqual([]);
  });

  it('keeps a snapshot that holds input newer than the finished save', async () => {
    const pending: Deferred<{ version: string }>[] = [];
    const h = harness({
      save: () => {
        const call = deferred<{ version: string }>();
        pending.push(call);
        return call.promise;
      },
    });

    h.setContent('on disk');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();
    expect(pending).toHaveLength(1);

    // The snapshot timer fires while the save is in flight, capturing input the
    // save does not carry.
    h.setContent('typed while saving');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_SNAPSHOT_MS);
    await settle();
    expect(h.drafts).toEqual([{ content: 'typed while saving', baseVersion: 'v0' }]);

    pending[0].resolve({ version: 'v1' });
    await settle();

    // The save covered only the old text, so the snapshot must survive: it is
    // the only copy of the newer input. The follow-up save is still in flight.
    expect(pending).toHaveLength(2);
    expect(h.deleted).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Paused flush                                                                */
/* -------------------------------------------------------------------------- */

describe('flush while autosave is paused', () => {
  it('writes nothing in the conflict state', async () => {
    let calls = 0;
    const h = harness({
      save: async () => {
        calls += 1;
        throw new AutosaveConflictError('conflict', 'remote-9');
      },
    });

    h.setContent('local');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();
    expect(h.autosave.state.status).toBe('conflict');
    expect(calls).toBe(1);

    // Closing the window (or blurring) must not silently overwrite the
    // external change; the caller has to resolve the conflict first. The
    // result says so explicitly instead of implying the write happened.
    const result = await h.autosave.flush();
    await settle();
    expect(result).toEqual({ saved: false, paused: 'conflict' });
    expect(calls).toBe(1);
    expect(h.autosave.state.status).toBe('conflict');
    expect(isSavePending(h.autosave.state)).toBe(true);
  });

  it('writes nothing in the error state until retry is called', async () => {
    let calls = 0;
    const h = harness({
      save: async () => {
        calls += 1;
        throw new Error('disk full');
      },
    });

    h.setContent('local');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();
    expect(h.autosave.state.status).toBe('error');
    expect(calls).toBe(1);

    const result = await h.autosave.flush();
    await settle();
    expect(result).toEqual({ saved: false, paused: 'error' });
    expect(calls).toBe(1);
    expect(h.autosave.state.status).toBe('error');
    expect(isSavePending(h.autosave.state)).toBe(true);

    // An explicit retry is the way out; it re-attempts the write.
    await h.autosave.retry();
    await settle();
    expect(calls).toBe(2);
  });

  it('reports nothing was written when the controller is disposed', async () => {
    const h = harness();
    h.setContent('never saved');
    h.autosave.change();
    h.autosave.dispose();

    const result = await h.autosave.flush();
    expect(result).toEqual({ saved: false, cancelled: true });
    expect(h.saves).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Failures                                                                    */
/* -------------------------------------------------------------------------- */

describe('failed saves', () => {
  it('reports the error and retries on request', async () => {
    let failures = 1;
    const h = harness({
      save: async () => {
        if (failures > 0) {
          failures -= 1;
          throw new Error('disk full');
        }
        return { version: 'v1' };
      },
    });

    h.setContent('content');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();
    expect(h.autosave.state.status).toBe('error');
    expect(h.autosave.state.error).toBe('disk full');

    await h.autosave.retry();
    await settle();
    expect(h.autosave.state.status).toBe('saved');
  });
});

/* -------------------------------------------------------------------------- */
/* Startup recovery                                                            */
/* -------------------------------------------------------------------------- */

describe('startup recovery', () => {
  it('offers only the drafts newer than their note', () => {
    const drafts = [
      { note_id: 1, title: '新草稿', saved_at: '2026-12-10T10:00:00.000Z', newer_than_note: true },
      { note_id: 2, title: '旧草稿', saved_at: '2026-12-09T10:00:00.000Z', newer_than_note: false },
    ];
    expect(pendingRecoveryDrafts(drafts).map((draft) => draft.note_id)).toEqual([1]);
  });

  it('builds a prompt that names the note', () => {
    const prompt = draftRecoveryPrompt({
      note_id: 3,
      title: '会议记录',
      saved_at: '2026-12-10T10:00:00.000Z',
      newer_than_note: true,
    });
    expect(prompt).toContain('会议记录');
    expect(prompt).toContain('2026-12-10T10:00:00.000Z');

    const orphan = draftRecoveryPrompt({
      note_id: 4,
      title: '',
      saved_at: '2026-12-10T10:00:00.000Z',
      newer_than_note: true,
    });
    expect(orphan).toContain('#4');
  });

  it('labels the persistent save-status chip for every state', () => {
    const base = initialSaveState('v1');
    expect(saveIndicatorFor(base)).toEqual({ label: '已保存', state: 'saved' });
    expect(saveIndicatorFor({ ...base, revision: 1 })).toEqual({ label: '待保存', state: 'pending' });
    expect(saveIndicatorFor({ ...base, status: 'saving' })).toEqual({
      label: '保存中…',
      state: 'saving',
    });
    expect(saveIndicatorFor({ ...base, status: 'saved' })).toEqual({ label: '已保存', state: 'saved' });
    expect(saveIndicatorFor({ ...base, status: 'error', error: 'x' })).toEqual({
      label: '保存失败',
      state: 'error',
    });
    expect(
      saveIndicatorFor({
        ...base,
        status: 'conflict',
        conflict: { expectedVersion: 'v1', remoteVersion: null, localContent: 'a' },
      }),
    ).toEqual({ label: '内容冲突', state: 'conflict' });
  });

  it('formats draft rows and detects vanished notes', () => {
    expect(draftDisplayTitle({ note_id: 7, title: '  周报  ' })).toBe('周报');
    expect(draftDisplayTitle({ note_id: 7, title: '   ' })).toBe('笔记 #7');
    expect(draftNoteAvailable({ note_mtime: '2026-12-10T10:00:00.000Z' })).toBe(true);
    expect(draftNoteAvailable({ note_mtime: null })).toBe(false);
    expect(draftNoteAvailable({})).toBe(false);

    const local = new Date(2026, 11, 10, 9, 5, 0);
    expect(draftSavedAtLabel(local.toISOString())).toBe('2026-12-10 09:05');
    expect(draftSavedAtLabel('not-a-date')).toBe('not-a-date');
  });
});

/* -------------------------------------------------------------------------- */
/* Wire mapping                                                                */
/* -------------------------------------------------------------------------- */

describe('conflict wire shape', () => {
  it('recognizes backend CONFLICT errors and their detail', () => {
    const error = { code: 'CONFLICT' as const, message: 'changed', detail: 'v9' };
    expect(isAutosaveConflict(error)).toBe(true);
    expect(conflictRemoteVersion(error)).toBe('v9');
    expect(isAutosaveConflict(new Error('io'))).toBe(false);
    expect(conflictRemoteVersion(new Error('io'))).toBeNull();
  });
});

describe('tauri backend adapter', () => {
  it('maps a CONFLICT envelope to AutosaveConflictError with the remote version', async () => {
    const writeNote = vi.fn(async () => ({
      status: 'error' as const,
      error: { code: 'CONFLICT' as const, message: 'changed elsewhere', detail: 'v9' },
    }));
    vi.doMock('../../ipc/bindings', () => ({ commands: { writeNote } }));

    const backend = createTauriAutosaveBackend('/vault/.znotes/index.db', 7);
    const failure = await backend.save('body', 'v1').catch((error: unknown) => error);

    expect(writeNote).toHaveBeenCalledWith('/vault/.znotes/index.db', 7, 'body', 'v1');
    expect(isAutosaveConflict(failure)).toBe(true);
    expect(conflictRemoteVersion(failure)).toBe('v9');

    vi.doUnmock('../../ipc/bindings');
  });
});

/* -------------------------------------------------------------------------- */
/* Emissions                                                                   */
/* -------------------------------------------------------------------------- */

describe('state notifications', () => {
  it('notifies subscribers for every transition and stops after dispose', () => {
    const h = harness();
    const seen: SaveState['status'][] = [];
    const unsubscribe = h.autosave.subscribe((state) => seen.push(state.status));

    h.autosave.change();
    expect(seen).toEqual(['idle']);

    unsubscribe();
    h.autosave.change();
    expect(seen).toEqual(['idle']);
    h.autosave.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Collaborator auto-merge (conflict -> merge -> retry, no banner)             */
/* -------------------------------------------------------------------------- */

describe('collaborator auto-merge on conflict', () => {
  it('calls autoMerge once on a conflict and retries the save without entering conflict', async () => {
    const calls: SaveCall[] = [];
    const autoMerge = vi.fn(async ({ content }: { content: string }) => ({
      content: `${content}+remote`,
      version: 'remote-9',
    }));
    const h = harness({
      autoMerge,
      save: async (content, expectedVersion) => {
        calls.push({ content, expectedVersion });
        if (expectedVersion === 'v0') throw new AutosaveConflictError('conflict', 'remote-9');
        return { version: 'v10' };
      },
    });

    h.setContent('local');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();

    expect(autoMerge).toHaveBeenCalledTimes(1);
    expect(autoMerge).toHaveBeenCalledWith({
      content: 'local',
      expectedVersion: 'v0',
      remoteVersion: 'remote-9',
    });
    expect(calls).toEqual([
      { content: 'local', expectedVersion: 'v0' },
      { content: 'local+remote', expectedVersion: 'remote-9' },
    ]);
    expect(h.autosave.state.status).toBe('saved');
    expect(h.autosave.state.conflict).toBeNull();
    expect(h.autosave.state.version).toBe('v10');
    expect(h.autosave.lastSavedContent).toBe('local+remote');
    expect(isSavePending(h.autosave.state)).toBe(false);
    expect(h.deleted).toBe(1);
  });

  it('falls back to the conflict banner when autoMerge returns null', async () => {
    const autoMerge = vi.fn(async () => null);
    const h = harness({
      autoMerge,
      save: async () => {
        throw new AutosaveConflictError('conflict', 'remote-9');
      },
    });

    h.setContent('local');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();

    expect(autoMerge).toHaveBeenCalledTimes(1);
    expect(h.autosave.state.status).toBe('conflict');
    expect(h.autosave.state.conflict).toEqual({
      expectedVersion: 'v0',
      remoteVersion: 'remote-9',
      localContent: 'local',
    });
  });

  it('enters conflict when the merged retry conflicts again', async () => {
    const calls: SaveCall[] = [];
    const autoMerge = vi.fn(async ({ content }: { content: string }) => ({
      content: `${content}+merged`,
      version: 'remote-9',
    }));
    const h = harness({
      autoMerge,
      save: async (content, expectedVersion) => {
        calls.push({ content, expectedVersion });
        if (expectedVersion === 'v0') throw new AutosaveConflictError('conflict', 'remote-9');
        throw new AutosaveConflictError('still conflicted', 'remote-12');
      },
    });

    h.setContent('local');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();

    expect(autoMerge).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      { content: 'local', expectedVersion: 'v0' },
      { content: 'local+merged', expectedVersion: 'remote-9' },
    ]);
    expect(h.autosave.state.status).toBe('conflict');
    expect(h.autosave.state.conflict).toEqual({
      expectedVersion: 'remote-9',
      remoteVersion: 'remote-12',
      localContent: 'local+merged',
    });
  });

  it('keeps typing made during the merge and saves the newest content afterwards', async () => {
    const merged = deferred<{ content: string; version: string } | null>();
    const calls: SaveCall[] = [];
    const h = harness({
      autoMerge: () =>
        merged.promise.then((value) =>
          value ? { content: value.content, version: value.version } : null,
        ),
      save: async (content, expectedVersion) => {
        calls.push({ content, expectedVersion });
        if (calls.length === 1) throw new AutosaveConflictError('conflict', 'remote-9');
        return { version: `v${calls.length + 9}` };
      },
    });

    h.setContent('local base');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    // The first save conflicted and autoMerge is still awaiting the remote read.
    expect(h.autosave.state.status).toBe('saving');
    // The user keeps typing while autoMerge runs.
    h.setContent('local base + newer typing');
    h.autosave.change();
    expect(h.autosave.state.revision).toBe(2);

    merged.resolve({ content: 'merged body', version: 'remote-9' });
    await settle(60);
    // The retry wrote the merged body against the remote version; the typing
    // that arrived meanwhile is still pending and its debounce fires next.
    expect(calls).toEqual([
      { content: 'local base', expectedVersion: 'v0' },
      { content: 'merged body', expectedVersion: 'remote-9' },
    ]);
    expect(isSavePending(h.autosave.state)).toBe(true);
    expect(h.autosave.state.status).toBe('idle');

    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle(60);

    expect(calls.length).toBe(3);
    expect(calls.at(-1)).toEqual({ content: 'local base + newer typing', expectedVersion: 'v11' });
    expect(h.autosave.state.status).toBe('saved');
    expect(isSavePending(h.autosave.state)).toBe(false);
    expect(h.autosave.lastSavedContent).toBe('local base + newer typing');
  });
});

/* -------------------------------------------------------------------------- */
/* Remote update during pending edits: merge in place, then save without a    */
/* conflict banner (the shell's handleRemoteDocUpdate + autoMerge flow)       */
/* -------------------------------------------------------------------------- */

describe('remote update while local edits are pending', () => {
  it('merges the remote body into the editor, adopts it and saves without a conflict', async () => {
    const calls: SaveCall[] = [];
    let autoMergeCount = 0;
    const h = harness({
      autoMerge: async ({ content, remoteVersion }) => {
        autoMergeCount += 1;
        // What AppShell.autoMerge does: readNote -> mergeNoteText -> fold.
        const remote = 'top\nremote line\nbottom';
        const merged = mergeNoteText(
          'top\nbase line\nbottom',
          content,
          remote,
          new Date().toISOString(),
          remoteVersion ?? '',
        );
        return { content: merged, version: remoteVersion ?? 'v0' };
      },
      save: async (content, expectedVersion) => {
        calls.push({ content, expectedVersion });
        if (expectedVersion === 'v0') throw new AutosaveConflictError('conflict', 'remote-9');
        return { version: 'v10' };
      },
    });

    h.setContent('top\nbase line\nbottom');
    h.autosave.change();
    // A remote update arrives first and is merged in place (handleRemoteDocUpdate):
    // the local pending edit is the newer line, the remote edit is on another line.
    const remote = 'top\nremote line\nbottom';
    const local = h.autosave.state;
    expect(isSavePending(local)).toBe(true);
    const merged = mergeNoteText(
      'top\nbase line\nbottom',
      'top\nbase line\nbottom\nlocal tail',
      remote,
      new Date().toISOString(),
      'remote-9',
    );
    expect(merged).toBe('top\nremote line\nbottom\nlocal tail');
    h.setContent(merged);
    h.autosave.change();
    h.autosave.adoptRemoteWhilePending(remote, 'remote-9');

    // The next save uses the remote version and never conflicts.
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();
    expect(h.autosave.state.status).toBe('saved');
    expect(h.autosave.state.conflict).toBeNull();
    expect(calls).toEqual([{ content: merged, expectedVersion: 'remote-9' }]);
    expect(autoMergeCount).toBe(0);
  });

  it('falls back to autoMerge if a stale in-flight save still conflicts after a remote edit', async () => {
    // The old in-flight save (v0) was sent before the remote update arrived;
    // the remote update could not fold in time, so the save conflicts and the
    // automatic merge resolves it without a banner.
    const calls: SaveCall[] = [];
    const h = harness({
      autoMerge: async ({ content, remoteVersion }) => ({
        content: `${content}\nremote line`,
        version: remoteVersion ?? 'v0',
      }),
      save: async (content, expectedVersion) => {
        calls.push({ content, expectedVersion });
        if (expectedVersion === 'v0') throw new AutosaveConflictError('conflict', 'remote-9');
        return { version: 'v10' };
      },
    });

    h.setContent('local line');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();

    expect(h.autosave.state.status).toBe('saved');
    expect(h.autosave.state.conflict).toBeNull();
    expect(calls).toEqual([
      { content: 'local line', expectedVersion: 'v0' },
      { content: 'local line\nremote line', expectedVersion: 'remote-9' },
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* adoptRemoteWhilePending                                                     */
/* -------------------------------------------------------------------------- */

describe('adoptRemoteWhilePending', () => {
  it('adopts the baseline and version while keeping a pending edit', async () => {
    const h = harness();
    h.setContent('local');
    h.autosave.change();

    h.autosave.adoptRemoteWhilePending('merged body', 'remote-9');

    expect(h.autosave.lastSavedContent).toBe('merged body');
    expect(h.autosave.state.version).toBe('remote-9');
    expect(h.autosave.state.status).toBe('idle');
    expect(h.autosave.state.conflict).toBeNull();
    expect(h.autosave.state.error).toBeNull();
    expect(isSavePending(h.autosave.state)).toBe(true);

    // The debounced save now writes the local text against the remote version.
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();
    expect(h.saves.at(-1)).toEqual({ content: 'local', expectedVersion: 'remote-9' });
    expect(h.autosave.state.status).toBe('saved');
  });

  it('keeps a save in flight as saving and only updates the expected version', async () => {
    const pendingSave = deferred<{ version: string }>();
    const calls: SaveCall[] = [];
    const h = harness({
      save: async (content, expectedVersion) => {
        calls.push({ content, expectedVersion });
        if (calls.length === 1) return pendingSave.promise;
        return { version: 'v10' };
      },
    });

    h.setContent('local');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    expect(h.autosave.state.status).toBe('saving');

    h.autosave.adoptRemoteWhilePending('merged body', 'remote-9');
    expect(h.autosave.state.status).toBe('saving');
    expect(h.autosave.state.version).toBe('remote-9');
    expect(h.autosave.lastSavedContent).toBe('merged body');

    h.setContent('local v2');
    h.autosave.change();
    h.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    pendingSave.resolve({ version: 'v10' });
    await settle(60);

    // The successful in-flight save records its own version; the queued newer
    // edit is saved immediately afterwards against that version.
    expect(h.autosave.state.status).toBe('saved');
    expect(calls.at(-1)).toEqual({ content: 'local v2', expectedVersion: 'v10' });
  });

  it('behaves like adoptRemote when nothing is pending', () => {
    const h = harness();
    h.autosave.adoptRemoteWhilePending('remote body', 'remote-9');
    expect(h.autosave.lastSavedContent).toBe('remote body');
    expect(h.autosave.state.version).toBe('remote-9');
    expect(h.autosave.state.status).toBe('idle');
    expect(h.autosave.state.revision).toBe(0);
    expect(isSavePending(h.autosave.state)).toBe(false);
  });

  it('is ignored while conflicted, failed or disposed', async () => {
    const conflicted = harness({
      save: async () => {
        throw new AutosaveConflictError('conflict', 'remote-9');
      },
    });
    conflicted.setContent('local');
    conflicted.autosave.change();
    conflicted.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();
    conflicted.autosave.adoptRemoteWhilePending('remote body', 'remote-9');
    expect(conflicted.autosave.state.status).toBe('conflict');
    expect(conflicted.autosave.state.version).toBe('v0');
    expect(conflicted.autosave.lastSavedContent).toBeNull();

    const failed = harness({
      save: async () => {
        throw new Error('disk full');
      },
    });
    failed.setContent('local');
    failed.autosave.change();
    failed.clock.advance(AUTOSAVE_DEBOUNCE_MS);
    await settle();
    failed.autosave.adoptRemoteWhilePending('remote body', 'remote-9');
    expect(failed.autosave.state.status).toBe('error');
    expect(failed.autosave.state.version).toBe('v0');

    const disposed = harness();
    disposed.setContent('local');
    disposed.autosave.change();
    disposed.autosave.dispose();
    disposed.autosave.adoptRemoteWhilePending('remote body', 'remote-9');
    expect(disposed.autosave.state.version).toBe('v0');
    expect(disposed.autosave.lastSavedContent).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* UI signature (skips redundant shell publishes while typing)                */
/* -------------------------------------------------------------------------- */

describe('saveStateUiKey', () => {
  it('stays identical when only the revision counter bumps', () => {
    const idle = initialSaveState('v1');
    const pending = reduceSaveState(idle, { type: 'edit', revision: 1 });
    const pendingAgain = reduceSaveState(pending, { type: 'edit', revision: 2 });
    expect(isSavePending(pending)).toBe(true);
    expect(saveStateUiKey(pending)).toBe(saveStateUiKey(pendingAgain));
    expect(saveStateUiKey(idle)).not.toBe(saveStateUiKey(pending));
  });

  it('changes for every visible transition and failure message', () => {
    const idle = initialSaveState('v1');
    const pending = reduceSaveState(idle, { type: 'edit', revision: 1 });
    const saving = reduceSaveState(pending, { type: 'save-started', revision: 1 });
    const saved = reduceSaveState(saving, { type: 'save-succeeded', revision: 1, version: 'v2' });
    const failed = reduceSaveState(pending, { type: 'save-failed', revision: 1, message: 'disk full' });
    const failedOther = reduceSaveState(pending, { type: 'save-failed', revision: 1, message: 'denied' });
    const conflicted = reduceSaveState(pending, {
      type: 'save-conflicted',
      revision: 1,
      expectedVersion: 'v1',
      remoteVersion: 'v2',
      localContent: 'x',
    });
    // A freshly loaded clean note and a just-saved note both show "已保存".
    expect(saveStateUiKey(idle)).toBe(saveStateUiKey(saved));
    const visible = [pending, saving, saved, failed, conflicted].map(saveStateUiKey);
    expect(new Set(visible).size).toBe(visible.length);
    expect(saveStateUiKey(failed)).not.toBe(saveStateUiKey(failedOther));
  });
});
