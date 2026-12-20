import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { AiUsageSummaryDto, PreferencesDto_Serialize } from '../../ipc/bindings';
import { SettingsStore } from '../../stores/settings';
import SettingsPage from '../settings/SettingsPage';
import type { SettingsApi } from '../settings/devicesApi';
import type { AiApi } from './aiApi';

const PREFS: PreferencesDto_Serialize = {
  theme: null,
  editor: { autosave_delay_ms: 500, snapshot_interval_ms: 5000, first_line_indent: false },
  ai: {
    provider: 'deepseek', base_url: 'https://api.deepseek.com', model: 'deepseek-chat',
    context_length: 65536, supports_images: false, temperature: null,
    api_key_set: true, api_key_hint: '••••1234', updated_at: '2026-12-20T00:00:00.000Z',
  },
  updated_at: '2026-12-20T00:00:00.000Z',
};

const USAGE: AiUsageSummaryDto = {
  days: 7, start_date: '2026-12-14', end_date: '2026-12-20',
  totals: { requests: 1, prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  daily: [{ date: '2026-12-20', requests: 1, prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }],
  by_model: [{ provider: 'deepseek', model: 'deepseek-chat', requests: 1, prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }],
};

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function fakeSettingsApi() {
  return {
    accountInfo: vi.fn(async () => ({ signed_in: false, email: null, user_id: null, device_id: null, server_url: null, device_name: 'x', platform: 'windows' })),
    login: vi.fn(),
    browserLoginStart: vi.fn(),
    browserLoginPoll: vi.fn(),
    browserLoginCancel: vi.fn(),
    openBrowserUrl: vi.fn(),
    logout: vi.fn(),
    listDevices: vi.fn(async () => []),
    revokeDevice: vi.fn(),
    revokeAllDevices: vi.fn(),
    attachmentUsage: vi.fn(async () => ({ total_bytes: 0, total_count: 0, kinds: [], top_notes: [] })),
    appInfo: vi.fn(async () => ({ version: '0.1.0', build_time: 1 })),
    openVaultFolder: vi.fn(),
  } as unknown as SettingsApi;
}

describe('SettingsPage AI tabs', () => {
  it('exposes AI and usage tabs that mount the provider form and usage charts', async () => {
    const aiApi = {
      getPreferences: vi.fn(async () => PREFS),
      updatePreferences: vi.fn(),
      updateAiConfig: vi.fn(),
      listModels: vi.fn(),
      chat: vi.fn(),
      usageSummary: vi.fn(async () => USAGE),
    } as unknown as AiApi;
    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = createRoot(target);
    flushSync(() => instance.render(createElement(SettingsPage, {
      settings: new SettingsStore(null),
      api: fakeSettingsApi(),
      aiApi,
    })));
    mounted.push({
      target,
      destroy: () => {
        instance.unmount();
        target.remove();
      },
    });
    const tab = (text: string) => {
      const found = Array.from(target.querySelectorAll('nav button')).find(
        (button) => button.textContent?.trim() === text,
      ) as HTMLButtonElement | undefined;
      if (!found) throw new Error('no tab ' + text);
      return found;
    };
    expect(tab('AI')).toBeTruthy();
    expect(tab('用量')).toBeTruthy();
    expect(aiApi.getPreferences).not.toHaveBeenCalled();

    flushSync(() => tab('AI').click());
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-settings"]')).not.toBeNull());
    expect(aiApi.getPreferences).toHaveBeenCalledTimes(1);

    flushSync(() => tab('用量').click());
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-usage"]')).not.toBeNull());
    await vi.waitFor(() => expect(aiApi.usageSummary).toHaveBeenCalledWith(7));
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="usage-total"] strong')?.textContent).toBe('15');
    });
  });
});
