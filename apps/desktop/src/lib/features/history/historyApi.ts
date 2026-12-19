// Type-safe accessors for account-level note history (versions, per-block
// attribution, rollback).
//
// The generated bindings are imported lazily so the history panel never pulls
// IPC code into the first-paint chunk. Tests and previews inject their own
// `HistoryApi`; the default implementation unwraps the `{ status }` envelope
// and turns every failure into a readable `Error(message)`.

import type {
  BlockAttributionDto,
  NoteHistoryDto,
  NoteHistoryRollbackDto,
  NoteVersionDetailDto,
  NoteVersionSummaryDto,
} from '../../ipc/bindings';

export type {
  BlockAttributionDto,
  NoteHistoryDto,
  NoteHistoryRollbackDto,
  NoteVersionDetailDto,
  NoteVersionSummaryDto,
};

/** Readable fallback when the history list/detail cannot reach the server. */
export const HISTORY_OFFLINE_MESSAGE = '无法连接服务器，暂时看不到历史版本';

/** Readable fallback when a rollback cannot reach the server. */
export const HISTORY_ROLLBACK_OFFLINE_MESSAGE = '无法连接服务器，请稍后重试';

/** Every history-related backend call the panel needs, fully typed. */
export interface HistoryApi {
  /** Saved versions (newest first) plus per-block attribution for the note. */
  listHistory(noteUid: string): Promise<NoteHistoryDto>;
  /** Full Markdown body of one saved version. */
  readVersion(noteUid: string, versionId: string): Promise<NoteVersionDetailDto>;
  /** Restore a saved version as the note's current content (creates a new version). */
  rollbackToVersion(noteUid: string, versionId: string): Promise<NoteHistoryRollbackDto>;
}

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: unknown };

const NETWORK_ERROR_PATTERN =
  /failed to fetch|networkerror|load failed|network request failed|fetch failed|econn|etimedout|timed?\s?out|offline|network/i;

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

/** Normalise any thrown/envelope error into a readable Chinese `Error`. */
export function historyErrorMessage(error: unknown, fallback: string): Error {
  const message = rawErrorMessage(error).trim();
  if (!message || NETWORK_ERROR_PATTERN.test(message)) return new Error(fallback);
  return new Error(message);
}

function unwrap<T>(envelope: Envelope<T>, fallback: string): T {
  if (envelope.status === 'error') throw historyErrorMessage(envelope.error, fallback);
  return envelope.data;
}

async function historyCommands() {
  const { commands } = await import('../../ipc/bindings');
  return commands;
}

/** Build a `HistoryApi` over the lazily loaded generated Tauri commands. */
export function createHistoryApi(): HistoryApi {
  return {
    async listHistory(noteUid) {
      try {
        const commands = await historyCommands();
        return unwrap(await commands.noteHistoryList(noteUid), HISTORY_OFFLINE_MESSAGE);
      } catch (error) {
        throw historyErrorMessage(error, HISTORY_OFFLINE_MESSAGE);
      }
    },
    async readVersion(noteUid, versionId) {
      try {
        const commands = await historyCommands();
        return unwrap(
          await commands.noteHistoryRead(noteUid, versionId),
          HISTORY_OFFLINE_MESSAGE,
        );
      } catch (error) {
        throw historyErrorMessage(error, HISTORY_OFFLINE_MESSAGE);
      }
    },
    async rollbackToVersion(noteUid, versionId) {
      try {
        const commands = await historyCommands();
        return unwrap(
          await commands.noteHistoryRollback(noteUid, versionId),
          HISTORY_ROLLBACK_OFFLINE_MESSAGE,
        );
      } catch (error) {
        throw historyErrorMessage(error, HISTORY_ROLLBACK_OFFLINE_MESSAGE);
      }
    },
  };
}

/** Default API wired to the real backend commands. */
export const historyApi: HistoryApi = createHistoryApi();
