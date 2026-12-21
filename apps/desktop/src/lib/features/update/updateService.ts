/**
 * Desktop updater service: wraps the Rust `update_*` commands, tracks the
 * shared check/download/install state for the settings page and the prompt,
 * and remembers the dismissed version + last check time in localStorage.
 */
import { listen } from '@tauri-apps/api/event';
import { commands } from '../../ipc/bindings';
import type {
  AppError,
  DownloadedUpdateDto,
  UpdateInfoDto_Serialize,
} from '../../ipc/bindings';
import { ExternalStore } from '../../stores/externalStore';
import {
  UPDATE_RELEASES_URL,
  describeUpdateError,
  isTauriRuntime,
  progressPercent,
  readDismissedVersion,
  readLastCheckedAt,
  shouldAutoPrompt,
  writeDismissedVersion,
  writeLastCheckedAt,
  type UpdateCheckPhase,
  type UpdateInstallPhase,
  type UpdateProgress,
  type UpdateStorage,
} from './updateModel';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function errorText(error: AppError): string {
  return error.detail ? `${error.message}（${error.detail}）` : error.message;
}

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') throw new Error(errorText(envelope.error));
  return envelope.data;
}

/** Payload of the `update:progress` event (plain JSON object). */
export interface UpdateProgressPayload {
  downloaded: number;
  total: number | null;
  percent: number | null;
}

/** Injectable updater backend (real Tauri commands by default). */
export interface UpdateApi {
  check(): Promise<UpdateInfoDto_Serialize>;
  download(url: string, assetName: string): Promise<DownloadedUpdateDto>;
  install(path: string, kind: string): Promise<void>;
  openRelease(url: string): Promise<void>;
  listenProgress(handler: (progress: UpdateProgressPayload) => void): Promise<() => void>;
}

export function createUpdateApi(bindings = commands): UpdateApi {
  return {
    check: async () => unwrap(await bindings.updateCheck()),
    download: async (url, assetName) => unwrap(await bindings.updateDownload(url, assetName)),
    install: async (path, kind) => {
      unwrap(await bindings.updateInstall(path, kind));
    },
    openRelease: async (url) => {
      unwrap(await bindings.openBrowserUrl(url));
    },
    listenProgress: async (handler) =>
      listen<UpdateProgressPayload>('update:progress', (event) => handler(event.payload)),
  };
}

/** The real backend, shared by the shell and settings. */
export const updateApi: UpdateApi = createUpdateApi();

const releasesPage = UPDATE_RELEASES_URL;

