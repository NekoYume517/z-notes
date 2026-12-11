import { describe, expect, it } from 'vitest';

import type { AppError, SyncStatusDto } from '../../ipc/bindings';
import { initialSyncStatus } from './syncStatus';
import { syncApi, syncErrorText, unwrapSync } from './syncApi';

function status(): SyncStatusDto {
  return { ...initialSyncStatus(), phase: 'syncing', pending_ops: 2 };
}

describe('unwrapSync', () => {
  it('passes a successful payload through unchanged', () => {
    const payload = status();
    expect(unwrapSync({ status: 'ok', data: payload })).toBe(payload);
  });

  it('throws the message and detail from an error envelope', () => {
    const error: AppError = {
      code: 'IO',
      message: '无法读写本地同步队列',
      detail: 'disk full',
    };
    expect(() => unwrapSync({ status: 'error', error })).toThrow(
      '无法读写本地同步队列（disk full）',
    );
  });

  it('throws only the message when there is no detail', () => {
    const error: AppError = { code: 'INTERNAL', message: 'boom', detail: null };
    expect(() => unwrapSync({ status: 'error', error })).toThrow('boom');
  });
});

describe('syncErrorText', () => {
  it('joins message and detail with full-width parentheses', () => {
    expect(syncErrorText({ message: '失败', detail: '原因' })).toBe('失败（原因）');
    expect(syncErrorText({ message: '失败', detail: null })).toBe('失败');
  });
});

describe('syncApi surface', () => {
  it('exposes the lifecycle and write-path calls the widget uses', () => {
    expect(typeof syncApi.status).toBe('function');
    expect(typeof syncApi.connect).toBe('function');
    expect(typeof syncApi.now).toBe('function');
    expect(typeof syncApi.disconnect).toBe('function');
    expect(typeof syncApi.enqueueLocal).toBe('function');
    expect(typeof syncApi.ensurePublished).toBe('function');
  });
});
