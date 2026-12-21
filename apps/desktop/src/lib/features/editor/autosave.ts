/**
 * Debounced autosave, conflict handling and crash-recovery helpers (N14).
 *
 * The editor never talks to the backend directly for saving: it reports every
 * document change to [`createAutosave`], which owns the timing and the state
 * machine. Three guarantees drive the design:
 *
 * 1. **500 ms debounce.** Rapid typing produces exactly one save, with the last
 *    content, 500 ms after the last change. A change that lands while a save is
 *    in flight is queued and saved immediately afterwards — never dropped.
 * 2. **Versioned saves.** Every save carries the note version (`mtime`) the
 *    editor last saw. The backend refuses the write when the note changed
 *    outside the editor and answers `CONFLICT`. The controller then stops
 *    autosaving, keeps the local content untouched, and exposes the conflict so
 *    the UI can offer exactly two actions: keep local, or discard local.
 * 3. **5 s crash snapshots.** While the document is dirty, a snapshot is
 *    written every 5 s. A successful save deletes it. [`pendingRecoveryDrafts`]
 *    and [`draftRecoveryPrompt`] turn the startup listing into a prompt.
 *
 * The state machine ([`reduceSaveState`]) is a pure function of the previous
 * state and an event, so the transitions are unit-tested without timers or IPC.
 * The controller is framework-free: timers and backend calls are injected, and
 * the Tauri adapter is loaded lazily by [`createTauriAutosaveBackend`].
 *
 * UI guidance: render [`saveStatusLabel`] (or your own text keyed on
 * `state.status`) and, while `state.status === 'conflict'`, offer
 * [`CONFLICT_ACTIONS`]. No animation is implied or required.
 */
import type { AppError } from '../../ipc/bindings';

/* -------------------------------------------------------------------------- */
/* Constants                                                                   */
/* -------------------------------------------------------------------------- */

/** Quiet period after the last edit before the body is saved. */
export const AUTOSAVE_DEBOUNCE_MS = 500;
/** Cadence of crash snapshots while the document is dirty. */
export const AUTOSAVE_SNAPSHOT_MS = 5000;

/** Prompt shown while `state.status === 'conflict'`. */
export const CONFLICT_PROMPT =
  '笔记已被外部修改。保留本地内容会覆盖外部更改；放弃本地将重新载入笔记。';

/** The two ways out of a conflict. */
export const CONFLICT_ACTIONS = {
  keepLocal: '保留本地',
  discardLocal: '放弃本地',
} as const;

/* -------------------------------------------------------------------------- */
/* State machine                                                               */
/* -------------------------------------------------------------------------- */

/**
 * `idle`    — no save in flight; there may or may not be pending edits.
 * `saving`  — a save request is in flight.
 * `saved`   — the last save succeeded and nothing changed since.
 * `conflict`— the backend refused a save; autosave is paused until resolved.
 * `error`   — the last save failed for another reason; retry or keep typing.
 */
export type SaveStatus = 'idle' | 'saving' | 'saved' | 'conflict' | 'error';

/** Details of a refused save, kept so the UI can describe the choice. */
export interface SaveConflict {
  /** Version the refused save was based on. */
  expectedVersion: string | null;
  /** Current version reported by the backend, when it was reported. */
  remoteVersion: string | null;
  /** Local content that was not written. Never discarded automatically. */
  localContent: string;
}

/** Observable autosave state. */
export interface SaveState {
  status: SaveStatus;
  /** Highest local revision accepted from the editor. */
  revision: number;
  /** Revision confirmed on disk (or adopted from the remote on discard). */
  savedRevision: number;
  /** Note version the next save will carry as `expected_mtime`. */
  version: string | null;
  /** Message of the last failure (`status === 'error'`). */
  error: string | null;
  /** Details of the pending conflict (`status === 'conflict'`). */
  conflict: SaveConflict | null;
}

/** Events the reducer understands. */
export type SaveEvent =
  | { type: 'edit'; revision: number }
  | { type: 'save-started'; revision: number }
  | { type: 'save-succeeded'; revision: number; version: string }
  | {
      type: 'save-conflicted';
      revision: number;
      expectedVersion: string | null;
      remoteVersion: string | null;
      localContent: string;
    }
  | { type: 'save-failed'; revision: number; message: string }
  | { type: 'keep-local' }
  | { type: 'discard-local'; version: string | null }
  | { type: 'reset'; version: string | null };

