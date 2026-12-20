import { describe, expect, it } from 'vitest';
import {
  normalizeVaultSnapshot,
  snapshotFingerprint,
  vaultSnapshotDto,
} from '../../../desktop/src/lib/features/sync/vaultSnapshotModel';
import { invoke } from './bridge';

describe('browser AI degradation and preference preservation', () => {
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

  it('rejects AI commands in the browser build with a friendly message', async () => {
    for (const command of ['ai_chat', 'ai_list_models', 'ai_usage_summary', 'preferences_get', 'ai_config_update']) {
      await expect(invoke(command, {})).rejects.toMatchObject({
        code: 'INVALID_QUERY',
        message: expect.stringContaining('浏览器端'),
      });
    }
    await expect(invoke('ai_cancel', {})).resolves.toBe(false);
  });
});
