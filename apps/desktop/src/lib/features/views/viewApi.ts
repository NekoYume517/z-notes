// Thin IPC accessors for saved views.
//
// This is the only module in `features/views` that talks to the backend. It
// wraps the generated tauri-specta command accessors, unwrapping the
// `{ status: "ok" } | { status: "error" }` envelope into a value or a thrown
// error. The components receive data as props, so they stay render-only and
// testable without a WebView.

import { commands } from '../../ipc/bindings';
import type {
  AppError,
  ViewDto,
  ViewInputDto_Deserialize,
  ViewQueryDto,
} from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

/** List every saved view stored under the given index database. */
export async function listViews(dbPath: string): Promise<ViewDto[]> {
  return unwrap(await commands.listViews(dbPath));
}

/** Create a saved view. */
export async function createView(
  dbPath: string,
  input: ViewInputDto_Deserialize,
): Promise<ViewDto> {
  return unwrap(await commands.createView(dbPath, input));
}

/** Replace a saved view's definition. */
export async function updateView(
  dbPath: string,
  id: number,
  input: ViewInputDto_Deserialize,
): Promise<ViewDto> {
  return unwrap(await commands.updateView(dbPath, id, input));
}

/** Delete a saved view. */
export async function deleteView(dbPath: string, id: number): Promise<boolean> {
  return unwrap(await commands.deleteView(dbPath, id));
}

/** Execute a saved view and return its rows. */
export async function queryView(dbPath: string, viewId: number): Promise<ViewQueryDto> {
  return unwrap(await commands.queryView(dbPath, viewId));
}