/** The initial state for a note loaded at `version`. */
export function initialSaveState(version: string | null = null): SaveState {
  return {
    status: 'idle',
    revision: 0,
    savedRevision: 0,
    version,
    error: null,
    conflict: null,
  };
}

/** Whether the editor holds content that is not on disk. */
export function isSavePending(state: SaveState): boolean {
  return state.revision > state.savedRevision;
}

/**
 * Pure autosave state transition.
 *
 * The rules that matter for correctness:
 *
 * * an edit never leaves `conflict` on its own — autosave stays paused so a
 *   conflicted note is never silently overwritten;
 * * an edit while saving stays `saving`; the controller queues the next save;
 * * a successful save of revision `r` marks everything up to `r` persisted, and
 *   leaves the state `saved` only when nothing newer arrived in the meantime;
 * * `keep-local` retries with the version the backend reported, so the local
 *   content wins without disabling the check for later saves;
 * * `discard-local` adopts the reloaded version and drops pending changes.
 */
export function reduceSaveState(state: SaveState, event: SaveEvent): SaveState {
  switch (event.type) {
    case 'edit':
      if (state.status === 'conflict') {
        return {
          ...state,
          revision: Math.max(state.revision, event.revision),
        };
      }
      return {
        ...state,
        revision: Math.max(state.revision, event.revision),
        status: state.status === 'saving' ? 'saving' : 'idle',
        error: null,
      };

    case 'save-started':
      if (state.status === 'conflict') return state;
      return {
        ...state,
        revision: Math.max(state.revision, event.revision),
        status: 'saving',
        error: null,
      };

    case 'save-succeeded': {
      const savedRevision = Math.max(state.savedRevision, event.revision);
      const pending = state.revision > savedRevision;
      return {
        ...state,
        savedRevision,
        version: event.version,
        status: pending ? 'idle' : 'saved',
        error: null,
        conflict: null,
      };
    }

    case 'save-conflicted':
      return {
        ...state,
        revision: Math.max(state.revision, event.revision),
        status: 'conflict',
        error: null,
        conflict: {
          expectedVersion: event.expectedVersion,
          remoteVersion: event.remoteVersion,
          localContent: event.localContent,
        },
      };

    case 'save-failed':
      return {
        ...state,
        revision: Math.max(state.revision, event.revision),
        status: 'error',
        error: event.message,
      };

    case 'keep-local':
      if (state.status !== 'conflict' || state.conflict === null) return state;
      return {
        ...state,
        status: 'saving',
        // Force the write just this once: the user chose to overwrite. When the
        // backend reported its version, re-use it so a second external change
        // is still detected.
        version: state.conflict.remoteVersion,
        conflict: null,
        error: null,
      };

    case 'discard-local':
      if (state.status !== 'conflict') return state;
      return {
        ...state,
        status: 'idle',
        savedRevision: state.revision,
        version: event.version,
        conflict: null,
        error: null,
      };

    case 'reset':
      return initialSaveState(event.version);

    default:
      return state;
  }
}

/** Short, non-animated status text for the editor chrome. */
export function saveStatusLabel(state: SaveState): string {
  switch (state.status) {
    case 'idle':
      return isSavePending(state) ? '待保存' : '就绪';
    case 'saving':
      return '保存中…';
    case 'saved':
      return '已保存';
    case 'conflict':
      return '内容冲突';
    case 'error':
      return '保存失败';
  }
}

/** Tone used by the persistent save-status chip in the editor meta row. */
export type SaveIndicatorTone = 'saved' | 'saving' | 'pending' | 'error' | 'conflict';

/** Text + tone for the editor's persistent save-status chip. */
export interface SaveIndicator {
  label: string;
  state: SaveIndicatorTone;
}

/**
 * Status chip shown next to the note meta line.
 *
 * Unlike [`saveStatusLabel`] (whose clean idle state reads "就绪" for legacy
 * callers), a freshly loaded note is already on disk, so the chip says
 * "已保存" instead of showing an ambiguous idle label. A loaded note that has
 * not been saved during this session still reads as saved; edits flip it to
 * "待保存", an in-flight write to "保存中…", and failures/conflicts surface
 * through the error tone while the existing banners keep the actions.
 */
