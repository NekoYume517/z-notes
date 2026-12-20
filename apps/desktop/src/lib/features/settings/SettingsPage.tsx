import { showToast } from '../../components/toast';
import { useEffect, useState, type ComponentProps } from 'react';
import { readStoredTheme, setTheme, type ThemePreference } from '../../design/theme';
import type { AttachmentUsageDto, AppInfoDto_Serialize } from '../../ipc/bindings';
import { useStore } from '../../stores/externalStore';
import {
  type SettingsStore, AUTOSAVE_DELAY_MIN_MS, AUTOSAVE_DELAY_MAX_MS, AUTOSAVE_DELAY_STEP_MS,
  SNAPSHOT_MIN_MS, SNAPSHOT_MAX_MS, SNAPSHOT_STEP_MS,
} from '../../stores/settings';
import { formatSize } from '../attachments/manager';
import AccountSettings from './AccountSettings';
import AiSettingsSection from '../ai/AiSettingsSection';
import AiUsageSection from '../ai/AiUsageSection';
import type { AiApi } from '../ai/aiApi';
import McpSettingsSection from '../mcp/McpSettingsSection';
import type { McpApi } from '../mcp/mcpApi';
import { settingsApi, describeSettingsError, type SettingsApi } from './devicesApi';
import { formatBuildTime, formatDurationMs } from './settingsModel';
import './SettingsPage.css';

interface Props extends Omit<ComponentProps<typeof AccountSettings>, 'section' | 'api'> {
  initialSection?: 'appearance' | 'editing' | 'ai' | 'mcp' | 'usage' | 'account' | 'devices' | 'storage' | 'about';
  settings: SettingsStore;
  api?: SettingsApi;
  vaultPath?: string;
  dbPath?: string | null;
  onclose?: () => void;
  /** Injectable AI surface (settings provider config + usage page). */
  aiApi?: AiApi;
  /** Injectable MCP channel surface (settings section). */
  mcpApi?: McpApi;
  /** Bumped when synced preferences changed so the AI form reloads. */
  preferencesRevision?: number;
  /** Controlled theme preference (synced across devices by the shell). */
  theme?: ThemePreference;
  onthemechange?: (theme: ThemePreference) => void;
}

const tabs = { appearance: '外观', editing: '编辑', ai: 'AI', mcp: 'MCP', usage: '用量', account: '我的', devices: '设备', storage: '存储', about: '关于' };
const themes = [['light', '浅色'], ['dark', '深色'], ['system', '跟随系统']] as const;

