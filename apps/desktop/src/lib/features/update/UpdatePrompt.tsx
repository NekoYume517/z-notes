import { useEffect, useId, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useStore } from '../../stores/externalStore';
import { showToast } from '../../components/toast';
import Glyph from '../../design/Glyph';
import {
  assetKindLabel,
  describeUpdateError,
  displayVersion,
  formatBytes,
  formatReleaseDate,
  progressPercent,
} from './updateModel';
import type { UpdateStore } from './updateService';
import ReleaseNotes from './ReleaseNotes';
import './UpdatePrompt.css';

export interface UpdatePromptProps {
  store: UpdateStore;
}

/**
 * In-app "发现新版本" dialog. Shares state with the settings page through the
 * same UpdateStore: download progress, install errors and the "started"
 * notice stay in sync across both surfaces.
 */
export default function UpdatePrompt({ store }: UpdatePromptProps) {
  useStore(store);
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const info = store.info;
  const open = store.promptOpen && !!info?.has_update;
  const busy = store.busy;
  const asset = info?.asset ?? null;
  const progress = store.progress;
  const percent =
    progress?.percent != null
      ? progress.percent
      : progressPercent(progress?.downloaded ?? 0, progress?.total ?? null);
  const downloadedText =
    progress != null
      ? progress.total
        ? `${formatBytes(progress.downloaded)} / ${formatBytes(progress.total)}`
        : formatBytes(progress.downloaded)
      : '';

  useEffect(() => {
    if (!open) return;
    dialogRef.current?.focus();
  }, [open]);

  if (!open || !info) return null;

  function dismiss(): void {
    if (busy) return;
    store.dismissPrompt();
  }

  async function openRelease(): Promise<void> {
    try {
      await store.openReleasePage();
    } catch (reason) {
      showToast(`无法打开发布页：${describeUpdateError(reason)}`, 'error');
    }
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    }
  }

  const started = store.installPhase === 'started';

  return (
    <div className="close-dialog-layer update-prompt-layer" role="presentation">
      <div
        className="close-dialog-scrim"
        aria-hidden="true"
        onClick={() => dismiss()}
      />
      <div
        className="close-dialog update-prompt"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        ref={dialogRef}
        data-testid="update-prompt"
        onKeyDown={onKeyDown}
      >
        <button
          type="button"
          className="update-prompt-close"
          aria-label="关闭更新提示"
          title={busy ? '正在下载或安装更新，请稍候' : '关闭'}
          disabled={busy}
          onClick={() => dismiss()}
        >
          <Glyph name="close" size={16} />
        </button>

        <div className="update-prompt-head">
          <span className="update-prompt-badge" aria-hidden="true">
            <Glyph name="download" size={18} />
          </span>
          <div className="update-prompt-heading">
            <h2 className="update-prompt-title" id={titleId}>
              发现新版本 {displayVersion(info.latest_version)}
            </h2>
            <p className="update-prompt-meta">
              当前版本 {displayVersion(info.current_version)}
              {info.published_at ? ` · 发布于 ${formatReleaseDate(info.published_at)}` : ''}
            </p>
          </div>
        </div>

        {asset && (
          <div className="update-prompt-asset" title={asset.name}>
            <span className="update-asset-chip">
              {assetKindLabel(asset.kind)}
              {(asset.size ?? 0) > 0 ? ` · ${formatBytes(asset.size)}` : ''}
            </span>
            <span className="update-prompt-asset-name">{asset.name}</span>
          </div>
        )}

        <div
          className="update-prompt-notes update-notes-scroll"
          data-testid="update-prompt-notes"
        >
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

        {started && (
          <p className="update-install-status update-install-done" role="status" data-testid="update-started">
            {asset?.kind === 'installer'
              ? '安装程序已启动，请按提示完成安装。'
              : '正在重启并应用更新…'}
          </p>
        )}

        {store.installPhase === 'error' && (
          <div className="update-prompt-error" role="alert" data-testid="update-install-error">
            {store.installError || '更新失败'}
          </div>
        )}

        <div className="update-prompt-actions">
          <button
            type="button"
            className="close-dialog-button update-prompt-secondary"
            data-testid="update-prompt-later"
            disabled={busy}
            onClick={() => dismiss()}
          >
            稍后
          </button>
          <button
            type="button"
            className="close-dialog-button update-prompt-secondary"
            data-testid="update-prompt-release"
            onClick={() => void openRelease()}
          >
            打开发布页
          </button>
          {!started && (
            <button
              type="button"
              className="close-dialog-button update-prompt-primary"
              data-testid="update-prompt-install"
              disabled={busy}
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
        </div>
      </div>
    </div>
  );
}