export function saveIndicatorFor(state: SaveState): SaveIndicator {
  if (state.status === 'conflict') return { label: '内容冲突', state: 'conflict' };
  if (state.status === 'error') return { label: '保存失败', state: 'error' };
  if (state.status === 'saving') return { label: '保存中…', state: 'saving' };
  if (isSavePending(state)) return { label: '待保存', state: 'pending' };
  return { label: '已保存', state: 'saved' };
}

/**
 * Identity of the parts of [`SaveState`] the editor chrome actually renders.
 *
 * `change()` bumps `revision` on every keystroke while the chip keeps reading
 * "待保存"; comparing this key lets the shell skip a whole-tree React publish
 * when nothing visible changed. The failure message is part of the signature
 * because the error banner prints it.
 */
export function saveStateUiKey(state: SaveState): string {
  const indicator = saveIndicatorFor(state);
  return `${indicator.state}|${indicator.label}|${
    state.status === 'error' ? (state.error ?? '') : ''
  }`;
}

/* -------------------------------------------------------------------------- */
/* Conflict errors                                                             */
/* -------------------------------------------------------------------------- */

/** The backend refused a save because the note changed elsewhere. */
export class AutosaveConflictError extends Error {
  /** Version the note carries now, when the backend reported it. */
  readonly remoteVersion: string | null;

  constructor(message: string, remoteVersion: string | null = null) {
    super(message);
    this.name = 'AutosaveConflictError';
    this.remoteVersion = remoteVersion;
  }
}

/** Whether `value` is (or looks like) a conflict failure from the backend. */
export function isAutosaveConflict(value: unknown): boolean {
  if (value instanceof AutosaveConflictError) return true;
  if (typeof value !== 'object' || value === null) return false;
  return (value as { code?: unknown }).code === 'CONFLICT';
}

