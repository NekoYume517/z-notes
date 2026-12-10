/**
 * Typed wrappers around the generated sync commands (N30).
 *
 * The generated tauri-specta accessors already encode the wire shape; this
 * module only unwraps the `{ status }` envelope and names the API the status
 * component depends on, so a test can pass a fake instead of a WebView.
 */

import { commands } from '../../ipc/bindings';
import type { AppError, SyncStatusDto } from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

/** The slice of the sync surface the status widget uses. */
export interface SyncApi {
  status(): Promise<SyncStatusDto>;
  connect(serverUrl: string, token: string): Promise<SyncStatusDto>;
  now(): Promise<SyncStatusDto>;
  disconnect(): Promise<SyncStatusDto>;
}

/** Flatten the backend's `message` + optional `detail` into one sentence. */
export function syncErrorText(error: Pick<AppError, 'message' | 'detail'>): string {
  return error.detail ? `${error.message}（${error.detail}）` : error.message;
}

/** Throw on an error envelope, otherwise return the payload. */
export function unwrapSync(envelope: Envelope<SyncStatusDto>): SyncStatusDto {
  if (envelope.status === 'error') {
    throw new Error(syncErrorText(envelope.error));
  }
  return envelope.data;
}

/** The real backend implementation used by the status widget. */
export const syncApi: SyncApi = {
  status: async () => unwrapSync(await commands.syncStatus()),
  connect: async (serverUrl: string, token: string) =>
    unwrapSync(await commands.syncConnect(serverUrl, token)),
  now: async () => unwrapSync(await commands.syncNow()),
  disconnect: async () => unwrapSync(await commands.syncDisconnect()),
};
