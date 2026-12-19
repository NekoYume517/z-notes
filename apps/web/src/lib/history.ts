/**
 * Browser transport for the account note-history endpoints.
 *
 * The shared UI calls the generated `note_history_*` commands; in the browser
 * build the bridge routes them here. Each call sends the account access token
 * as a bearer header, rotates the session once on a 401 and maps failures to
 * the same `{ code, message, detail }` shape as the RPC bridge.
 */

import {
  isTransientAuthError,
  refreshSessionSingleFlight,
  type FetchLike,
  type Session,
} from './auth';
import type { CommandError } from './rpc';

export interface NoteVersionSummaryDto {
  id: string;
  created_at: string;
  author: string;
  device: string;
  chars: number;
  preview: string;
  current: boolean;
}

export interface BlockAttributionDto {
  hash: string;
  preview: string;
  author: string;
  device: string;
  updated_at: string;
}

export interface NoteHistoryDto {
  versions: NoteVersionSummaryDto[];
  attribution: BlockAttributionDto[];
}

export interface NoteVersionDetailDto {
  id: string;
  created_at: string;
  author: string;
  device: string;
  markdown: string;
}

export interface NoteHistoryRollbackDto {
  version: number;
  updated_at: string;
  markdown: string;
  title: string;
}

export interface HistoryHost {
  fetchImpl: FetchLike;
  /** Server origin (http(s)://host:port). */
  origin: string;
  getSession(): Session | null;
  setSession(session: Session | null): void;
  onSessionLost(): void;
}

export interface HistoryApi {
  list(noteUid: string): Promise<NoteHistoryDto>;
  read(noteUid: string, versionId: string): Promise<NoteVersionDetailDto>;
  rollback(noteUid: string, versionId: string): Promise<NoteHistoryRollbackDto>;
}

function errorOf(code: string, message: string): CommandError {
  return { code, message, detail: null };
}

function isCommandError(value: unknown): value is CommandError {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as CommandError).code === 'string' &&
    typeof (value as CommandError).message === 'string'
  );
}

/** Build the note-history surface over one injected host (tests use a fake). */
export function createHistoryApi(host: HistoryHost): HistoryApi {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let session = host.getSession();
    if (!session) throw errorOf('UNAUTHORIZED', '请先登录');
    const url = `${host.origin}${path}`;
    const send = (token: string): Promise<Response> => {
      const init: RequestInit = {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      return host.fetchImpl(url, init);
    };
    let response: Response;
    try {
      response = await send(session.access);
      if (response.status === 401) {
        try {
          session = await refreshSessionSingleFlight(session, host.fetchImpl);
          host.setSession(session);
        } catch (error) {
          if (isTransientAuthError(error)) {
            // Network / server hiccup while refreshing: keep the session so a
            // later call can retry instead of signing the user out.
            throw errorOf('network_error', '无法连接服务器，请检查网络');
          }
          host.setSession(null);
          host.onSessionLost();
          throw errorOf('UNAUTHORIZED', '登录已过期，请重新登录');
        }
        response = await send(session.access);
      }
    } catch (error) {
      if (isCommandError(error)) throw error;
      throw errorOf('network_error', '无法连接服务器，请检查网络');
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      const code =
        record && typeof record.error === 'string' && record.error
          ? record.error
          : `http_${response.status}`;
      const message =
        record && typeof record.message === 'string' && record.message
          ? record.message
          : `服务器返回 ${response.status}`;
      if (response.status === 401) {
        host.setSession(null);
        host.onSessionLost();
      }
      throw errorOf(code, message);
    }
    return payload as T;
  }

  const notePath = (noteUid: string): string => `/api/vault/notes/${encodeURIComponent(noteUid)}`;

  return {
    list: (noteUid) => request<NoteHistoryDto>('GET', `${notePath(noteUid)}/history`),
    read: (noteUid, versionId) =>
      request<NoteVersionDetailDto>(
        'GET',
        `${notePath(noteUid)}/versions/${encodeURIComponent(versionId)}`,
      ),
    rollback: (noteUid, versionId) =>
      request<NoteHistoryRollbackDto>('POST', `${notePath(noteUid)}/rollback`, {
        version_id: versionId,
      }),
  };
}
