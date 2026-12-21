import { useStore } from '../../stores/externalStore';
import {
  UPDATE_INTERVAL_OPTIONS,
  type SettingsStore,
} from '../../stores/settings';
import { showToast } from '../../components/toast';
import {
  assetKindLabel,
  describeUpdateError,
  displayVersion,
  formatBytes,
  formatCheckedAt,
  formatReleaseDate,
  isTauriRuntime,
  normalizeUpdateIntervalHours,
  progressPercent,
  updateIntervalLabel,
} from './updateModel';
import { sharedUpdateStore, type UpdateStore } from './updateService';
import ReleaseNotes from './ReleaseNotes';
import './UpdateSettingsSection.css';

export interface UpdateSettingsSectionProps {
  settings: SettingsStore;
  /** Shared update state (defaults to the singleton used by the shell prompt). */
  store?: UpdateStore;
  /** Current app version shown before the first check completes. */
  currentVersion?: string;
  /** Override desktop detection for tests; defaults to the Tauri runtime. */
  desktop?: boolean;
}

export default function UpdateSettingsSection({
  settings,
  store = sharedUpdateStore,
  currentVersion = '',
  desktop = isTauriRuntime(),
}: UpdateSettingsSectionProps) {
  useStore(settings);
  useStore(store);
  const info = store.info;
  const current = info?.current_version ?? currentVersion;
  const intervalHours = normalizeUpdateIntervalHours(settings.updateIntervalHours);
  const checking = store.phase === 'checking';
  const busy = store.busy || checking;
  const hasUpdate = store.phase === 'available' && !!info?.has_update;
  const progress = store.progress;
  const percent =
    progress?.percent != null ? progress.percent : progressPercent(progress?.downloaded ?? 0, progress?.total ?? null);
  const downloadedText =
    progress != null
      ? progress.total
        ? `${formatBytes(progress.downloaded)} / ${formatBytes(progress.total)}`
        : formatBytes(progress.downloaded)
      : '';
  const lastChecked = formatCheckedAt(store.lastCheckedAt);
  const asset = info?.asset ?? null;

  async function checkNow(): Promise<void> {
    await store.check({ manual: true });
  }

  async function openRelease(): Promise<void> {
    try {
      await store.openReleasePage();
    } catch (reason) {
      showToast(`无法打开发布页：${describeUpdateError(reason)}`, 'error');
    }
  }

  if (!desktop) {
    return (
      <div className="update-settings-section" data-testid="update-settings" data-desktop="false">
        <header className="update-settings-head">
          <h2>启动与更新</h2>
          <p className="update-settings-subtitle">自动更新仅在 Z-Notes 桌面端可用。</p>
        </header>
        <div className="update-settings-card update-desktop-only-note" role="status">
          <strong>自动更新仅在桌面端可用</strong>
          <p>浏览器版本不会检查或下载更新；请使用 Z-Notes 桌面端体验自动更新。</p>
        </div>
        <footer className="update-settings-footer">
          <span data-testid="update-current-version">
            当前版本 {displayVersion(current) || '—'}
          </span>
        </footer>
      </div>
    );
  }

  return (
    <div className="update-settings-section" data-testid="update-settings" data-desktop="true">
      <header className="update-settings-head">
        <h2>启动与更新</h2>
        <p className="update-settings-subtitle">
          从 GitHub 检查 Z-Notes 的新版本，发现更新后可以立即下载并安装。
        </p>
      </header>

      <div className="update-settings-card">
        <div className="update-setting-row">
          <div className="update-setting-copy">
            <span className="update-setting-title">自动检查更新</span>
            <small>
              {updateIntervalLabel(intervalHours)}检查一次 GitHub 发布版本，发现新版本会弹窗提示。
            </small>
          </div>
          <button
            type="button"
            role="switch"
            className="update-switch"
            aria-checked={settings.autoUpdateCheck}
            aria-label="自动检查更新"
            data-testid="update-auto-switch"
            onClick={() => settings.setAutoUpdateCheck(!settings.autoUpdateCheck)}
          >
            {settings.autoUpdateCheck ? '已开启' : '已关闭'}
          </button>
        </div>

        <div className="update-setting-row update-interval-row">
          <div className="update-setting-copy">
            <span className="update-setting-title">检查间隔</span>
            <small>自动检查的周期，默认每 12 小时。</small>
          </div>
          <div
            className="update-interval-options"
            role="group"
            aria-label="检查间隔"
            aria-disabled={!settings.autoUpdateCheck}
          >
            {UPDATE_INTERVAL_OPTIONS.map((hours) => (
              <button
                key={hours}
                type="button"
                className="update-interval-button"
                aria-pressed={intervalHours === hours}
                data-hours={hours}
                disabled={!settings.autoUpdateCheck}
                onClick={() => settings.setUpdateIntervalHours(hours)}
              >
                {updateIntervalLabel(hours)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="update-settings-actions">
        <button
          type="button"
          className="update-primary-button"
          data-testid="update-check-button"
          disabled={busy}
          onClick={() => void checkNow()}
        >
          {checking ? '正在检查…' : '检查更新'}
        </button>
        <button
          type="button"
          className="update-secondary-button"
          data-testid="update-open-release"
          onClick={() => void openRelease()}
        >
          打开发布页
        </button>
      </div>

      {store.phase === 'checking' && (
        <p className="update-settings-status" role="status" data-testid="update-checking">
          正在检查更新…
        </p>
      )}

      {store.phase === 'error' && (
        <div className="update-settings-error-row" role="alert" data-testid="update-error">
          <span>{store.error || '检查更新失败'}</span>
          <button type="button" onClick={() => void checkNow()} disabled={busy}>
            重试
          </button>
        </div>
      )}

      {hasUpdate && info && (
        <div className="update-available-card" data-testid="update-available">
          <div className="update-available-head">
            <div>
              <strong className="update-available-title">
                发现新版本 {displayVersion(info.latest_version)}
              </strong>
              <span className="update-available-meta">
                当前版本 {displayVersion(info.current_version)}
                {info.published_at ? ` · 发布于 ${formatReleaseDate(info.published_at)}` : ''}
              </span>
            </div>
            {asset && (
              <span className="update-asset-chip" title={asset.name}>
                {assetKindLabel(asset.kind)}
                {(asset.size ?? 0) > 0 ? ` · ${formatBytes(asset.size)}` : ''}
              </span>
            )}
          </div>

          <div className="update-notes-scroll" data-testid="update-notes-scroll">
            <ReleaseNotes source={info.notes} />
          </div>

          {store.installPhase === 'downloading' && progress && (
            <div className="update-progress" data-testid="update-progress">
              <div
                className="update-progress-bar"
                role="progressbar"
                aria-label="下载更新进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent ?? undefined}
              >
                <div className="update-progress-fill" style={{ width: `${percent ?? 0}%` }} />
              </div>
              <span className="update-progress-text">
                {percent != null ? `已下载 ${percent}%` : '正在下载…'}
                {downloadedText ? ` · ${downloadedText}` : ''}
              </span>
            </div>
          )}

          {store.installPhase === 'installing' && (
            <p className="update-install-status" role="status">
              正在启动更新…
            </p>
          )}

          {store.installPhase === 'started' && (
            <p className="update-install-status update-install-done" role="status" data-testid="update-started">
              {asset?.kind === 'installer'
                ? '安装程序已启动，请按提示完成安装。'
                : '正在重启并应用更新…'}
            </p>
          )}

          {store.installPhase === 'error' && (
            <div className="update-settings-error-row" role="alert" data-testid="update-install-error">
              <span>{store.installError || '更新失败'}</span>
            </div>
          )}

          <div className="update-available-actions">
            {store.installPhase !== 'started' && (
              <button
                type="button"
                className="update-primary-button"
                data-testid="update-install-button"
                disabled={store.busy}
                onClick={() => void store.startInstall()}
              >
                {store.installPhase === 'downloading'
                  ? '正在下载…'
                  : store.installPhase === 'installing'
                    ? '正在启动…'
                    : store.installPhase === 'error'
                      ? '重试'
                      : '立即更新'}
              </button>
            )}
            <button
              type="button"
              className="update-secondary-button"
              onClick={() => void openRelease()}
            >
              打开发布页
            </button>
          </div>
        </div>
      )}

      <footer className="update-settings-footer">
        <span className="update-current" data-testid="update-current-version">
          当前版本 {displayVersion(current) || '—'}
        </span>
        <span className="update-footer-dot" aria-hidden="true">·</span>
        <span data-testid="update-last-checked">
          {store.lastCheckedAt ? `上次检查：${lastChecked}` : '尚未检查更新'}
        </span>
        {store.phase === 'latest' && (
          <>
            <span className="update-footer-dot" aria-hidden="true">·</span>
            <span className="update-latest" data-testid="update-latest">
              已是最新版本 {displayVersion(info?.current_version ?? current)}
            </span>
          </>
        )}
      </footer>
    </div>
  );
}
