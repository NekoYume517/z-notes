/**
 * Typed backend seam for the settings page (N71).
 *
 * The generated bindings already encode the wire shape; this module unwraps
 * the `{ status }` envelope and names the operations the page needs, so tests
 * (and storybook-style renders) can pass a fake instead of a WebView.
 */
import { commands } from '../../ipc/bindings';
import type {
  AccountInfoDto_Serialize,
  AppError,
  AppInfoDto_Serialize,
  AttachmentUsageDto,
  DeviceDto_Serialize,
  RevokeAllDto,
  RevokeDeviceDto,
} from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

export interface SettingsApi {
  accountInfo(): Promise<AccountInfoDto_Serialize>;
  login(serverUrl: string, email: string, password: string): Promise<AccountInfoDto_Serialize>;
  logout(): Promise<AccountInfoDto_Serialize>;
  listDevices(): Promise<DeviceDto_Serialize[]>;
  revokeDevice(deviceId: string): Promise<RevokeDeviceDto>;
  revokeAllDevices(): Promise<RevokeAllDto>;
  attachmentUsage(dbPath: string): Promise<AttachmentUsageDto>;
  appInfo(): Promise<AppInfoDto_Serialize>;
  /**
   * Open `path` in the OS file manager. Reuses the app's vault-checked
   * `open_external` command (N71 rework); no dedicated command exists.
   */
  openVaultFolder(path: string): Promise<void>;
}

export function settingsErrorText(error: Pick<AppError, 'message' | 'detail'>): string {
  return error.detail ? error.message + '（' + error.detail + '）' : error.message;
}

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(settingsErrorText(envelope.error));
  }
  return envelope.data;
}

/** Errors surfaced from the Rust layer are already user-readable. */
export function describeSettingsError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function createSettingsApi(bindings = commands): SettingsApi {
  return {
    accountInfo: () => bindings.accountInfo(),
    login: async (serverUrl, email, password) =>
      unwrap(await bindings.accountLogin(serverUrl, email, password)),
    logout: async () => unwrap(await bindings.accountLogout()),
    listDevices: async () => unwrap(await bindings.listDevices()).devices,
    revokeDevice: async (deviceId) => unwrap(await bindings.revokeDevice(deviceId)),
    revokeAllDevices: async () => unwrap(await bindings.revokeAllDevices()),
    attachmentUsage: async (dbPath) => unwrap(await bindings.attachmentUsage(dbPath)),
    appInfo: () => bindings.appInfo(),
    openVaultFolder: async (path) => {
      unwrap(await bindings.openExternal(path));
    },
  };
}

/** The real backend, shared by the page and the shell. */
export const settingsApi: SettingsApi = createSettingsApi();
