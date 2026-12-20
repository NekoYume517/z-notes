import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { AiModelsDto_Serialize, PreferencesDto_Serialize } from '../../ipc/bindings';
import type { AiApi } from './aiApi';
import AiSettingsSection from './AiSettingsSection';

const PREFS: PreferencesDto_Serialize = {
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
};

const MODELS: AiModelsDto_Serialize = {
  fetched: true,
  notice: null,
  models: [
    { id: 'gpt-4o', owned_by: 'openai', context_length: 128000, supports_images: true, capability_source: 'server' },
    { id: 'deepseek-chat', owned_by: 'deepseek', context_length: 65536, supports_images: false, capability_source: 'inferred' },
  ],
};

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function fakeApi(overrides: Partial<Record<keyof AiApi, unknown>> = {}) {
  const api = {
    getPreferences: vi.fn(async () => PREFS),
    updatePreferences: vi.fn(),
    updateAiConfig: vi.fn(async (input: Parameters<AiApi['updateAiConfig']>[0]) => ({
      ...PREFS,
      ai: {
        ...PREFS.ai,
        provider: input.provider,
        base_url: input.base_url,
        model: input.model,
        context_length: input.context_length,
        supports_images: input.supports_images,
        temperature: input.temperature,
        api_key_set: input.api_key ? input.api_key.length > 0 : PREFS.ai.api_key_set,
        api_key_hint: input.api_key ? '••••' + input.api_key.slice(-4) : PREFS.ai.api_key_hint,
      },
    })),
    listModels: vi.fn(async () => MODELS),
    chat: vi.fn(),
    usageSummary: vi.fn(),
    ...overrides,
  } as unknown as AiApi & { [key: string]: ReturnType<typeof vi.fn> };
  return api;
}

function mountSection(api: AiApi) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(createElement(AiSettingsSection, { api })));
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return target;
}

function inputByLabel(target: HTMLElement, label: string): HTMLInputElement {
  const found = target.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!found) throw new Error('no input labelled ' + label);
  return found;
}

function setInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  flushSync(() => {
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function chooseSelect(trigger: HTMLElement, value: string): void {
  flushSync(() => trigger.click());
  const list = document.body.querySelector<HTMLElement>('.znote-select-panel[role="listbox"]');
  if (!list) throw new Error('select did not open');
  const option = list.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`);
  if (!option) throw new Error(`no select option ${value}`);
  flushSync(() => option.click());
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button ' + text);
  return found;
}

describe('AiSettingsSection', () => {
  it('loads the saved DeepSeek config with a masked key and saves without resending the key', async () => {
    const api = fakeApi();
    const target = mountSection(api);
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="ai-settings"]')).not.toBeNull();
    });
    expect(inputByLabel(target, '服务地址').value).toBe('https://api.deepseek.com');
    expect(inputByLabel(target, '模型').value).toBe('deepseek-chat');
    expect(inputByLabel(target, '上下文长度').value).toBe('65536');
    expect(inputByLabel(target, 'API Key').value).toBe('');
    expect(target.querySelector('[data-testid="ai-key-state"]')?.textContent).toContain('••••1234');
    expect(target.textContent).toContain('API Key 不会写入笔记正文');

    setInput(inputByLabel(target, '温度'), '0.4');
    flushSync(() => buttonByText(target, '保存 AI 配置').click());
    await vi.waitFor(() => expect(api.updateAiConfig).toHaveBeenCalledTimes(1));
    expect(api.updateAiConfig).toHaveBeenCalledWith({
      provider: 'deepseek',
      base_url: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      context_length: 65536,
      supports_images: false,
      temperature: 0.4,
      api_key: null,
    });
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="ai-save-status"]')?.textContent).toContain('已保存');
    });
  });

  it('supports a custom endpoint, fetches models and auto-fills context length and image support', async () => {
    const api = fakeApi();
    const target = mountSection(api);
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-settings"]')).not.toBeNull());

    flushSync(() => buttonByText(target, '自定义 API').click());
    setInput(inputByLabel(target, '服务地址'), 'https://api.example.com/v1');
    setInput(inputByLabel(target, 'API Key'), 'sk-new-key-5678');
    flushSync(() => buttonByText(target, '获取模型').click());
    await vi.waitFor(() => expect(api.listModels).toHaveBeenCalledTimes(1));
    expect(api.listModels).toHaveBeenCalledWith({
      provider: 'custom',
      base_url: 'https://api.example.com/v1',
      api_key: 'sk-new-key-5678',
    });
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-model-select"]')).not.toBeNull());

    const selectTrigger = target.querySelector<HTMLButtonElement>('[data-testid="ai-model-select"]')!;
    expect(selectTrigger.getAttribute('aria-label')).toBe('选择模型');
    chooseSelect(selectTrigger, 'gpt-4o');
    expect(inputByLabel(target, '模型').value).toBe('gpt-4o');
    expect(inputByLabel(target, '上下文长度').value).toBe('128000');
    const toggle = target.querySelector('button[role="switch"][aria-label="支持图片"]') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(target.querySelector('[data-testid="ai-model-capability"]')?.textContent).toContain('来自服务商');

    // Manual override of the inferred capabilities is kept on save.
    setInput(inputByLabel(target, '上下文长度'), '64000');
    flushSync(() => toggle.click());
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    flushSync(() => buttonByText(target, '保存 AI 配置').click());
    await vi.waitFor(() => expect(api.updateAiConfig).toHaveBeenCalledTimes(1));
    expect(api.updateAiConfig).toHaveBeenCalledWith({
      provider: 'custom',
      base_url: 'https://api.example.com/v1',
      model: 'gpt-4o',
      context_length: 64000,
      supports_images: false,
      temperature: null,
      api_key: 'sk-new-key-5678',
    });
  });

  it('shows a friendly notice when model fetching fails and still allows manual model entry', async () => {
    const api = fakeApi({
      listModels: vi.fn(async () => ({
        fetched: false,
        notice: '无法获取模型列表（HTTP 404），已显示内置推荐模型，可手动填写模型名。',
        models: [
          { id: 'deepseek-chat', owned_by: 'deepseek', context_length: 65536, supports_images: false, capability_source: 'inferred' },
          { id: 'deepseek-reasoner', owned_by: 'deepseek', context_length: 65536, supports_images: false, capability_source: 'inferred' },
        ],
      })),
    });
    const target = mountSection(api);
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-settings"]')).not.toBeNull());
    flushSync(() => buttonByText(target, '获取模型').click());
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="ai-models-notice"]')?.textContent).toContain('可手动填写模型名');
    });
    const modelTrigger = target.querySelector<HTMLButtonElement>('[data-testid="ai-model-select"]')!;
    flushSync(() => modelTrigger.click());
    const modelOptions = document.body.querySelector<HTMLElement>('.znote-select-panel[role="listbox"]');
    expect(modelOptions?.querySelectorAll('[role="option"]')).toHaveLength(3);
    flushSync(() => modelTrigger.click());
    // Typing a known model id fills capabilities from the fetched list.
    setInput(inputByLabel(target, '模型'), 'deepseek-reasoner');
    expect(inputByLabel(target, '模型').value).toBe('deepseek-reasoner');
    expect(inputByLabel(target, '上下文长度').value).toBe('65536');
  });

  it('clears a stored API key explicitly', async () => {
    const api = fakeApi();
    const target = mountSection(api);
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-settings"]')).not.toBeNull());
    flushSync(() => buttonByText(target, '清除 API Key').click());
    expect(target.querySelector('[data-testid="ai-key-state"]')?.textContent).toContain('保存后将清除');
    flushSync(() => buttonByText(target, '保存 AI 配置').click());
    await vi.waitFor(() => expect(api.updateAiConfig).toHaveBeenCalledTimes(1));
    expect((api.updateAiConfig as ReturnType<typeof vi.fn>).mock.calls[0][0].api_key).toBe('');
  });

  it('shows a load error with a retry button', async () => {
    const getPreferences = vi
      .fn()
      .mockRejectedValueOnce(new Error('无法读取配置'))
      .mockResolvedValueOnce(PREFS);
    const api = fakeApi({ getPreferences });
    const target = mountSection(api);
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain('无法读取配置'));
    flushSync(() => buttonByText(target, '重试').click());
    await vi.waitFor(() => expect(target.querySelector('[data-testid="ai-settings"]')).not.toBeNull());
  });
});