/** The remote version carried by a conflict failure, if any. */
export function conflictRemoteVersion(value: unknown): string | null {
  if (value instanceof AutosaveConflictError) return value.remoteVersion;
  if (typeof value === 'object' && value !== null) {
    const detail = (value as { detail?: unknown }).detail;
    if (typeof detail === 'string' && detail.length > 0) return detail;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Backend                                                                     */
/* -------------------------------------------------------------------------- */

/** The persistence calls autosave needs; tests inject a fake. */
export interface AutosaveBackend {
  /** Persist `content`; throws on failure (see [`isAutosaveConflict`]). */
  save(content: string, expectedVersion: string | null): Promise<{ version: string }>;
  /** Write a crash snapshot of `content`. */
  writeDraft(content: string, baseVersion: string | null): Promise<void>;
  /** Delete the note's crash snapshot. */
  deleteDraft(): Promise<void>;
}

function conflictError(error: AppError): Error {
  if (error.code === 'CONFLICT') {
    return new AutosaveConflictError(error.message, error.detail ?? null);
  }
  return new Error(error.message);
}

/**
 * The real backend: `write_note` / `save_draft` / `discard_draft`.
 *
 * The bindings module is imported lazily so this file stays loadable outside a
 * Tauri webview (unit tests, previews).
 */
export function createTauriAutosaveBackend(dbPath: string, noteId: number): AutosaveBackend {
  return {
    async save(content, expectedVersion) {
      const { commands } = await import('../../ipc/bindings');
      const envelope = await commands.writeNote(dbPath, noteId, content, expectedVersion);
      if (envelope.status === 'error') throw conflictError(envelope.error);
      return { version: envelope.data.mtime };
    },
    async writeDraft(content, baseVersion) {
      const { commands } = await import('../../ipc/bindings');
      const envelope = await commands.saveDraft(dbPath, noteId, content, baseVersion);
      if (envelope.status === 'error') throw new Error(envelope.error.message);
    },
    async deleteDraft() {
      const { commands } = await import('../../ipc/bindings');
      const envelope = await commands.discardDraft(dbPath, noteId);
      if (envelope.status === 'error') throw new Error(envelope.error.message);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Controller                                                                  */
/* -------------------------------------------------------------------------- */

/** Injectable timer API (tests drive it by hand). */
export interface AutosaveTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const DEFAULT_TIMERS: AutosaveTimers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Everything [`createAutosave`] needs. */
export interface AutosaveOptions {
  backend: AutosaveBackend;
  /** Serialize the editor document (Markdown) at save/snapshot time. */
  getContent: () => string;
  /** Version the note was loaded at; `null` when unknown. */
  version?: string | null;
  /**
   * Text the note was loaded with.
   *
   * Seeding the "last saved" baseline from the load (instead of `null`) means
   * a source-mode draft is only treated as a change when it actually differs
   * from what is on disk.
   */
  initialContent?: string | null;
  debounceMs?: number;
  snapshotMs?: number;
  timers?: AutosaveTimers;
  /** Called after every state transition. */
  onState?: (state: SaveState) => void;
  /**
   * Reload the note from the backend and put it into the editor. Used by
   * [`Autosave.discardLocal`]; resolves with the reloaded version and, when
   * available, its text so the saved-content baseline follows the reload.
   */
  reload?: () => Promise<{ version: string; content?: string } | null>;
  /**
   * Automatic line-level three-way merge for a refused save (`CONFLICT`).
   *
   * Called once per save attempt (before giving up to the conflict banner).
   * It reads the remote note, merges the local content with it, folds the
   * merged document back into the editor and resolves with the merged body and
   * the remote version to retry against; `null` keeps the original conflict
   * banner path.
   */
  autoMerge?: (input: {
    content: string;
    expectedVersion: string | null;
    remoteVersion: string | null;
  }) => Promise<{ content: string; version: string } | null>;
}

/**
 * Outcome of [`Autosave.flush`], so a close/switch caller can tell whether the
 * pending content actually reached the disk instead of assuming it did.
 *
 * * `{ saved: true }` — nothing is pending any more; the write (if any) landed.
 * * `{ saved: false, paused: 'conflict' | 'error' }` — autosave refused to write
 *   because the note is conflicted or the last save failed. The pending
 *   revision is still only in memory (and in the crash snapshot).
 * * `{ saved: false, cancelled: true }` — the controller was disposed before it
 *   could write (the caller tore it down), so nothing was persisted.
 */
export type FlushResult =
  | { saved: true }
  | { saved: false; paused: 'conflict' | 'error' }
  | { saved: false; cancelled: true };

/** The autosave controller handed to the editor. */
export interface Autosave {
  readonly state: SaveState;
  /**
   * Text of the last successful write (or the loaded baseline), `null` until
   * either is known.
   *
   * Hosts that save while the document structure is unchanged — e.g. the
   * Markdown-source view where only whitespace or delimiter style can differ —
   * compare their draft against this text instead of the parsed document.
   */
  readonly lastSavedContent: string | null;
  subscribe(listener: (state: SaveState) => void): () => void;
  /** Report a document change; schedules the debounced save and snapshots. */
  change(): void;
  /**
   * Save immediately (blur, close, note switch), including queued changes.
   *
   * Does **not** save while the state is `error` or `conflict`: a conflicted
   * write would clobber the external change, and a failed save would only
   * repeat itself. The returned [`FlushResult`] tells the caller whether the
   * content is now on disk (`{ saved: true }`) or still paused
   * (`{ saved: false, paused }`); a close/switch path must resolve the paused
   * state (`retry`, `keepLocal` or `discardLocal`) and flush again, instead of
   * silently leaving the pending content only in the crash snapshot.
   */
  flush(): Promise<FlushResult>;
  /** Conflict resolution: overwrite the note with the local content. */
  keepLocal(): Promise<void>;
  /** Conflict resolution: reload the note and drop local changes. */
  discardLocal(): Promise<void>;
  /**
   * Adopt a remote version/content as the new baseline without writing.
   *
   * A collaborator's edit reaches the open note as a merge (the shell re-reads
   * the body and folds it into the editor). The controller must then treat that
   * text and version as what is on disk — otherwise the very next local edit
   * would be sent with a stale expected version and report a conflict against
   * the text the user is already looking at.
   */
  adoptRemote(content: string, version: string | null): void;
  /**
   * Adopt a remote revision while local edits are still pending.
   *
   * A collaborator's merged body reached the local cache while the user has
   * unsaved keystrokes (or a save in flight). The baseline becomes the remote
   * text and the expected version becomes the remote revision, so the next
   * local save writes the merged body against the current disk version instead
   * of failing with `CONFLICT` against the stale one. The pending revision is
   * kept so it is still saved; without pending edits this equals
   * [`adoptRemote`].
   */
  adoptRemoteWhilePending(content: string, version: string | null): void;
  /** Retry the last failed save. */
  retry(): Promise<void>;
  /**
   * Change the timing without recreating the controller (N71 settings).
   *
   * The settings page can move the autosave delay and snapshot cadence while a
   * note is open. Pending timers are re-armed with the new values so the next
   * save/snapshot actually follows the choice instead of waiting for the old
   * interval.
   */
  setTiming(timing: { debounceMs?: number; snapshotMs?: number }): void;
  /** Cancel timers and stop notifying. */
  dispose(): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function bestEffort(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch {
    // Snapshots are protective, not authoritative: a failed write must never
    // disturb typing or turn a successful save into an error.
  }
}

/** Create the autosave controller for one open note. */
export function createAutosave(options: AutosaveOptions): Autosave {
  let debounceMs = options.debounceMs ?? AUTOSAVE_DEBOUNCE_MS;
  let snapshotMs = options.snapshotMs ?? AUTOSAVE_SNAPSHOT_MS;
  const timers = options.timers ?? DEFAULT_TIMERS;

  let state = initialSaveState(options.version ?? null);
  let lastSavedContent: string | null = options.initialContent ?? null;
  let debounceTimer: unknown = null;
  let snapshotTimer: unknown = null;
  let inFlight: Promise<void> | null = null;
  let queued = false;
  let disposed = false;
  const listeners = new Set<(state: SaveState) => void>();

  function notify(): void {
    const snapshot = state;
    options.onState?.(snapshot);
    for (const listener of listeners) {
      try {
        listener(snapshot);
      } catch {
        // A misbehaving subscriber must not break autosave.
      }
    }
  }

  function dispatch(event: SaveEvent): void {
    state = reduceSaveState(state, event);
    notify();
  }

  function armDebounce(): void {
    if (debounceTimer !== null) timers.clear(debounceTimer);
    debounceTimer = timers.set(() => {
      debounceTimer = null;
      void runSave();
    }, debounceMs);
  }

  function stopSnapshot(): void {
    if (snapshotTimer !== null) {
      timers.clear(snapshotTimer);
      snapshotTimer = null;
    }
  }

  function armSnapshot(): void {
    if (disposed || snapshotTimer !== null) return;
    snapshotTimer = timers.set(tickSnapshot, snapshotMs);
  }

  function tickSnapshot(): void {
    snapshotTimer = null;
    void takeSnapshot();
  }

  async function takeSnapshot(): Promise<void> {
    if (disposed) return;
    if (!isSavePending(state) && state.status !== 'conflict') return;
    await bestEffort(() => options.backend.writeDraft(options.getContent(), state.version));
    if (!disposed && (isSavePending(state) || state.status === 'conflict')) {
      armSnapshot();
    }
  }

  /**
   * Autosave must not run while the note is conflicted (a write would clobber
   * the external change) or in the error state (the UI retries deliberately).
   */
  function autosavePaused(): boolean {
    return state.status === 'conflict' || state.status === 'error';
  }

  async function runSave(): Promise<void> {
    if (disposed || state.status === 'conflict') return;
    if (inFlight !== null) {
      // A change arrived mid-save: remember to save again once it settles.
      queued = true;
      await inFlight;
      return;
    }
    if (!isSavePending(state)) return;

    const revision = state.revision;
    const content = options.getContent();
    const expected = state.version;
    dispatch({ type: 'save-started', revision });

    const current = (async () => {
      const finishSaved = async (savedContent: string, version: string): Promise<void> => {
        lastSavedContent = savedContent;
        dispatch({ type: 'save-succeeded', revision, version });
        if (!isSavePending(state)) {
          stopSnapshot();
          await bestEffort(() => options.backend.deleteDraft());
        }
      };
      try {
        const result = await options.backend.save(content, expected);
        await finishSaved(content, result.version);
        return;
      } catch (error) {
        if (isAutosaveConflict(error)) {
          // Collaborator merges: try the automatic three-way merge once
          // before falling back to the conflict banner. `autoMerge` reads the
          // remote body and folds the merged document into the editor; the
          // retry then writes that merged body against the remote version.
          if (options.autoMerge) {
            let merged: { content: string; version: string } | null = null;
            try {
              merged = await options.autoMerge({
                content,
                expectedVersion: expected,
                remoteVersion: conflictRemoteVersion(error),
              });
            } catch {
              merged = null;
            }
            if (merged) {
              try {
                const retryResult = await options.backend.save(merged.content, merged.version);
                await finishSaved(merged.content, retryResult.version);
                return;
              } catch (retryError) {
                if (!isAutosaveConflict(retryError)) {
                  dispatch({ type: 'save-failed', revision, message: errorMessage(retryError) });
                  return;
                }
                // A second conflict still reaches the banner below, against
                // the revision the retry saw.
                dispatch({
                  type: 'save-conflicted',
                  revision,
                  expectedVersion: merged.version,
                  remoteVersion: conflictRemoteVersion(retryError),
                  localContent: merged.content,
                });
                return;
              }
            }
          }
          dispatch({
            type: 'save-conflicted',
            revision,
            expectedVersion: expected,
            remoteVersion: conflictRemoteVersion(error),
            localContent: content,
          });
        } else {
          dispatch({ type: 'save-failed', revision, message: errorMessage(error) });
        }
      }
    })();

    inFlight = current;
    try {
      await current;
    } finally {
      if (inFlight === current) inFlight = null;
      if (queued && !disposed) {
        queued = false;
        if (!autosavePaused() && isSavePending(state)) {
          // Await the follow-up so a caller that awaited this save (flush,
          // keepLocal) also waits for the content queued behind it.
          await runSave();
        }
      }
    }
  }

  function change(): void {
    if (disposed) return;
    dispatch({ type: 'edit', revision: state.revision + 1 });
    armSnapshot();
    if (state.status === 'conflict') return;
    armDebounce();
  }

  /**
   * Flush the pending save without waiting for the debounce, and report what
   * actually happened.
   *
   * The loop is deliberately skipped in `conflict` and `error`
   * ([`autosavePaused`]): the conflict must be resolved by the user, and a
   * failed save should not silently repeat on every window-close. The pending
   * revision stays in the state (and in the crash snapshot) until the caller
   * resolves it, which is why the result says `paused` rather than `saved`.
   */
  async function flush(): Promise<FlushResult> {
    if (debounceTimer !== null) {
      timers.clear(debounceTimer);
      debounceTimer = null;
    }
    if (inFlight !== null) {
      queued = true;
      await inFlight;
    }
    let guard = 0;
    while (!disposed && guard < 10 && isSavePending(state) && !autosavePaused()) {
      guard += 1;
      await runSave();
    }
    if (disposed) return { saved: false, cancelled: true };
    if (state.status === 'conflict') return { saved: false, paused: 'conflict' };
    if (state.status === 'error') return { saved: false, paused: 'error' };
    return { saved: true };
  }

  async function keepLocal(): Promise<void> {
    if (state.status !== 'conflict') return;
    dispatch({ type: 'keep-local' });
    await runSave();
  }

  async function discardLocal(): Promise<void> {
    if (state.status !== 'conflict') return;
    const remoteVersion = state.conflict?.remoteVersion ?? null;
    let version = remoteVersion;
    if (options.reload) {
      const loaded = await options.reload();
      if (loaded) {
        version = loaded.version;
        if (typeof loaded.content === 'string') lastSavedContent = loaded.content;
      }
    }
    stopSnapshot();
    await bestEffort(() => options.backend.deleteDraft());
    dispatch({ type: 'discard-local', version });
  }

  async function retry(): Promise<void> {
    if (state.status !== 'error') return;
    // Re-marking the current revision clears the error without inventing a
    // change, then the normal save path runs.
    dispatch({ type: 'edit', revision: state.revision });
    await runSave();
  }

  /**
   * Adopt new timings while keeping the pending work.
   *
   * A debounce that is already counting down is restarted with the new delay;
   * a snapshot loop that is already running is restarted with the new cadence.
   * Values must be positive finite milliseconds; invalid input is ignored.
   */
  function setTiming(timing: { debounceMs?: number; snapshotMs?: number }): void {
    const nextDebounce = timing.debounceMs;
    if (
      typeof nextDebounce === 'number' &&
      Number.isFinite(nextDebounce) &&
      nextDebounce > 0
    ) {
      debounceMs = Math.round(nextDebounce);
      if (debounceTimer !== null) {
        timers.clear(debounceTimer);
        debounceTimer = null;
        if (isSavePending(state) && !autosavePaused()) armDebounce();
      }
    }
    const nextSnapshot = timing.snapshotMs;
    if (
      typeof nextSnapshot === 'number' &&
      Number.isFinite(nextSnapshot) &&
      nextSnapshot > 0
    ) {
      snapshotMs = Math.round(nextSnapshot);
      if (snapshotTimer !== null) {
        timers.clear(snapshotTimer);
        snapshotTimer = null;
        if (isSavePending(state) || state.status === 'conflict') armSnapshot();
      }
    }
  }

  /**
   * Adopt a remote merge as the on-disk baseline (N86).
   *
   * Only meaningful while nothing local is pending: a pending edit is the
   * user's own text and adopting over it would silently rewrite the baseline.
   */
  function adoptRemote(content: string, version: string | null): void {
    if (disposed || autosavePaused() || isSavePending(state)) return;
    lastSavedContent = content;
    dispatch({ type: 'reset', version });
  }

  /**
   * Adopt a remote revision while local edits are still pending.
   *
   * The merged body now on disk (the shell folded it into the editor) becomes
   * the baseline and its revision the expected version; the pending revision
   * counter is kept so the next save still writes the local changes against
   * the current disk version instead of conflicting with the stale one.
   */
  function adoptRemoteWhilePending(content: string, version: string | null): void {
    if (disposed || autosavePaused()) return;
    if (!isSavePending(state) && state.status !== 'saving') {
      adoptRemote(content, version);
      return;
    }
    // The body on disk is now `content` at `version`; the local pending edit
    // (tracked by revision > savedRevision) still has to be written, against
    // this new version. Keep revision/savedRevision untouched so
    // `isSavePending` and the debounced save keep working. A save in flight
    // stays `saving`; otherwise the state stays idle (not reset to clean).
    lastSavedContent = content;
    state = {
      ...state,
      version,
      conflict: null,
      error: null,
      status: state.status === 'saving' ? 'saving' : 'idle',
    };
    notify();
  }

  function dispose(): void {
    disposed = true;
    if (debounceTimer !== null) {
      timers.clear(debounceTimer);
      debounceTimer = null;
    }
    stopSnapshot();
    listeners.clear();
  }

  return {
    get state() {
      return state;
    },
    get lastSavedContent() {
      return lastSavedContent;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    change,
    flush,
    keepLocal,
    discardLocal,
    adoptRemote,
    adoptRemoteWhilePending,
    retry,
    setTiming,
    dispose,
  };
}

/* -------------------------------------------------------------------------- */
/* Startup recovery                                                            */
/* -------------------------------------------------------------------------- */

/** The subset of a listed draft the recovery prompt needs. */
export interface DraftLike {
  note_id: number;
  title: string;
  saved_at: string;
  base_mtime?: string | null;
  note_mtime?: string | null;
  newer_than_note: boolean;
}

/**
 * The drafts worth offering at startup: snapshots newer than their note.
 *
 * `list_drafts` reports every snapshot; a stale one (the note was saved after
 * the snapshot was written) is not worth a prompt.
 */
export function pendingRecoveryDrafts<T extends DraftLike>(drafts: readonly T[]): T[] {
  return drafts.filter((draft) => draft.newer_than_note);
}

/** One-line prompt for a recoverable snapshot. */
export function draftRecoveryPrompt(draft: DraftLike): string {
  const title = draft.title.trim().length > 0 ? draft.title : `笔记 #${draft.note_id}`;
  return `发现《${title}》在 ${draft.saved_at} 的未保存快照，是否恢复？`;
}

/** Display title for a draft row: the note title, or `笔记 #id` when blank. */
export function draftDisplayTitle(draft: Pick<DraftLike, 'note_id' | 'title'>): string {
  const title = draft.title.trim();
  return title.length > 0 ? title : `笔记 #${draft.note_id}`;
}

/**
 * Whether the draft's note still exists (and is not in the trash).
 *
 * `list_drafts` reports `note_mtime: null` for a missing or soft-deleted note;
 * such a snapshot can only be discarded, because restoring has no target.
 */
export function draftNoteAvailable(draft: Pick<DraftLike, 'note_mtime'>): boolean {
  return typeof draft.note_mtime === 'string' && draft.note_mtime.length > 0;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Local `YYYY-MM-DD HH:mm` label for a snapshot's UTC `saved_at` stamp.
 * Unparseable input falls back to the raw string so nothing is hidden.
 */
export function draftSavedAtLabel(savedAt: string): string {
  const parsed = new Date(savedAt);
  if (Number.isNaN(parsed.getTime())) return savedAt;
  return (
    `${parsed.getFullYear()}-${pad2(parsed.getMonth() + 1)}-${pad2(parsed.getDate())} ` +
    `${pad2(parsed.getHours())}:${pad2(parsed.getMinutes())}`
  );
}
