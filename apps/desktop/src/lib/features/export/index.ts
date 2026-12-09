// IPC helpers for whole-tree Markdown export / import.
//
// The generated tauri-specta command accessors already encode the wire shape,
// so this module only unwraps the `{ status: "ok" } | { status: "error" }`
// envelope and exposes the progress event as a typed subscription. UI code
// imports these helpers rather than touching `bindings` directly.

import { listen } from '@tauri-apps/api/event';

import { commands } from '../../ipc/bindings';
import type { AppError, ExportStatsDto, ImportStatsDto } from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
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