function safeReleaseUrl(url: string | null | undefined): string {
  const value = String(url ?? '').trim();
  if (/^https:\/\/(www\.)?github\.com\//i.test(value)) return value;
  return releasesPage;
}

export interface UpdateStoreOptions {
  api?: UpdateApi;
  storage?: UpdateStorage | null;
  /** Injectable clock returning epoch milliseconds. */
  now?: () => number;
}

/**
 * Shared reactive update state. Both the startup prompt and the settings
 * "更新" tab read from one instance so progress and results stay in sync.
 */
export class UpdateStore extends ExternalStore {
  phase: UpdateCheckPhase = 'idle';
  info: UpdateInfoDto_Serialize | null = null;
  error = '';
  /** Last successful check time (epoch ms, persisted). */
  lastCheckedAt: number | null = null;
  promptOpen = false;
  installPhase: UpdateInstallPhase = 'idle';
  progress: UpdateProgress | null = null;
  downloaded: DownloadedUpdateDto | null = null;
  installError = '';

  #api: UpdateApi;
  #storage: UpdateStorage | null;
  #now: () => number;
  #checking: Promise<UpdateInfoDto_Serialize | null> | null = null;
  #installRun = 0;

  constructor(options: UpdateStoreOptions = {}) {
    super();
    this.#api = options.api ?? updateApi;
    this.#storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.#now = options.now ?? (() => Date.now());
    this.observe([
      'phase',
      'info',
      'error',
      'lastCheckedAt',
      'promptOpen',
      'installPhase',
      'progress',
      'downloaded',
      'installError',
    ]);
    this.lastCheckedAt = readLastCheckedAt(this.#storage);
  }

  /**
   * Check GitHub for the latest release. Concurrent calls share one request.
   * `manual` checks always show the prompt when an update exists, even if the
   * user previously dismissed that version.
   */
  check(options: { manual?: boolean } = {}): Promise<UpdateInfoDto_Serialize | null> {
    if (this.#checking) return this.#checking;
    const run = (async (): Promise<UpdateInfoDto_Serialize | null> => {
      this.phase = 'checking';
      this.error = '';
      try {
        const info = await this.#api.check();
        const nowMs = this.#now();
        const rawChecked = info.checked_at;
        const checkedMs =
          typeof rawChecked === 'number' && Number.isFinite(rawChecked) && rawChecked > 0
            ? Math.round(rawChecked * 1000)
            : nowMs;
        this.info = info;
        this.lastCheckedAt = checkedMs;
        writeLastCheckedAt(checkedMs, this.#storage);
        this.phase = info.has_update ? 'available' : 'latest';
        if (info.has_update) {
          const dismissed = readDismissedVersion(this.#storage);
          if (options.manual || shouldAutoPrompt(info, dismissed)) {
            this.promptOpen = true;
          }
        } else {
          this.promptOpen = false;
        }
        return info;
      } catch (reason) {
        this.error = describeUpdateError(reason);
        this.phase = 'error';
        return null;
      } finally {
        this.#checking = null;
      }
    })();
    this.#checking = run;
    return run;
  }

  /** Hide the prompt and remember this version so auto checks stay quiet. */
  dismissPrompt(): void {
    this.promptOpen = false;
    if (this.info?.has_update) {
      writeDismissedVersion(this.info.latest_version, this.#storage);
    }
  }

  /** Re-show the prompt for a known update (e.g. from the settings page). */
  openPrompt(): void {
    if (this.info?.has_update) this.promptOpen = true;
  }

  /** Open the GitHub release page in the system browser. */
  async openReleasePage(): Promise<void> {
    const url = safeReleaseUrl(this.info?.release_url);
    await this.#api.openRelease(url);
  }

  /**
   * Download the selected asset and start the installer / portable swap.
   * Progress events update `progress` while the download runs.
   */
  async startInstall(): Promise<boolean> {
    const info = this.info;
    if (!info?.has_update) return false;
    if (this.installPhase === 'downloading' || this.installPhase === 'installing') return false;
    if (this.installPhase === 'started') return true;
    const asset = info.asset;
    if (!asset || !asset.url) {
      this.installPhase = 'error';
      this.installError = '当前发布版本没有可下载的更新文件，请打开发布页手动下载。';
      return false;
    }
    const run = ++this.#installRun;
    this.installPhase = 'downloading';
    this.installError = '';
    this.downloaded = null;
    const assetSize = typeof asset.size === 'number' && Number.isFinite(asset.size) ? asset.size : 0;
    const hintTotal = assetSize > 0 ? assetSize : null;
    this.progress = { downloaded: 0, total: hintTotal, percent: hintTotal ? 0 : null };
    let stopProgress: (() => void) | null = null;
    try {
      try {
        stopProgress = await this.#api.listenProgress((payload) => {
          if (run !== this.#installRun) return;
          const total =
            payload.total != null && payload.total > 0 ? payload.total : hintTotal;
          const percent =
            payload.percent != null
              ? Math.max(0, Math.min(100, Math.round(payload.percent)))
              : progressPercent(payload.downloaded, total);
          this.progress = { downloaded: payload.downloaded, total, percent };
        });
      } catch {
        // Missing event bridge: the final state still updates after download.
        stopProgress = null;
      }
      const downloaded = await this.#api.download(asset.url, asset.name);
      if (run !== this.#installRun) return false;
      const downloadedSize =
        typeof downloaded.size === 'number' && Number.isFinite(downloaded.size)
          ? downloaded.size
          : (this.progress?.downloaded ?? 0);
      this.downloaded = downloaded;
      this.progress = { downloaded: downloadedSize, total: downloadedSize, percent: 100 };
      this.installPhase = 'installing';
      await this.#api.install(downloaded.path, asset.kind);
      if (run !== this.#installRun) return false;
      this.installPhase = 'started';
      return true;
    } catch (reason) {
      if (run !== this.#installRun) return false;
      this.installError = describeUpdateError(reason);
      this.installPhase = 'error';
      return false;
    } finally {
      stopProgress?.();
    }
  }

  /** True while a download or install is in flight. */
  get busy(): boolean {
    return this.installPhase === 'downloading' || this.installPhase === 'installing';
  }
}

function defaultStorage(): UpdateStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Shared default store used when no store is injected (e.g. browser previews). */
export const sharedUpdateStore = new UpdateStore();

/** Whether the current runtime can talk to the desktop updater commands. */
export function updaterAvailable(): boolean {
  return isTauriRuntime();
}
