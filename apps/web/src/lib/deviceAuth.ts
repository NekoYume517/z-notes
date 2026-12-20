/**
 * Browser transport for the desktop device-authorization endpoints.
 *
 * The `/authorize` page reads a pending request and approves/denies it with
 * the browser's normal account bearer token. Like the history client, a 401
 * rotates the session once (single-flight) and replays the call; fatal refresh
 * failures clear the session and notify the app.
 */

import {
  isTransientAuthError,
  refreshSessionSingleFlight,
  type FetchLike,
  type Session,
} from './auth';
import type { CommandError } from './rpc';

export interface DeviceRequestInfo {
  state: 'pending' | 'approved' | 'denied';
  user_code: string;
  application: string;
  expires_in: number;
  device_name?: string;
  platform?: string;
}

export interface DeviceAuthApi {
  request(code: string): Promise<DeviceRequestInfo>;
  approve(code: string, approve: boolean): Promise<{ status: 'approved' | 'denied' }>;
}

export interface DeviceAuthHost {
  fetchImpl: FetchLike;
  origin: string;
  getSession(): Session | null;
  setSession(session: Session | null): void;
  onSessionLost(): void;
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

export function createDeviceAuthApi(host: DeviceAuthHost): DeviceAuthApi {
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
      const record =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>)
          : null;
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

  return {
    request: code =>
      request<DeviceRequestInfo>(
        'GET',
        `/api/auth/device/request?code=${encodeURIComponent(code)}`,
      ),
    approve: (code, approve) =>
      request<{ status: 'approved' | 'denied' }>('POST', '/api/auth/device/approve', {
        user_code: code,
        approve,
      }),
  };
}
