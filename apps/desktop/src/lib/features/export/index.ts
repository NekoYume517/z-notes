// IPC helpers for whole-tree Markdown export / import.
//
// The generated tauri-specta command accessors already encode the wire shape,
// so this module only unwraps the `{ status: "ok" } | { status: "error" }`
// envelope and exposes the progress event as a typed subscription. UI code
// imports these helpers rather than touching `bindings` directly.

import { listen } from '@tauri-apps/api/event';

import { commands } from '../../ipc/bindings';
import type { AppError, ExportStatsDto, ImportStatsDto } from '../../ipc/bindings';
import type { TransferIo } from './transfer';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    // Preserve the backend's `detail` (e.g. the offending path) instead of
    // dropping it on the floor — it is what actually tells the user *why* a
    // transfer was refused.
    const { message, detail } = envelope.error;
    throw new Error(detail ? `${message}（${detail}）` : message);
  }
  return envelope.data;
}

/** Payload of an `export:progress` event, for both export and import. */
export interface ExportProgress {
  /** `"export"` or `"import"`. */
  phase: string;
  /** Items finished so far. */
  processed: number;
  /** Total items to process. */
  total: number;
}

/** Export the whole note tree to the directory `dest`. */
export async function exportTree(dbPath: string, dest: string): Promise<ExportStatsDto> {
  return unwrap(await commands.exportTreeZipOrDir(dbPath, dest));
}

/** Import the Markdown directory `src` into the tree. */
export async function importTree(dbPath: string, src: string): Promise<ImportStatsDto> {
  return unwrap(await commands.importTree(dbPath, src));
}

/** Request cancellation of the currently running transfer. */
export async function cancelTransfer(): Promise<boolean> {
  return unwrap(await commands.cancelTransfer());
}

/** Subscribe to progress events; resolves to an unsubscribe function. */
export async function onExportProgress(
  handler: (progress: ExportProgress) => void,
): Promise<() => void> {
  return listen<ExportProgress>('export:progress', (event) => handler(event.payload));
}

/** Completion fraction in `[0, 1]`, safe when `total` is zero. */
export function progressFraction(progress: ExportProgress): number {
  if (progress.total <= 0) {
    return 0;
  }
  return Math.min(1, progress.processed / progress.total);
}

/**
 * Build the {@link TransferIo} the transfer state machine drives, backed by the
 * real Tauri commands. UI panels import this; tests pass a fake instead.
 */
export function createTransferIo(): TransferIo {
  return {
    exportTree,
    importTree,
    cancelTransfer,
    onProgress: (handler) => onExportProgress((progress) => handler(progress)),
  };
}

export { TransferController, transferMessage } from './transfer';
export type {
  TransferIo,
  TransferKind,
  TransferProgress,
  TransferState,
  TransferStats,
  TransferStatus,
} from './transfer';
