import { useEffect, useState } from 'react';
import Select from '../../components/Select';
import type {
  AiConfigUpdateDto_Serialize,
  AiModelDto_Serialize,
  AiModelsDto_Serialize,
  PreferencesDto_Serialize,
} from '../../ipc/bindings';
import { aiApi, describeAiError, type AiApi } from './aiApi';
import './AiSettings.css';

export interface AiSettingsSectionProps {
  api?: AiApi;
  /** Incremented when remote preferences changed; reloads the form. */
  revision?: number;
}

const DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
const DEEPSEEK_DEFAULT_MODEL = 'deepseek-chat';
const DEEPSEEK_CONTEXT = 65536;

interface FormState {
  provider: 'deepseek' | 'custom';
  baseUrl: string;
  apiKey: string;
  model: string;
  contextLength: string;
  supportsImages: boolean;
  temperature: string;
  apiKeySet: boolean;
  apiKeyHint: string;
  clearKey: boolean;
}

const EMPTY_FORM: FormState = {
  provider: 'deepseek',
  baseUrl: DEEPSEEK_BASE_URL,
  apiKey: '',
  model: DEEPSEEK_DEFAULT_MODEL,
  contextLength: String(DEEPSEEK_CONTEXT),
  supportsImages: false,
  temperature: '',
  apiKeySet: false,
  apiKeyHint: '',
  clearKey: false,
};

function formFromPreferences(prefs: PreferencesDto_Serialize): FormState {
  const ai = prefs.ai;
  return {
    provider: ai.provider === 'custom' ? 'custom' : 'deepseek',
    baseUrl: ai.base_url || (ai.provider === 'custom' ? '' : DEEPSEEK_BASE_URL),
    apiKey: '',
    model: ai.model || '',
    contextLength: ai.context_length != null ? String(ai.context_length) : '',
    supportsImages: ai.supports_images === true,
    temperature: ai.temperature != null ? String(ai.temperature) : '',
    apiKeySet: ai.api_key_set === true,
    apiKeyHint: ai.api_key_hint || '',
    clearKey: false,
  };
}

function capabilitySourceLabel(source: string): string {
  if (source === 'server') return '来自服务商';
  if (source === 'inferred') return '按模型推断';
  return '未知';
}

/**
 * AI provider settings: DeepSeek official preset by default or a custom
 * OpenAI-compatible endpoint, model list fetching with automatic context /
 * image capability fill, manual overrides, and a masked API key field.
 */