export default function SettingsPage({ initialSection = 'appearance', settings, api = settingsApi,
  vaultPath, dbPath, onclose, aiApi, mcpApi, preferencesRevision, theme: controlledTheme,
  onthemechange, ...accountProps }: Props) {
  useStore(settings);
  const [section, select] = useState<string>(initialSection);
  const [localTheme, chooseTheme] = useState(readStoredTheme);
  const theme = controlledTheme ?? localTheme;
  const [usage, setUsage] = useState<AttachmentUsageDto>();
  const [info, setInfo] = useState<AppInfoDto_Serialize>();
  const [usageError, setUsageError] = useState('');
  const [infoError, setInfoError] = useState('');
  useEffect(() => select(initialSection), [initialSection]);
  useEffect(() => {
    let active = true;
    setUsage(undefined);
    setUsageError('');
    if (dbPath) void api.attachmentUsage(dbPath).then(value => {
      if (active) setUsage(value);
    }).catch(reason => { if (active) setUsageError(describeSettingsError(reason)); });
    void api.appInfo().then(value => {
      if (active) setInfo(value);
    }).catch(reason => { if (active) setInfoError(describeSettingsError(reason)); });
    return () => { active = false; };
  }, [api, dbPath]);

  const sliders = [
    ['自动保存延迟', settings.autosaveDelayMs, AUTOSAVE_DELAY_MIN_MS, AUTOSAVE_DELAY_MAX_MS, AUTOSAVE_DELAY_STEP_MS,
      (ms: number) => settings.setAutosaveDelay(ms), '停止输入后等待多久再保存，默认 500 毫秒。'],
    ['崩溃快照间隔', settings.snapshotIntervalMs, SNAPSHOT_MIN_MS, SNAPSHOT_MAX_MS, SNAPSHOT_STEP_MS,
      (ms: number) => settings.setSnapshotInterval(ms), '有未保存的修改时，定期保存恢复快照，默认 5 秒。'],
  ] as const;

  return <div className="settings-page" data-testid="settings-page">
    <header className="settings-row"><h1>设置</h1>{onclose && <button onClick={onclose}>返回</button>}</header>
    <nav aria-label="设置分类">{Object.entries(tabs).map(([key, label]) =>
      <button key={key} aria-pressed={key === section} onClick={() => select(key)}>{label}</button>)}</nav>
    <section hidden={section !== 'appearance'}>
      <h2>外观</h2>
      <div className="theme-options">{themes.map(([value, label]) =>
        <button key={value} aria-pressed={value === theme} onClick={() => {
          setTheme(value);
          if (controlledTheme === undefined) chooseTheme(value);
          onthemechange?.(value);
        }}>
          <span data-mode={value} aria-hidden="true" />{label}
        </button>)}</div>
    </section>
    <section hidden={section !== 'editing'}>
      <h2>编辑</h2>
      <div className="settings-setting">
        <div className="settings-row settings-toggle-row">
          <span>段落首行缩进</span>
          <button
            type="button"
            role="switch"
            aria-checked={settings.firstLineIndent}
            aria-label="段落首行缩进"
            onClick={() => settings.setFirstLineIndent(!settings.firstLineIndent)}
          >
            {settings.firstLineIndent ? '已开启' : '已关闭'}
          </button>
        </div>
        <small>只影响编辑器中的显示：每段首行缩进两个汉字，不会写入 Markdown 文件。</small>
      </div>
      {sliders.map(([label, value, min, max, step, update, hint]) =>
        <label key={label}>
          <span className="settings-row">{label}<output>{formatDurationMs(value)}</output></span>
          <input type="range" aria-label={label} min={min} max={max} step={step} value={value}
            onInput={event => update(event.currentTarget.valueAsNumber)} />
          <small>{hint}</small>
        </label>)}
      <small>修改立即生效，并保存在本机。</small>
    </section>
    <section hidden={section !== 'ai'} aria-label="AI 设置">
      {section === 'ai' && <AiSettingsSection api={aiApi} revision={preferencesRevision} />}
    </section>
    <section hidden={section !== 'mcp'} aria-label="MCP 通道">
      {section === 'mcp' && <McpSettingsSection api={mcpApi} />}
    </section>
    <section hidden={section !== 'usage'} aria-label="用量">
      {section === 'usage' && <AiUsageSection api={aiApi} />}
    </section>
    <AccountSettings {...accountProps} api={api} section={section} />
    <section hidden={section !== 'storage'}>
      <h2>存储</h2>
      <div className="settings-row">笔记库位置<span>{vaultPath || '尚未打开笔记库'}</span></div>
      <div className="settings-row">附件占用<span data-testid="attachment-usage">
        {usageError || (usage ? formatSize(usage.total_bytes) + ' · ' + usage.total_count + ' 个附件' : dbPath ? '读取中…' : '暂无数据')}
      </span></div>
      <button disabled={!vaultPath} onClick={async () => {
        if (!vaultPath) return;
        try { await api.openVaultFolder(vaultPath); showToast('已交给系统打开。', 'success'); }
        catch (reason) { showToast(describeSettingsError(reason), 'error'); }
      }}>打开库文件夹</button>
    </section>
    <section hidden={section !== 'about'}>
      <h2>关于 Z-Notes</h2>
      {infoError && <p role="alert">{infoError}</p>}
      <div className="settings-row">版本<span data-testid="app-version">{info?.version ?? '—'}</span></div>
      <div className="settings-row">构建时间<span data-testid="build-time">{formatBuildTime(info?.build_time)}</span></div>
    </section>
  </div>;
}
