/**
 * Pure transfer state machine + orchestrator for whole-tree export/import (N82).
 *
 * The IPC helpers in `./index.ts` know *how* to call the backend; this module
 * knows *what the UI should show* while a transfer runs. It is deliberately
 * free of Svelte and Tauri imports so the idle → running → done / error /
 * cancelled flow can be exercised with a fake IO in unit tests.
 *
 * The five statuses mirror the backend contract:
 *
 * * `idle`      — nothing started yet (directory not chosen);
 * * `running`   — the core walk is in flight, `progress` tracks it;
 * * `done`      — finished, `stats` carries the counts from the command;
 * * `error`     — failed for a real reason (destination not writable, …);
 * * `cancelled` — the user asked to stop and the core returned `Cancelled`.
 *
 * Cancellation is the subtle case: the command surfaces a cancel as a *rejected*
 * promise (the core returns `ExportError::Cancelled`), which is indistinguishable
 * from a failure unless the UI remembers that it asked to cancel. The
 * {@link TransferController} records that intent, so a cancelled transfer lands
 * on `cancelled`, never `error`.
 */

import type { ExportStatsDto, ImportStatsDto } from '../../ipc/bindings';

/** Which direction a transfer runs. */
export type TransferKind = 'export' | 'import';

/** The five lifecycle states a transfer moves through. */
export type TransferStatus = 'idle' | 'running' | 'done' | 'error' | 'cancelled';

/** Progress reported by the backend `export:progress` event. */
export interface TransferProgress {
  processed: number;
  total: number;
}

/** Unified counts for both directions (`blocks`/`skipped` default to 0). */
export interface TransferStats {
  nodes: number;
  files: number;
  assets: number;
  blocks: number;
  skipped: number;
  /** Export only: non-folder nodes (real notes) written. */
  notes: number;
  /** Export only: folder nodes written. */
  folders: number;
}

/** Everything the dialog renders, derived from one immutable snapshot. */
export interface TransferState {
  kind: TransferKind;
  status: TransferStatus;
  /** Latest progress while `running`; `null` before the first event. */
  progress: TransferProgress | null;
  /** Completion counts, set on `done`. */
  stats: TransferStats | null;
  /** Actionable message, set on `error`. */
  error: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clampCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/* --------------------------------------------------------------------------
 * State constructors / transitions
 * ---------------------------------------------------------------------- */

/** The untouched state shown before a directory is chosen. */
export function initialTransferState(kind: TransferKind): TransferState {
  return { kind, status: 'idle', progress: null, stats: null, error: null };
}

/** Enter `running` with an empty progress counter. */
export function runningTransferState(kind: TransferKind): TransferState {
  return {
    kind,
    status: 'running',
    progress: { processed: 0, total: 0 },
    stats: null,
    error: null,
  };
}

/** Record a progress tick; ignored unless the transfer is still running. */
export function withTransferProgress(
  state: TransferState,
  progress: TransferProgress,
): TransferState {
  if (state.status !== 'running') {
    return state;
  }
  return {
    ...state,
    progress: {
      processed: clampCount(progress.processed),
      total: clampCount(progress.total),
    },
  };
}

/** Finish successfully, freezing the final counts. */
export function doneTransferState(
  state: TransferState,
  stats: TransferStats,
): TransferState {
  return { ...state, status: 'done', stats, error: null };
}

/** Fail with an actionable message. */
export function errorTransferState(state: TransferState, message: string): TransferState {
  return { ...state, status: 'error', error: message };
}

/** The user stopped a running transfer. */
export function cancelledTransferState(state: TransferState): TransferState {
  return { ...state, status: 'cancelled', error: null };
}

/* --------------------------------------------------------------------------
 * Stats / presentation
 * ---------------------------------------------------------------------- */

/** Normalise the export command's DTO into the shared stats shape. */
export function statsFromExport(dto: ExportStatsDto): TransferStats {
  return {
    nodes: clampCount(dto.nodes),
    files: clampCount(dto.files),
    assets: clampCount(dto.assets),
    blocks: 0,
    skipped: clampCount(dto.skipped),
    notes: clampCount(dto.notes),
    folders: clampCount(dto.folders),
  };
}

/** Normalise the import command's DTO into the shared stats shape. */
export function statsFromImport(dto: ImportStatsDto): TransferStats {
  return {
    nodes: clampCount(dto.nodes),
    files: clampCount(dto.files),
    assets: clampCount(dto.assets),
    blocks: clampCount(dto.blocks),
    skipped: 0,
    notes: 0,
    folders: 0,
  };
}

/** Completion fraction in `[0, 1]`, safe before any progress arrives. */
export function progressFraction(state: TransferState): number {
  const progress = state.progress;
  if (!progress || progress.total <= 0) {
    return 0;
  }
  return Math.min(1, Math.max(0, progress.processed / progress.total));
}

/** Human-readable status line for the dialog, notice bar and tests. */
export function transferMessage(state: TransferState): string {
  const verb = state.kind === 'export' ? '导出' : '导入';
  switch (state.status) {
    case 'idle':
      return state.kind === 'export'
        ? '输入目标目录后开始导出。'
        : '输入要导入的 Markdown 目录或 Docmost 导出包后开始。';
    case 'running': {
      const progress = state.progress;
      if (!progress || progress.total <= 0) {
        return `正在${verb}…`;
      }
      return `正在${verb} ${progress.processed}/${progress.total}…`;
    }
    case 'done': {
      const stats = state.stats;
      if (!stats) {
        return `${verb}完成。`;
      }
      if (state.kind === 'export') {
        // One file per node (leaf `.md` + folder `_index.md`), so `files`
        // includes folders. Report files (the accurate on-disk count) with the
        // note subset broken out, rather than calling every file a note.
        const assets = stats.assets > 0 ? `、${stats.assets} 个附件` : '';
        const skipped = stats.skipped > 0 ? `（跳过 ${stats.skipped} 个无法读取的附件）` : '';
        return `已导出 ${stats.files} 个文件（含 ${stats.notes} 篇笔记）${assets}${skipped}`;
      }
      return `已导入 ${stats.files} 个文件、${stats.nodes} 个节点、${stats.assets} 个附件`;
    }
    case 'error':
      return state.error ? `${verb}失败：${state.error}` : `${verb}失败。`;
    case 'cancelled':
      return `${verb}已取消。`;
    default:
      return '';
  }
}

/* --------------------------------------------------------------------------
 * Orchestration
 * ---------------------------------------------------------------------- */

/** The slice of the backend a transfer needs; injectable for tests. */
export interface TransferIo {
  exportTree(dbPath: string, dest: string): Promise<ExportStatsDto>;
  importTree(dbPath: string, src: string): Promise<ImportStatsDto>;
  cancelTransfer(): Promise<boolean>;
  /** Subscribe to progress events; resolves to an unsubscribe function. */
  onProgress(
    handler: (progress: { phase: string; processed: number; total: number }) => void,
  ): Promise<() => void>;
}

/**
 * Drives one transfer to completion, publishing every state transition.
 *
 * `onState` receives each new snapshot so a component can mirror it into
 * reactive state; `run` also resolves with the final snapshot, which keeps the
 * tests free of callback plumbing.
 */
export class TransferController {
  readonly #kind: TransferKind;
  readonly #io: TransferIo;
  readonly #onState: ((state: TransferState) => void) | undefined;
  #state: TransferState;
  #cancelRequested = false;