export default function AiSettingsSection({ api = aiApi, revision = 0 }: AiSettingsSectionProps) {
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const [saveError, setSaveError] = useState('');
  const [models, setModels] = useState<AiModelsDto_Serialize | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError('');
    void api
      .getPreferences()
      .then((prefs) => {
        if (!active) return;
        setForm(formFromPreferences(prefs));
        setLoading(false);
      })
      .catch((error) => {
        if (!active) return;
        setLoadError(describeAiError(error));
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, revision, reloadKey]);

  function update(patch: Partial<FormState>): void {
    setForm((current) => ({ ...current, ...patch }));
    setSaveMessage('');
    setSaveError('');
  }

  function chooseProvider(provider: 'deepseek' | 'custom'): void {
    if (provider === form.provider) return;
    if (provider === 'deepseek') {
      update({
        provider,
        baseUrl: DEEPSEEK_BASE_URL,
        model: form.model && form.model.startsWith('deepseek') ? form.model : DEEPSEEK_DEFAULT_MODEL,
        contextLength: form.model && form.model.startsWith('deepseek') ? form.contextLength : String(DEEPSEEK_CONTEXT),
        supportsImages: false,
        clearKey: false,
      });
    } else {
      update({ provider });
    }
    setModels(null);
    setModelsError('');
  }

  function applyModelCapabilities(model: AiModelDto_Serialize): void {
    const patch: Partial<FormState> = {
      model: model.id,
      supportsImages: model.supports_images === true,
    };
    if (model.context_length != null) patch.contextLength = String(model.context_length);
    update(patch);
  }

  function handleModelInput(value: string): void {
    const patch: Partial<FormState> = { model: value };
    const match = models?.models.find((item) => item.id.toLowerCase() === value.trim().toLowerCase());
    if (match) {
      if (match.context_length != null) patch.contextLength = String(match.context_length);
      patch.supportsImages = match.supports_images === true;
    }
    update(patch);
  }

  async function fetchModels(): Promise<void> {
    setModelsLoading(true);
    setModelsError('');
    try {
      const result = await api.listModels({
        provider: form.provider,
        base_url: form.baseUrl.trim() || null,
        api_key: form.apiKey.trim() || null,
      });
      setModels(result);
    } catch (error) {
      setModels(null);
      setModelsError(describeAiError(error));
    } finally {
      setModelsLoading(false);
    }
  }

  async function save(): Promise<void> {
    setSaving(true);
    setSaveError('');
    setSaveMessage('');
    const contextParsed = form.contextLength.trim() === '' ? null : Number(form.contextLength);
    const contextLength = contextParsed != null && Number.isFinite(contextParsed) ? Math.round(contextParsed) : null;
    const tempParsed = form.temperature.trim() === '' ? null : Number(form.temperature);
    const temperature = tempParsed != null && Number.isFinite(tempParsed) ? tempParsed : null;
    const apiKey = form.clearKey ? '' : form.apiKey.trim() ? form.apiKey.trim() : null;
    const input: AiConfigUpdateDto_Serialize = {
      provider: form.provider,
      base_url: form.baseUrl.trim(),
      model: form.model.trim(),
      context_length: contextLength,
      supports_images: form.supportsImages,
      temperature,
      api_key: apiKey,
    };
    try {
      const prefs = await api.updateAiConfig(input);
      setForm(formFromPreferences(prefs));
      setSaveMessage('已保存 AI 配置');
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('znotes:ai-config-changed'));
      }
    } catch (error) {
      setSaveError(describeAiError(error));
    } finally {
      setSaving(false);
    }
  }

  const selectedModel = models?.models.find((item) => item.id === form.model);
  const selectedModelCapability = selectedModel
    ? `上下文与图片支持：${capabilitySourceLabel(selectedModel.capability_source)}`
    : '';

  if (loading) {
    return (
      <section className="ai-settings-section" aria-label="AI 服务商配置">
        <h2>AI 服务商</h2>
        <p>正在读取 AI 配置…</p>
      </section>
    );
  }

  if (loadError) {
    return (
      <section className="ai-settings-section" aria-label="AI 服务商配置">
        <h2>AI 服务商</h2>
        <p role="alert" className="ai-settings-error">{loadError}</p>
        <button type="button" onClick={() => setReloadKey((value) => value + 1)}>重试</button>
      </section>
    );
  }

  return (
    <section className="ai-settings-section" aria-label="AI 服务商配置" data-testid="ai-settings">
      <h2>AI 服务商</h2>
      <p className="ai-settings-hint">
        默认使用 DeepSeek 官方 API，也可以接入任意 OpenAI 兼容的 API。配置会随账号整库快照同步到你的自托管服务器，
        <strong>API Key 不会写入笔记正文、搜索结果或 Markdown 导出</strong>；前端只显示掩码，不会回显完整 Key。
      </p>

      <div className="ai-settings-field">
        <span className="ai-settings-label">服务商</span>
        <div className="ai-settings-provider" role="group" aria-label="服务商">
          <button
            type="button"
            aria-pressed={form.provider === 'deepseek'}
            onClick={() => chooseProvider('deepseek')}
          >
            DeepSeek 官方
          </button>
          <button
            type="button"
            aria-pressed={form.provider === 'custom'}
            onClick={() => chooseProvider('custom')}
          >
            自定义 API
          </button>
        </div>
      </div>

      <label className="ai-settings-field">
        <span className="ai-settings-label">服务地址（Base URL）</span>
        <input
          aria-label="服务地址"
          value={form.baseUrl}
          placeholder={DEEPSEEK_BASE_URL}
          spellCheck={false}
          onChange={(event) => update({ baseUrl: event.target.value })}
        />
        <small>OpenAI 兼容地址，例如 https://api.deepseek.com 或 https://api.example.com/v1；会自动拼接 /chat/completions 与 /models。</small>
      </label>

      <label className="ai-settings-field">
        <span className="ai-settings-label">API Key</span>
        <input
          aria-label="API Key"
          type="password"
          autoComplete="off"
          value={form.apiKey}
          placeholder={form.apiKeySet ? `已保存 ${form.apiKeyHint}，留空保持不变` : '粘贴你的 API Key'}
          onChange={(event) => update({ apiKey: event.target.value, clearKey: false })}
        />
        <div className="ai-settings-key-row">
          {form.apiKeySet && !form.clearKey && (
            <span data-testid="ai-key-state">已保存 {form.apiKeyHint}</span>
          )}
          {form.clearKey && <span data-testid="ai-key-state">保存后将清除已保存的 Key</span>}
          {form.apiKeySet && !form.clearKey && (
            <button
              type="button"
              className="ai-settings-link"
              onClick={() => update({ apiKey: '', clearKey: true })}
            >
              清除 API Key
            </button>
          )}
        </div>
      </label>

      <div className="ai-settings-field">
        <span className="ai-settings-label">模型</span>
        <div className="ai-settings-model-row">
          <input
            aria-label="模型"
            value={form.model}
            placeholder={form.provider === 'deepseek' ? DEEPSEEK_DEFAULT_MODEL : '例如 gpt-4o / qwen2.5-vl-72b-instruct'}
            spellCheck={false}
            onChange={(event) => handleModelInput(event.target.value)}
          />
          <button
            type="button"
            data-testid="ai-fetch-models"
            disabled={modelsLoading}
            onClick={() => void fetchModels()}
          >
            {modelsLoading ? '获取中…' : '获取模型'}
          </button>
        </div>
        {modelsError && <p role="alert" className="ai-settings-error">{modelsError}</p>}
        {models?.notice && (
          <p role="status" className="ai-settings-notice" data-testid="ai-models-notice">{models.notice}</p>
        )}
        {models && models.models.length > 0 && (
          <>
            <Select
              className="ai-model-select"
              aria-label="选择模型"
              listLabel="选择模型"
              data-testid="ai-model-select"
              value={models.models.some((item) => item.id === form.model) ? form.model : ''}
              options={[
                { value: '', label: '选择模型（自动填写上下文与图片支持）' },
                ...models.models.map((item) => ({
                  value: item.id,
                  label:
                    item.id +
                    (item.owned_by ? ` · ${item.owned_by}` : '') +
                    (item.context_length ? ` · ${item.context_length} tokens` : '') +
                    (item.supports_images ? ' · 支持图片' : ''),
                })),
              ]}
              onChange={(next) => {
                const chosen = models.models.find((item) => item.id === next);
                if (chosen) applyModelCapabilities(chosen);
              }}
            />
            {selectedModelCapability && (
              <small data-testid="ai-model-capability">{selectedModelCapability}</small>
            )}
          </>
        )}
      </div>

      <label className="ai-settings-field">
        <span className="ai-settings-label">上下文长度（tokens）</span>
        <input
          aria-label="上下文长度"
          type="number"
          min={1024}
          step={1024}
          value={form.contextLength}
          placeholder="例如 65536"
          onChange={(event) => update({ contextLength: event.target.value })}
        />
        <small>选择模型后会自动填写，也可以手动修改。</small>
      </label>

      <div className="ai-settings-field ai-settings-toggle-row">
        <div>
          <span className="ai-settings-label">支持图片（视觉模型）</span>
          <small>开启后表示该模型可理解图片输入；未知模型默认关闭，可手动修改。</small>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={form.supportsImages}
          aria-label="支持图片"
          onClick={() => update({ supportsImages: !form.supportsImages })}
        >
          {form.supportsImages ? '已开启' : '已关闭'}
        </button>
      </div>

      <label className="ai-settings-field">
        <span className="ai-settings-label">温度（可选）</span>
        <input
          aria-label="温度"
          type="number"
          min={0}
          max={2}
          step={0.1}
          value={form.temperature}
          placeholder="留空使用服务商默认值（0–2）"
          onChange={(event) => update({ temperature: event.target.value })}
        />
      </label>

      <div className="ai-settings-actions">
        <button
          type="button"
          className="settings-primary"
          data-testid="ai-save-config"
          disabled={saving}
          onClick={() => void save()}
        >
          {saving ? '保存中…' : '保存 AI 配置'}
        </button>
        {saveMessage && <span role="status" data-testid="ai-save-status">{saveMessage}</span>}
        {saveError && <span role="alert" className="ai-settings-error">{saveError}</span>}
      </div>
    </section>
  );
}
