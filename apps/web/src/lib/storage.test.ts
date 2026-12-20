import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

import { clearSession, saveSession, type Session } from './auth';
import { configureBridge, invoke } from './bridge';
import { MemoryCache } from './cache';
import type { AttachmentUsageDto, StorageUsageDto } from '../../../desktop/src/lib/ipc/bindings';
import StorageSettingsSection from '../../../desktop/src/lib/features/settings/StorageSettingsSection';
import type { SettingsApi } from '../../../desktop/src/lib/features/settings/devicesApi';
import { buildStorageModel } from '../../../desktop/src/lib/features/settings/storageModel';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'u@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

const SERVER_USAGE: StorageUsageDto = {
  vault_path: '服务器端（笔记保存在服务器）',
  total_bytes: 5120,
  note_bytes: 1024,
  attachment_bytes: 4096,
  db_bytes: 16384,
  note_count: 3,
  attachment_count: 2,
  attachment_file_count: 2,
  by_type: [
    { kind: 'text', bytes: 1024, count: 3 },
    { kind: 'image', bytes: 4096, count: 2 },
    { kind: 'video', bytes: 0, count: 0 },
    { kind: 'file', bytes: 0, count: 0 },
  ],
  by_folder: [
    {
      title: '工作',
      bytes: 5120,
      note_count: 3,
      attachment_count: 2,
      bytes_by_type: [
        { kind: 'text', bytes: 1024, count: 3 },
        { kind: 'image', bytes: 4096, count: 2 },
        { kind: 'video', bytes: 0, count: 0 },
        { kind: 'file', bytes: 0, count: 0 },
      ],
    },
  ],
  attachment_kinds: [{ kind: 'image', bytes: 4096, count: 2 }],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

beforeEach(() => {
  clearSession();
  configureBridge({ cache: new MemoryCache() });
});

describe('web storage_usage RPC + storage page rendering', () => {
  it('calls the account storage_usage RPC and builds a non-empty model from the reply', async () => {
    saveSession({ ...SESSION });
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    configureBridge({
      origin: SESSION.serverUrl,
      cache: new MemoryCache(),
      fetchImpl: async (url, init) => {
        requests.push({ url, init });
        return jsonResponse({ status: 'ok', data: SERVER_USAGE });
      },
    });
    const usage = await invoke<StorageUsageDto>('storage_usage', { dbPath: 'z-notes-web' });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('http://127.0.0.1:8787/api/web/rpc/storage_usage');
    expect((requests[0].init?.headers as Record<string, string>).authorization).toBe(
      'Bearer za1.access',
    );
    expect(JSON.parse(String(requests[0].init?.body))).toEqual({ dbPath: 'z-notes-web' });
    expect(usage).toEqual(SERVER_USAGE);

    const model = buildStorageModel(usage, 'z-notes-web');
    expect(model.vaultPath).toBe('服务器端（笔记保存在服务器）');
    expect(model.totalBytes).toBe(5120);
    expect(model.noteCount).toBe(3);
    expect(model.attachmentCount).toBe(2);
    expect(model.isEmpty).toBe(false);
    expect(model.folders.map((row) => row.title)).toEqual(['工作']);
    expect(model.types.find((row) => row.kind === 'image')?.bytes).toBe(4096);
    expect(model.kinds.map((row) => row.kind)).toEqual(['image']);
  });

  it('renders the shared storage section with real server numbers in the browser', async () => {
    saveSession({ ...SESSION });
    configureBridge({
      origin: SESSION.serverUrl,
      cache: new MemoryCache(),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/web/rpc/storage_usage')) {
          return jsonResponse({ status: 'ok', data: SERVER_USAGE });
        }
        return jsonResponse({ status: 'error', error: { code: 'INVALID_QUERY', message: 'unexpected' } });
      },
    });
    const api = {
      storageUsage: (dbPath: string) => invoke<StorageUsageDto>('storage_usage', { dbPath }),
      attachmentUsage: async (): Promise<AttachmentUsageDto> => ({
        total_bytes: 0,
        total_count: 0,
        kinds: [],
        top_notes: [],
      }),
      openVaultFolder: vi.fn().mockResolvedValue(undefined),
    } as unknown as SettingsApi;

    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    flushSync(() =>
      root.render(
        createElement(StorageSettingsSection, {
          api,
          vaultPath: 'z-notes-web',
          dbPath: 'z-notes-web',
        }),
      ),
    );
    mounted.push({
      target,
      destroy: () => {
        root.unmount();
        target.remove();
      },
    });

    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="storage-summary"]')).not.toBeNull();
    });
    expect(target.querySelector('[data-testid="storage-path"]')?.textContent).toBe(
      '服务器端（笔记保存在服务器）',
    );
    expect(target.querySelector('[data-testid="storage-summary-total"]')?.textContent).toContain(
      '5.0 KB',
    );
    expect(target.querySelector('[data-testid="storage-summary-notes"]')?.textContent).toContain(
      '3',
    );
    expect(
      target.querySelector('[data-testid="storage-summary-attachments"]')?.textContent,
    ).toContain('2');
    expect(target.querySelector('[data-testid="storage-donut-segment-image"]')).not.toBeNull();
    expect(target.querySelector('[data-testid="storage-folder-row"]')?.textContent).toContain(
      '工作',
    );
    expect(target.querySelector('[data-testid="storage-type-empty"]')).toBeNull();
    expect(
      target.querySelector<HTMLButtonElement>('[data-testid="storage-open-folder"]')?.disabled,
    ).toBe(true);
  });

  it('shows an error state (not fake zeros) when the server cannot be reached', async () => {
    saveSession({ ...SESSION });
    configureBridge({
      cache: new MemoryCache(),
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    await expect(invoke('storage_usage', { dbPath: 'z-notes-web' })).rejects.toMatchObject({
      offline: true,
    });
  });
});