  constructor(
    kind: TransferKind,
    io: TransferIo,
    onState?: (state: TransferState) => void,
  ) {
    this.#kind = kind;
    this.#io = io;
    this.#onState = onState;
    this.#state = initialTransferState(kind);
  }

  /** The current snapshot. */
  get state(): TransferState {
    return this.#state;
  }

  /** Whether the user has requested cancellation of the current run. */
  get cancelRequested(): boolean {
    return this.#cancelRequested;
  }

  #set(next: TransferState): void {
    this.#state = next;
    this.#onState?.(next);
  }

  /**
   * Run the transfer against `target` (a destination for export, a source for
   * import) and return the final state.
   */
  async run(dbPath: string, target: string): Promise<TransferState> {
    this.#cancelRequested = false;
    this.#set(runningTransferState(this.#kind));

    let unsubscribe: (() => void) | null = null;
    try {
      unsubscribe = await this.#io.onProgress((progress) => {
        if (progress.phase !== this.#kind) {
          return;
        }
        this.#set(
          withTransferProgress(this.#state, {
            processed: progress.processed,
            total: progress.total,
          }),
        );
      });
    } catch {
      // Progress is a nicety; the transfer still runs without the subscription.
    }

    try {
      const stats =
        this.#kind === 'export'
          ? statsFromExport(await this.#io.exportTree(dbPath, target))
          : statsFromImport(await this.#io.importTree(dbPath, target));
      this.#set(doneTransferState(this.#state, stats));
    } catch (error) {
      if (this.#cancelRequested) {
        // The core reports a cancel as a rejection; only the recorded intent
        // distinguishes it from a genuine failure.
        this.#set(cancelledTransferState(this.#state));
      } else {
        this.#set(errorTransferState(this.#state, errorMessage(error)));
      }
    } finally {
      unsubscribe?.();
    }

    return this.#state;
  }

  /** Ask the backend to stop the current run; a no-op when not running. */
  async cancel(): Promise<void> {
    if (this.#state.status !== 'running') {
      return;
    }
    this.#cancelRequested = true;
    try {
      await this.#io.cancelTransfer();
    } catch {
      // The flag is best-effort; a failed call still leaves the intent set.
    }
  }
}
