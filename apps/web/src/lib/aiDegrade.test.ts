import { beforeEach, describe, expect, it } from 'vitest';
import {
  normalizeVaultSnapshot,
  snapshotFingerprint,
  vaultSnapshotDto,
} from '../../../desktop/src/lib/features/sync/vaultSnapshotModel';
import { clearSession, saveSession, type Session } from './auth';
import { configureBridge, invoke } from './bridge';
import { MemoryCache } from './cache';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'u@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

beforeEach(() => {
  clearSession();
});

describe('browser AI preferences and commands', () => {
  it('preserves synced preferences through normalize/dto/fingerprint', () => {
    const raw = {
      version: 3,
      folders: [],
      notes: [],
      preferences: {
        theme: 'dark',
        editor: { autosave_delay_ms: 700, snapshot_interval_ms: 8000, first_line_indent: true },
        ai: { provider: 'deepseek', model: 'deepseek-reasoner', api_key: 'sk-shared', updated_at: '2026-12-20T00:00:00.000Z' },
        updated_at: '2026-12-20T00:00:00.000Z',
      },
    };
    const normalized = normalizeVaultSnapshot(raw);
    expect(normalized.preferences).toEqual(raw.preferences);
    expect(vaultSnapshotDto(normalized).preferences).toEqual(raw.preferences);

    const changed = normalizeVaultSnapshot({
      ...raw,
      preferences: { ...raw.preferences, theme: 'light', updated_at: '2026-12-21T00:00:00.000Z' },
    });
    expect(snapshotFingerprint(normalized)).not.toBe(snapshotFingerprint(changed));
    // Non-object preferences are dropped rather than corrupting the snapshot.
    expect(normalizeVaultSnapshot({ version: 1, folders: [], notes: [], preferences: 'bad' }).preferences).toBeUndefined();
  });

  it('forwards AI commands to the server instead of degrading', async () => {
    saveSession({ ...SESSION });
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      const envelope = (data: unknown) =>
        new Response(JSON.stringify({ status: 'ok', data }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (url.endsWith('/rpc/preferences_get')) {
        return envelope({
          theme: 'dark',
          editor: { autosave_delay_ms: 500, snapshot_interval_ms: 5000, first_line_indent: false },
          ai: {
            provider: 'deepseek',
            base_url: 'https://api.deepseek.com',
            model: 'deepseek-chat',
            context_length: 65536,
            supports_images: false,
            temperature: null,
            api_key_set: true,
            api_key_hint: '••••1234',
            updated_at: '2026-12-20T00:00:00.000Z',
          },
          updated_at: '2026-12-20T00:00:00.000Z',
        });
      }
      if (url.endsWith('/rpc/ai_list_models')) {
        return envelope({ models: [{ id: 'deepseek-chat' }], fetched: true, notice: null });
      }
      if (url.endsWith('/rpc/ai_usage_summary')) {
        return envelope({ days: 7, totals: { requests: 1, prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
      }
      return envelope({ theme: 'dark', updated_at: '2026-12-20T00:00:00.000Z' });
    };
    configureBridge({ fetchImpl, cache: new MemoryCache(), origin: SESSION.serverUrl });

    const prefs = await invoke<any>('preferences_get', {});
    expect(prefs.ai.api_key_hint).toBe('••••1234');
    expect(prefs.ai.api_key).toBeUndefined();
    const models = await invoke<any>('ai_list_models', { input: {} });
    expect(models.fetched).toBe(true);
    const usage = await invoke<any>('ai_usage_summary', { days: 7 });
    expect(usage.totals.total_tokens).toBe(12);
    const updated = await invoke<any>('ai_config_update', {
      input: { provider: 'deepseek', base_url: 'https://api.deepseek.com', model: 'deepseek-chat' },
    });
    expect(updated.theme).toBe('dark');
    expect(await invoke('ai_cancel', { requestId: '' })).toBe(false);
    await expect(
      invoke('ai_chat', {
        request: { request_id: '', session_id: '', messages: [], note_context: null },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_QUERY' });

    expect(calls.map((call) => call.url)).toEqual([
      'http://127.0.0.1:8787/api/web/rpc/preferences_get',
      'http://127.0.0.1:8787/api/web/rpc/ai_list_models',
      'http://127.0.0.1:8787/api/web/rpc/ai_usage_summary',
      'http://127.0.0.1:8787/api/web/rpc/ai_config_update',
    ]);
  });
});
