/**
 * Browser transport for the Z-Notes server administration endpoints and the
 * first-deployment setup wizard.
 *
 * Every admin call sends the account access token as a bearer header, rotates
 * the session once (single-flight) on a 401 and maps failures to the shared
 * `{ code, message, detail }` shape. The normalizers below are deliberately
 * tolerant: the server responses may nest counters (`totals`, `online`,
 * `attachments`, `ai`) and may use snake_case or camelCase, so missing or
 * differently-named fields degrade to zero/empty rather than crashing a page.
 */

import {
  browserDeviceId,
  clearSession,
  isTransientAuthError,
  loadSession,
  originOf,
  refreshSessionSingleFlight,
  saveSession,
  type FetchLike,
  type Session,
} from './auth';
import type { CommandError } from './rpc';

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export interface AdminError extends CommandError {
  status?: number;
}

function errorOf(code: string, message: string, status?: number): AdminError {
  return { code, message, detail: null, status };
}

function isAdminError(value: unknown): value is AdminError {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as AdminError).code === 'string' &&
    typeof (value as AdminError).message === 'string'
  );
}

/** Human readable message for any thrown admin/setup error. */
export function adminErrorMessage(cause: unknown, fallback = '操作失败，请稍后重试'): string {
  if (cause instanceof Error && cause.message) return cause.message;
  if (isAdminError(cause) && cause.message) return cause.message;
  if (cause && typeof cause === 'object' && 'message' in cause) {
    const message = (cause as { message: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return fallback;
}

const FORBIDDEN_CODES = new Set([
  'forbidden',
  'forbidden_role',
  'admin_required',
  'not_admin',
  'permission_denied',
  'insufficient_role',
]);

/** True when the server refused the call because the account is not an admin. */
export function isForbiddenError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  const value = cause as { status?: unknown; code?: unknown };
  if (value.status === 403) return true;
  return typeof value.code === 'string' && FORBIDDEN_CODES.has(value.code.toLowerCase());
}

export function isSessionError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  const value = cause as { status?: unknown; code?: unknown };
  if (value.status === 401) return true;
  return typeof value.code === 'string' && value.code === 'UNAUTHORIZED';
}

/* -------------------------------------------------------------------------- */
/* Tolerant value readers                                                     */
/* -------------------------------------------------------------------------- */

type Rec = Record<string, unknown>;

function asRecord(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return [];
}

function pick(rec: Rec, keys: string[]): unknown {
  for (const key of keys) {
    const value = rec[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function toBool(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(lowered)) return true;
    if (['false', '0', 'no', 'off', ''].includes(lowered)) return false;
  }
  return fallback;
}

function toStr(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function firstNum(records: Rec[], keys: string[]): number | null {
  for (const rec of records) {
    const value = pick(rec, keys);
    if (value !== undefined && value !== null && value !== '') {
      const parsed = toNumber(value);
      if (parsed !== 0) return parsed;
      if (value === 0 || value === '0') return 0;
    }
  }
  return null;
}

function numOr(records: Rec[], keys: string[], fallback = 0): number {
  return firstNum(records, keys) ?? fallback;
}

/** Unix seconds or milliseconds (number or ISO/date string) → milliseconds. */
export function toMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return 0;
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) return toMs(Number(trimmed));
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/* -------------------------------------------------------------------------- */
/* Public shapes                                                              */
/* -------------------------------------------------------------------------- */

export type AdminRange = '24h' | '7d';

export type RegistrationMode = 'open' | 'email' | 'invite';

export interface SmtpConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  from: string;
  /** true = implicit TLS (SSL/TLS on port 465); false = STARTTLS. */
  secure: boolean;
}

export const DEFAULT_SMTP: SmtpConfig = {
  host: '',
  port: 587,
  username: '',
  password: '',
  from: '',
  secure: false,
};

export interface RegistrationSettings {
  mode: RegistrationMode;
  smtp: SmtpConfig;
}

export interface OverviewPoint {
  label: string;
  timestamp: number;
  uploadBytes: number;
  downloadBytes: number;
  syncCount: number;
  words: number;
  notes: number;
  cpuPercent: number;
  memoryBytes: number;
}

export interface AdminOverview {
  range: AdminRange;
  todayWords: number;
  todayNotesUpdated: number;
  totalWords: number;
  totalNotes: number;
  totalUsers: number;
  syncCount: number;
  uploadBytes: number;
  downloadBytes: number;
  onlineUsers: number;
  onlineDevices: number;
  attachmentCount: number;
  attachmentBytes: number;
  dedupeSavedBytes: number;
  aiCalls: number;
  aiTokens: number;
  aiPromptTokens: number;
  aiCompletionTokens: number;
  cpuPercent: number;
  memoryBytes: number;
  processMemoryBytes: number;
  points: OverviewPoint[];
}

export type UserRole = 'admin' | 'user';

export interface AdminUser {
  id: string;
  email: string;
  role: UserRole;
  isAdmin: boolean;
  disabled: boolean;
  createdAt: number;
  lastActiveAt: number;
  sessionCount: number;
  deviceCount: number;
  noteCount: number;
}

export interface AdminInvite {
  code: string;
  createdAt: number;
  expiresAt: number | null;
  maxUses: number | null;
  uses: number;
  revoked: boolean;
  note: string;
  createdBy: string;
}

export interface UnreferencedAttachment {
  id: string;
  userId: string;
  filename: string;
  size: number;
  noteUid: string;
  unreferencedSince: number;
  expiresAt: number;
  remainingSeconds: number;
  referenced: boolean;
}

export interface AttachmentsReport {
  items: UnreferencedAttachment[];
  totalCount: number;
  totalBytes: number;
  blobCount: number;
  blobBytes: number;
  dedupeSavedBytes: number;
  unreferencedCount: number;
  unreferencedBytes: number;
  retentionDays: number;
  fetchedAt: number;
}

export interface CleanupResult {
  removedAttachments: number;
  removedBlobs: number;
  freedBytes: number;
}

export interface SystemPoint {
  timestamp: number;
  cpuPercent: number;
  memoryBytes: number;
  processMemoryBytes: number;
}

export interface SystemInfo {
  cpuPercent: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  processMemoryBytes: number;
  uptimeSeconds: number;
  dbSizeBytes: number;
  diskFreeBytes: number;
  diskTotalBytes: number;
  version: string;
  os: string;
  hostname: string;
  cpuCores: number;
  activeConnections: number;
  points: SystemPoint[];
  fetchedAt: number;
}

export interface AdminActivityEvent {
  id: string;
  createdAt: number;
  actor: string;
  action: string;
  detail: string;
  target: string;
  ip: string;
  level: string;
}

/** The server's `/api/admin/settings` view (registration mode + SMTP). */
export interface AdminSettings {
  mode: RegistrationMode;
  smtp: SmtpConfig;
  smtpConfigured: boolean;
  setupCompleted: boolean;
}

export interface AdminSettingsUpdate {
  mode?: RegistrationMode;
  smtp?: SmtpConfig;
}

export type SystemSettings = Record<string, unknown>;

export interface SetupStatus {
  needsSetup: boolean;
  /** false when the server does not expose the setup endpoints at all. */
  supported: boolean;
}

export interface SetupCompleteInput {
  email: string;
  password: string;
  mode: RegistrationMode;
  smtp: SmtpConfig;
}

export interface AdminApi {
  overview(range?: AdminRange): Promise<AdminOverview>;
  system(): Promise<SystemInfo>;
  users(): Promise<AdminUser[]>;
  updateUser(
    id: string,
    patch: { role?: UserRole; disabled?: boolean },
  ): Promise<void>;
  resetUserPassword(id: string, password: string): Promise<{ password: string }>;
  deleteUser(id: string): Promise<void>;
  invites(): Promise<AdminInvite[]>;
  createInvite(input: {
    expiresInSeconds?: number | null;
    maxUses?: number | null;
    note?: string;
  }): Promise<AdminInvite>;
  revokeInvite(code: string): Promise<void>;
  registration(): Promise<RegistrationSettings>;
  saveRegistration(settings: RegistrationSettings): Promise<RegistrationSettings>;
  settings(): Promise<AdminSettings>;
  saveSettings(update: AdminSettingsUpdate): Promise<AdminSettings>;
  testSmtp(to: string, smtp?: SmtpConfig): Promise<{ ok: boolean; message: string }>;
  attachments(): Promise<AttachmentsReport>;
  cleanupAttachments(force?: boolean): Promise<CleanupResult>;
  activity(limit?: number): Promise<AdminActivityEvent[]>;
  /** Lightweight role probe used by the workspace's admin entry button. */
  checkAccess(): Promise<boolean>;
}

export interface SetupApi {
  status(): Promise<SetupStatus>;
  complete(input: SetupCompleteInput): Promise<void>;
  testSmtp(to: string, smtp: SmtpConfig): Promise<{ ok: boolean; message: string }>;
}

/* -------------------------------------------------------------------------- */
/* Normalizers                                                                */
/* -------------------------------------------------------------------------- */

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Short axis label for one series bucket. */
export function pointLabel(raw: unknown, timeMs: number, range: AdminRange): string {
  const text = toStr(raw).trim();
  const looksLikeTime =
    timeMs > 0 && (!text || /^\d{4}-\d{2}-\d{2}/.test(text) || /^\d{10,13}$/.test(text));
  if (looksLikeTime) {
    const date = new Date(timeMs);
    if (!Number.isNaN(date.getTime())) {
      if (range === '24h') return `${pad2(date.getHours())}:00`;
      return `${date.getMonth() + 1}/${date.getDate()}`;
    }
  }
  if (text) return text.length > 12 ? text.slice(0, 12) : text;
  return '';
}

export function normalizeOverview(raw: unknown, range: AdminRange): AdminOverview {
  const root = asRecord(raw);
  const totals = asRecord(pick(root, ['totals', 'summary', 'stats', 'overview', 'range_totals']));
  const online = asRecord(pick(root, ['online', 'presence', 'realtime']));
  const attachments = asRecord(pick(root, ['attachments', 'attachment', 'storage']));
  const ai = asRecord(pick(root, ['ai', 'ai_usage', 'aiUsage']));
  const memory = asRecord(pick(root, ['memory', 'ram']));
  const sources = [totals, root];

  const rawPoints = pick(root, [
    'series',
    'timeseries',
    'time_series',
    'points',
    'buckets',
    'history',
    'hourly',
    'daily',
    'chart',
  ]);
  let pointRows = asArray(rawPoints);
  if (pointRows.length === 0) {
    const nested = pick(totals, ['series', 'timeseries', 'points', 'buckets']);
    pointRows = asArray(nested);
  }
  const points: OverviewPoint[] = pointRows.map((row, index) => {
    const rec = asRecord(row);
    const bucketRaw = pick(rec, ['bucket', 'hour', 'day', 'date', 'time', 'timestamp', 't', 'at']);
    const timestamp = toMs(bucketRaw);
    const explicitLabel = toStr(pick(rec, ['label', 'name']));
    return {
      label:
        explicitLabel ||
        pointLabel(bucketRaw, timestamp, range) ||
        String(index + 1),
      timestamp,
      uploadBytes: numOr([rec], ['upload_bytes', 'uploadBytes', 'upload', 'bytes_upload', 'up']),
      downloadBytes: numOr(
        [rec],
        ['download_bytes', 'downloadBytes', 'download', 'bytes_download', 'down'],
      ),
      syncCount: numOr([rec], ['sync_count', 'syncCount', 'syncs', 'sync', 'sync_ops', 'syncOps']),
      words: numOr([rec], ['words', 'words_added', 'wordsAdded', 'word_count', 'daily_words']),
      notes: numOr([rec], ['notes', 'notes_created', 'notesCreated', 'note_count', 'new_notes']),
      cpuPercent: numOr([rec], ['cpu_percent', 'cpuPercent', 'cpu']),
      memoryBytes: numOr([rec], ['memory_bytes', 'memoryBytes', 'process_memory_bytes', 'ram']),
    };
  });

  const sum = (get: (point: OverviewPoint) => number): number =>
    points.reduce((total, point) => total + get(point), 0);

  const explicitTodayWords = firstNum(sources, [
    'today_words',
    'todayWords',
    'words_today',
    'daily_words',
  ]);
  const todayWords =
    explicitTodayWords ??
    (range === '24h' ? sum(point => point.words) : (points[points.length - 1]?.words ?? 0));

  const uploadExplicit = firstNum(sources, [
    'upload_bytes',
    'uploadBytes',
    'bytes_uploaded',
    'bytes_upload',
    'uploaded_bytes',
  ]);
  const downloadExplicit = firstNum(sources, [
    'download_bytes',
    'downloadBytes',
    'bytes_downloaded',
    'bytes_download',
    'downloaded_bytes',
  ]);
  const syncExplicit = firstNum(sources, [
    'sync_count',
    'syncCount',
    'syncs',
    'sync_total',
    'sync_ops',
    'syncOps',
  ]);

  const totalNotes = numOr(
    sources,
    ['total_notes', 'totalNotes', 'notes_count', 'notes_total', 'note_count', 'notes'],
  );
  const totalUsers = numOr(sources, ['total_users', 'totalUsers', 'users_count', 'users_total', 'users']);
  const attachmentCount = numOr(
    [attachments, root],
    ['total_attachments', 'count', 'total_count', 'totalCount', 'attachment_count', 'attachmentCount', 'files'],
  );
  const attachmentBytes = numOr(
    [attachments, root],
    [
      'attachment_storage_bytes',
      'attachment_bytes',
      'bytes',
      'total_bytes',
      'totalBytes',
      'attachmentBytes',
      'used_bytes',
      'size',
    ],
  );
  const dedupeSavedBytes = numOr(
    [attachments, root],
    [
      'attachment_dedupe_savings_bytes',
      'dedupe_savings_bytes',
      'dedupe_saved_bytes',
      'dedupeSavedBytes',
      'deduplicated_bytes',
      'saved_bytes',
      'savedBytes',
      'dedupe_bytes',
      'savings_bytes',
    ],
  );

  return {
    range,
    todayWords,
    todayNotesUpdated: numOr(sources, [
      'today_notes_updated',
      'todayNotesUpdated',
      'today_notes',
      'notes_today',
    ]),
    totalWords: numOr(sources, ['total_words', 'totalWords', 'words_total', 'word_count']),
    totalNotes,
    totalUsers,
    syncCount: syncExplicit ?? sum(point => point.syncCount),
    uploadBytes: uploadExplicit ?? sum(point => point.uploadBytes),
    downloadBytes: downloadExplicit ?? sum(point => point.downloadBytes),
    onlineUsers: numOr([online, root], [
      'online_users',
      'onlineUsers',
      'users',
      'active_users_today',
      'activeUsersToday',
      'user_count',
      'count',
    ]),
    onlineDevices: numOr([online, root], [
      'online_devices',
      'onlineDevices',
      'devices',
      'active_devices',
      'activeDevices',
      'online_sessions',
      'onlineSessions',
      'device_count',
      'connections',
      'sockets',
    ]),
    attachmentCount,
    attachmentBytes,
    dedupeSavedBytes,
    aiCalls: numOr([ai, root], ['total_ai_calls', 'totalAiCalls', 'calls', 'requests', 'count', 'ai_calls', 'aiCalls']),
    aiTokens: numOr([ai, root], ['total_ai_tokens', 'totalAiTokens', 'tokens', 'total_tokens', 'totalTokens', 'ai_tokens', 'aiTokens']),
    aiPromptTokens: numOr([ai, root], [
      'total_ai_prompt_tokens',
      'totalAiPromptTokens',
      'prompt_tokens',
      'promptTokens',
      'input_tokens',
      'inputTokens',
    ]),
    aiCompletionTokens: numOr(
      [ai, root],
      [
        'total_ai_completion_tokens',
        'totalAiCompletionTokens',
        'completion_tokens',
        'completionTokens',
        'output_tokens',
        'outputTokens',
      ],
    ),
    cpuPercent: numOr([root, totals], ['cpu_percent', 'cpuPercent', 'cpu']),
    memoryBytes: numOr([root, totals, memory], [
      'process_memory_bytes',
      'processMemoryBytes',
      'memory_bytes',
      'memoryBytes',
      'used_bytes',
      'rss',
    ]),
    processMemoryBytes: numOr([root, memory], [
      'process_memory_bytes',
      'processMemoryBytes',
      'process_bytes',
      'rss_bytes',
    ]),
    points,
  };
}

export function normalizeUsers(raw: unknown): AdminUser[] {
  const root = asRecord(raw);
  const rows = Array.isArray(raw)
    ? raw
    : asArray(pick(root, ['users', 'items', 'list', 'data']));
  return rows.map((row, index) => {
    const rec = asRecord(row);
    const id = toStr(pick(rec, ['id', 'user_id', 'userId', 'uid'])) || `user-${index + 1}`;
    const roleRaw = toStr(pick(rec, ['role'])).toLowerCase();
    const adminFlag = pick(rec, ['is_admin', 'isAdmin', 'admin']);
    const isAdmin =
      roleRaw === 'admin' ||
      roleRaw === 'administrator' ||
      (adminFlag !== undefined ? toBool(adminFlag) : false);
    let disabled: boolean;
    const disabledRaw = pick(rec, ['disabled', 'is_disabled', 'isDisabled', 'banned']);
    if (disabledRaw !== undefined) {
      disabled = toBool(disabledRaw);
    } else {
      const activeRaw = pick(rec, ['active', 'enabled', 'is_active', 'isActive']);
      if (activeRaw !== undefined) disabled = !toBool(activeRaw, true);
      else disabled = ['disabled', 'banned', 'suspended'].includes(toStr(pick(rec, ['status'])));
    }
    const count = (value: unknown): number => {
      if (Array.isArray(value)) return value.length;
      return toNumber(value);
    };
    return {
      id,
      email: toStr(pick(rec, ['email', 'username', 'name'])) || id,
      role: isAdmin ? 'admin' : 'user',
      isAdmin,
      disabled,
      createdAt: toMs(pick(rec, ['created_at', 'createdAt', 'created'])),
      lastActiveAt: toMs(
        pick(rec, ['last_active_at', 'lastActiveAt', 'last_seen_at', 'last_login_at', 'lastActive']),
      ),
      sessionCount: count(
        pick(rec, ['session_count', 'sessionCount', 'active_sessions', 'sessions_count', 'sessions']),
      ),
      deviceCount: count(pick(rec, ['device_count', 'deviceCount', 'devices_count', 'devices'])),
      noteCount: count(pick(rec, ['note_count', 'noteCount', 'notes_count', 'notes'])),
    };
  });
}

export function normalizeInvites(raw: unknown): AdminInvite[] {
  const root = asRecord(raw);
  const rows = Array.isArray(raw)
    ? raw
    : asArray(pick(root, ['invites', 'items', 'codes', 'list', 'data']));
  return rows.flatMap((row, index) => {
    const rec = asRecord(row);
    const code = toStr(pick(rec, ['code', 'invite_code', 'inviteCode', 'token']));
    if (!code && row === null) return [];
    const expiresRaw = pick(rec, ['expires_at', 'expiresAt', 'expiry']);
    const expiresAt = expiresRaw === null || expiresRaw === undefined ? null : toMs(expiresRaw) || null;
    const maxRaw = pick(rec, ['max_uses', 'maxUses', 'limit']);
    const maxNumber = maxRaw === null || maxRaw === undefined ? 0 : toNumber(maxRaw);
    const maxUses = maxNumber > 0 ? maxNumber : null;
    return [
      {
        code: code || `invite-${index + 1}`,
        createdAt: toMs(pick(rec, ['created_at', 'createdAt', 'created'])),
        expiresAt,
        maxUses,
        uses: toNumber(pick(rec, ['uses', 'used_count', 'usedCount', 'used', 'redemptions'])),
        revoked: toBool(pick(rec, ['revoked', 'is_revoked', 'disabled'])),
        note: toStr(pick(rec, ['note', 'label', 'memo', 'remark'])),
        createdBy: toStr(pick(rec, ['created_by', 'createdBy', 'creator'])),
      },
    ];
  });
}

export function normalizeRegistrationMode(value: unknown): RegistrationMode {
  const raw = toStr(value).trim().toLowerCase();
  if (['email', 'email_verification', 'email_code', 'email_verify', 'verify_email', 'mail', 'smtp'].includes(raw)) {
    return 'email';
  }
  if (['invite', 'invite_only', 'invitation', 'invite_code', 'code', 'invite_code_only', 'closed'].includes(raw)) {
    return 'invite';
  }
  return 'open';
}

export function normalizeSmtp(raw: unknown): SmtpConfig {
  const rec = asRecord(raw);
  const port = toNumber(pick(rec, ['port', 'smtp_port', 'smtpPort']));
  const secureRaw = pick(rec, ['secure', 'ssl', 'tls']);
  const starttlsRaw = pick(rec, ['starttls', 'start_tls']);
  let secure = secureRaw !== undefined ? toBool(secureRaw) : false;
  if (secureRaw === undefined && starttlsRaw !== undefined) secure = !toBool(starttlsRaw, true);
  return {
    host: toStr(pick(rec, ['host', 'server', 'smtp_host', 'smtpHost'])),
    port: port > 0 && port <= 65535 ? Math.round(port) : 587,
    username: toStr(pick(rec, ['username', 'user', 'smtp_username', 'smtpUsername'])),
    password: toStr(pick(rec, ['password', 'pass', 'smtp_password', 'smtpPassword'])),
    from: toStr(pick(rec, ['from', 'from_address', 'fromAddress', 'sender', 'smtp_from', 'smtpFrom'])),
    secure,
  };
}

export function normalizeRegistrationSettings(raw: unknown): RegistrationSettings {
  const root = asRecord(raw);
  const reg = asRecord(pick(root, ['registration', 'registration_settings', 'registrationSettings']));
  const mode = normalizeRegistrationMode(
    pick(reg, ['mode', 'registration_mode', 'registrationMode', 'policy']) ??
      pick(root, ['mode', 'registration_mode', 'registrationMode', 'policy']),
  );
  const smtpRaw = pick(root, ['smtp', 'mail', 'email_settings', 'smtp_settings']) ??
    pick(reg, ['smtp', 'mail']);
  const smtpRecord = smtpRaw !== undefined ? asRecord(smtpRaw) : root;
  return { mode, smtp: normalizeSmtp(smtpRecord) };
}

export function normalizeAdminSettings(raw: unknown): AdminSettings {
  const root = asRecord(raw);
  const settings = normalizeRegistrationSettings(root);
  const configuredRaw = pick(root, ['smtp_configured', 'smtpConfigured']);
  const configuredInSmtp = toBool(pick(asRecord(root.smtp), ['configured']));
  return {
    mode: settings.mode,
    smtp: settings.smtp,
    smtpConfigured:
      configuredRaw !== undefined ? toBool(configuredRaw) : configuredInSmtp || Boolean(settings.smtp.host.trim()),
    setupCompleted: toBool(pick(root, ['setup_completed', 'setupCompleted', 'setup'])),
  };
}

export function normalizeAttachments(raw: unknown, nowMs: number = Date.now()): AttachmentsReport {
  const root = asRecord(raw);
  const summary = asRecord(pick(root, ['summary', 'stats', 'totals']));
  const sources = [summary, root];
  const retentionDays = firstNum(sources, [
    'retention_days',
    'retentionDays',
    'grace_days',
    'graceDays',
  ]) ?? 30;
  const retentionSeconds =
    firstNum(sources, ['retention_seconds', 'retentionSeconds', 'grace_seconds']) ??
    retentionDays * 86400;
  const rows = Array.isArray(raw)
    ? raw
    : [
        ...asArray(pick(root, ['unreferenced', 'items', 'attachments', 'files', 'list', 'data'])),
        ...asArray(pick(root, ['blobs', 'orphan_blobs', 'orphanBlobs'])),
      ];
  const items: UnreferencedAttachment[] = rows.map((row, index) => {
    const rec = asRecord(row);
    const unreferencedSince = toMs(
      pick(rec, ['unreferenced_since', 'unreferencedSince', 'last_referenced_at', 'lastReferencedAt', 'orphaned_at']),
    );
    const expiresExplicit = toMs(pick(rec, ['expires_at', 'expiresAt', 'delete_at', 'purge_at']));
    const remainingExplicit = pick(rec, ['remaining_seconds', 'remainingSeconds', 'ttl_seconds']);
    let expiresAt = expiresExplicit;
    if (!expiresAt && unreferencedSince > 0) expiresAt = unreferencedSince + retentionSeconds * 1000;
    if (!expiresAt && remainingExplicit !== undefined) {
      expiresAt = nowMs + toNumber(remainingExplicit) * 1000;
    }
    const referencedRaw = pick(rec, ['referenced', 'in_use', 'live']);
    const kind = toStr(pick(rec, ['kind', 'type']));
    const hash = toStr(pick(rec, ['hash', 'blob_hash', 'blobHash']));
    const explicitName = toStr(pick(rec, ['filename', 'name', 'file_name', 'fileName', 'path']));
    const isBlob = kind === 'blob' || (!explicitName && !!hash && !toStr(pick(rec, ['user_id', 'userId'])));
    return {
      id:
        toStr(pick(rec, ['id', 'attachment_id', 'attachmentId', 'blob_hash', 'blobHash', 'hash'])) ||
        `${explicitName || 'attachment'}-${index}`,
      userId: toStr(pick(rec, ['email', 'user_id', 'userId', 'owner_id', 'owner'])),
      filename:
        explicitName ||
        (hash ? `未引用存储 · ${hash.slice(0, 8)}…` : isBlob ? '未引用存储' : '未命名文件'),
      size: toNumber(pick(rec, ['size', 'bytes', 'size_bytes', 'sizeBytes'])),
      noteUid: toStr(pick(rec, ['note_uid', 'noteUid', 'note_id', 'note'])),
      unreferencedSince,
      expiresAt,
      remainingSeconds:
        remainingExplicit !== undefined
          ? toNumber(remainingExplicit)
          : expiresAt
            ? Math.max(0, Math.round((expiresAt - nowMs) / 1000))
            : 0,
      referenced: referencedRaw !== undefined ? toBool(referencedRaw) : false,
    };
  });
  const unreferenced = items.filter(item => !item.referenced);
  const unreferencedCount = firstNum(sources, [
    'unreferenced_count',
    'unreferencedCount',
    'unreferenced_attachments',
    'orphan_count',
  ]) ?? unreferenced.length;
  const unreferencedBytes = firstNum(sources, [
    'unreferenced_bytes',
    'unreferencedBytes',
    'orphan_bytes',
  ]) ?? unreferenced.reduce((total, item) => total + item.size, 0);
  return {
    items: unreferenced,
    totalCount: numOr(sources, [
      'total_count',
      'totalCount',
      'total_attachments',
      'attachment_count',
      'attachmentCount',
      'count',
      'files',
    ]),
    totalBytes: numOr(sources, ['total_bytes', 'totalBytes', 'attachment_bytes', 'attachmentBytes', 'bytes']),
    blobCount: numOr(sources, ['blob_count', 'blobCount', 'blobs', 'unique_count', 'uniqueCount']),
    blobBytes: numOr(sources, ['blob_bytes', 'blobBytes', 'unique_bytes', 'uniqueBytes']),
    dedupeSavedBytes: numOr(sources, [
      'dedupe_saved_bytes',
      'dedupeSavedBytes',
      'dedupe_savings_bytes',
      'deduplicated_bytes',
      'saved_bytes',
      'savedBytes',
      'savings_bytes',
      'savings',
    ]),
    unreferencedCount,
    unreferencedBytes,
    retentionDays: Math.max(1, Math.round(retentionDays)),
    fetchedAt: nowMs,
  };
}

export function normalizeCleanupResult(raw: unknown): CleanupResult {
  const root = asRecord(raw);
  const report = asRecord(pick(root, ['report', 'result']));
  const sources = [report, root];
  return {
    removedAttachments: numOr(sources, [
      'removed_attachments',
      'removedAttachments',
      'attachments',
      'removed',
    ]),
    removedBlobs: numOr(sources, ['removed_blobs', 'removedBlobs', 'blobs']),
    freedBytes: numOr(sources, ['freed_bytes', 'freedBytes', 'reclaimed_bytes', 'bytes']),
  };
}

export function normalizeSystem(raw: unknown, nowMs: number = Date.now()): SystemInfo {
  const root = asRecord(raw);
  const current = asRecord(pick(root, ['current', 'now_current', 'latest']));
  const memory = asRecord(pick(root, ['memory', 'ram', 'mem']));
  const process = asRecord(pick(root, ['process', 'process_memory']));
  const disk = asRecord(pick(root, ['disk', 'storage']));
  const platform = asRecord(pick(root, ['platform', 'system']));
  const sources = [current, root, memory];
  const sampleRows = asArray(
    pick(root, ['series', 'history', 'samples', 'points', 'timeseries', 'time_series']),
  );
  const points: SystemPoint[] = sampleRows.map((row, index) => {
    const rec = asRecord(row);
    const timestamp = toMs(pick(rec, ['timestamp', 't', 'at', 'time', 'sampled_at', 'sampledAt']));
    return {
      timestamp: timestamp || nowMs - (sampleRows.length - 1 - index) * 1000,
      cpuPercent: numOr([rec], ['cpu_percent', 'cpuPercent', 'cpu']),
      memoryBytes: numOr([rec], [
        'system_mem_used_bytes',
        'systemMemUsedBytes',
        'memory_used_bytes',
        'memoryUsedBytes',
        'memory_bytes',
        'memoryBytes',
        'used_bytes',
        'used',
      ]),
      processMemoryBytes: numOr([rec], [
        'process_rss_bytes',
        'processRssBytes',
        'process_memory_bytes',
        'processMemoryBytes',
        'process_bytes',
        'rss_bytes',
      ]),
    };
  });
  return {
    cpuPercent: numOr(sources, ['cpu_percent', 'cpuPercent', 'cpu', 'cpu_usage']),
    memoryUsedBytes: numOr(sources, [
      'system_mem_used_bytes',
      'systemMemUsedBytes',
      'memory_used_bytes',
      'memoryUsedBytes',
      'used_bytes',
      'used',
      'memory_bytes',
      'memoryBytes',
    ]),
    memoryTotalBytes: numOr(sources, [
      'system_mem_total_bytes',
      'systemMemTotalBytes',
      'memory_total_bytes',
      'memoryTotalBytes',
      'total_bytes',
      'total',
    ]),
    processMemoryBytes: numOr([current, root, process, memory], [
      'process_rss_bytes',
      'processRssBytes',
      'process_memory_bytes',
      'processMemoryBytes',
      'process_bytes',
      'rss_bytes',
      'rss',
    ]),
    uptimeSeconds: numOr([root, current], ['uptime_seconds', 'uptimeSeconds', 'uptime']),
    dbSizeBytes: numOr([current, root, disk], [
      'db_bytes',
      'db_size_bytes',
      'dbSizeBytes',
      'database_bytes',
      'database_size_bytes',
      'sqlite_size_bytes',
    ]),
    diskFreeBytes: numOr([disk, root], ['free_bytes', 'freeBytes', 'disk_free_bytes', 'diskFreeBytes']),
    diskTotalBytes: numOr([disk, root], [
      'disk_total_bytes',
      'diskTotalBytes',
      'capacity_bytes',
      'total_bytes',
      'total',
    ]),
    version: toStr(pick(root, ['version', 'server_version', 'serverVersion'])),
    os: toStr(pick(root, ['os', 'platform', 'system', 'host_os'])) || toStr(pick(platform, ['os'])),
    hostname: toStr(pick(root, ['hostname'])) || toStr(pick(platform, ['hostname'])),
    cpuCores:
      numOr([root, platform], ['cpu_cores', 'cpuCores', 'cores', 'cpu_count', 'cpuCount', 'logical_cpus']) || 0,
    activeConnections: numOr([current, root], [
      'active_connections',
      'activeConnections',
      'connections',
      'ws_connections',
      'sockets',
      'online_sessions',
    ]),
    points,
    fetchedAt: nowMs,
  };
}

export function normalizeActivity(raw: unknown): AdminActivityEvent[] {
  const root = asRecord(raw);
  const rows = Array.isArray(raw)
    ? raw
    : asArray(pick(root, ['events', 'activity', 'items', 'records', 'list', 'data']));
  return rows.map((row, index) => {
    const rec = asRecord(row);
    const actorRaw = pick(rec, ['actor', 'user', 'email', 'user_email', 'actor_email', 'by']);
    const actorRec = asRecord(actorRaw);
    const actor =
      typeof actorRaw === 'object' && actorRaw !== null
        ? toStr(pick(actorRec, ['email', 'name', 'id']))
        : toStr(actorRaw);
    const targetRaw = pick(rec, ['target', 'subject', 'resource', 'target_id', 'note', 'target_email']);
    const target =
      typeof targetRaw === 'object' && targetRaw !== null
        ? toStr(pick(asRecord(targetRaw), ['email', 'id', 'name', 'title']))
        : toStr(targetRaw);
    return {
      id: toStr(pick(rec, ['id', 'event_id', 'uid'])) ||
        `${toStr(pick(rec, ['action', 'kind', 'type', 'event'])) || 'event'}-${toMs(pick(rec, ['created_at', 'createdAt', 'time', 'timestamp', 'at'])) || index}`,
      createdAt: toMs(pick(rec, ['created_at', 'createdAt', 'time', 'timestamp', 'at'])),
      actor,
      action: toStr(pick(rec, ['action', 'kind', 'type', 'event'])) || 'unknown',
      detail: toStr(pick(rec, ['detail', 'message', 'description', 'summary'])),
      target,
      ip: toStr(pick(rec, ['ip', 'ip_address', 'ipAddress', 'remote_addr'])),
      level: toStr(pick(rec, ['level', 'severity', 'status'])) || 'info',
    };
  });
}

/* -------------------------------------------------------------------------- */
/* Authenticated admin client                                                 */
/* -------------------------------------------------------------------------- */

export interface AdminHost {
  fetchImpl: FetchLike;
  origin: string;
  getSession(): Session | null;
  setSession(session: Session | null): void;
  onSessionLost?(): void;
}

/** UI mode → server registration mode (`email` → `email_code`). */
export function apiRegistrationMode(mode: RegistrationMode): string {
  return mode === 'email' ? 'email_code' : mode;
}

function cleanupPayload(smtp: SmtpConfig): Record<string, unknown> {
  const password = smtp.password.trim();
  const masked = /^[•*●·]+/.test(password);
  const payload: Record<string, unknown> = {
    host: smtp.host.trim(),
    port: Math.round(smtp.port) || 587,
    username: smtp.username.trim(),
    from: smtp.from.trim(),
    secure: smtp.secure,
    starttls: !smtp.secure,
  };
  if (password && !masked) payload.password = password;
  return payload;
}

/**
 * Build the admin API over one injected host. Tests use a fake host; the
 * browser uses {@link defaultAdminApi}.
 */
export function createAdminApi(host: AdminHost): AdminApi {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let session = host.getSession();
    if (!session) throw errorOf('UNAUTHORIZED', '请先登录', 401);
    const url = `${host.origin}${path}`;
    const send = (token: string): Promise<Response> => {
      const init: RequestInit = {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      return host.fetchImpl(url, init);
    };
    let response: Response;
    try {
      response = await send(session.access);
      if (response.status === 401) {
        try {
          session = await refreshSessionSingleFlight(session, host.fetchImpl);
          host.setSession(session);
        } catch (error) {
          if (isTransientAuthError(error)) {
            throw errorOf('network_error', '无法连接服务器，请检查网络');
          }
          host.setSession(null);
          host.onSessionLost?.();
          throw errorOf('UNAUTHORIZED', '登录已过期，请重新登录', 401);
        }
        response = await send(session.access);
      }
    } catch (error) {
      if (isAdminError(error)) throw error;
      throw errorOf('network_error', '无法连接服务器，请检查网络');
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const record = payload && typeof payload === 'object' ? (payload as Rec) : null;
      let code = '';
      let message = '';
      if (record) {
        const err = record.error;
        if (err && typeof err === 'object') {
          const inner = err as Rec;
          code = toStr(inner.code);
          message = toStr(inner.message);
        } else if (typeof err === 'string') {
          code = err;
          message = toStr(record.message) || err;
        } else {
          message = toStr(record.message);
        }
      }
      if (response.status === 403) {
        code = code || 'forbidden';
        message = message || '需要管理员权限';
      } else if (response.status === 401) {
        code = code || 'UNAUTHORIZED';
        message = message || '登录已过期，请重新登录';
      } else {
        code = code || `http_${response.status}`;
        message = message || `服务器返回 ${response.status}`;
      }
      if (response.status === 401) {
        host.setSession(null);
        host.onSessionLost?.();
      }
      throw errorOf(code, message, response.status);
    }
    return payload as T;
  }

  return {
    async overview(range: AdminRange = '24h') {
      const raw = await request<unknown>('GET', `/api/admin/overview?range=${encodeURIComponent(range)}`);
      return normalizeOverview(raw, range);
    },
    async system() {
      return normalizeSystem(await request<unknown>('GET', '/api/admin/system'));
    },
    async users() {
      return normalizeUsers(await request<unknown>('GET', '/api/admin/users'));
    },
    async updateUser(id, patch) {
      await request<unknown>('PATCH', `/api/admin/users/${encodeURIComponent(id)}`, patch);
    },
    async resetUserPassword(id, password) {
      const raw = await request<unknown>(
        'POST',
        `/api/admin/users/${encodeURIComponent(id)}/reset-password`,
        { password },
      );
      const rec = asRecord(raw);
      return {
        password:
          toStr(pick(rec, ['password', 'new_password', 'newPassword', 'temporary_password'])) ||
          password,
      };
    },
    async deleteUser(id) {
      await request<unknown>('DELETE', `/api/admin/users/${encodeURIComponent(id)}`);
    },
    async invites() {
      return normalizeInvites(await request<unknown>('GET', '/api/admin/invites'));
    },
    async createInvite(input) {
      const body: Record<string, unknown> = {};
      if (input.expiresInSeconds !== undefined && input.expiresInSeconds !== null) {
        body.expires_in_secs = input.expiresInSeconds;
      }
      if (input.maxUses !== undefined) {
        body.max_uses = input.maxUses === null ? 0 : input.maxUses;
      }
      if (input.note) body.note = input.note;
      const raw = await request<unknown>('POST', '/api/admin/invites', body);
      const list = normalizeInvites(
        raw && typeof raw === 'object' && !Array.isArray(raw) && 'code' in (raw as Rec)
          ? [raw]
          : raw,
      );
      if (list.length > 0) return list[0];
      const rec = asRecord(asRecord(raw).invite);
      return normalizeInvites(rec.code ? [rec] : [])[0] ??
        {
          code: toStr(pick(asRecord(raw), ['code', 'invite_code'])),
          createdAt: Date.now(),
          expiresAt: input.expiresInSeconds ? Date.now() + input.expiresInSeconds * 1000 : null,
          maxUses: input.maxUses ?? null,
          uses: 0,
          revoked: false,
          note: input.note ?? '',
          createdBy: '',
        };
    },
    async revokeInvite(code) {
      await request<unknown>('DELETE', `/api/admin/invites/${encodeURIComponent(code)}`);
    },
    async registration() {
      return normalizeRegistrationSettings(await request<unknown>('GET', '/api/admin/registration'));
    },
    async saveRegistration(settings) {
      const payload = {
        registration_mode: apiRegistrationMode(settings.mode),
        smtp: cleanupPayload(settings.smtp),
      };
      const raw = await request<unknown>('PUT', '/api/admin/registration', payload);
      const record = asRecord(raw);
      if (Object.keys(record).length === 0) return settings;
      const normalized = normalizeRegistrationSettings(raw);
      // A server may echo only the registration mode without echoing SMTP.
      if (record.smtp === undefined && record.mail === undefined) {
        normalized.smtp = settings.smtp;
      }
      return normalized;
    },
    async settings() {
      return normalizeAdminSettings(await request<unknown>('GET', '/api/admin/settings'));
    },
    async saveSettings(update) {
      const body: Record<string, unknown> = {};
      if (update.mode !== undefined) body.registration_mode = apiRegistrationMode(update.mode);
      if (update.smtp !== undefined) body.smtp = cleanupPayload(update.smtp);
      const raw = await request<unknown>('PUT', '/api/admin/settings', body);
      const record = asRecord(raw);
      if (Object.keys(record).length === 0) {
        return {
          mode: update.mode ?? 'open',
          smtp: update.smtp ?? DEFAULT_SMTP,
          smtpConfigured: Boolean(update.smtp?.host),
          setupCompleted: true,
        };
      }
      return normalizeAdminSettings(raw);
    },
    async testSmtp(to, smtp) {
      const body: Record<string, unknown> = { to };
      if (smtp) body.smtp = cleanupPayload(smtp);
      const raw = await request<unknown>('POST', '/api/admin/smtp/test', body);
      const rec = asRecord(raw);
      return {
        ok: pick(rec, ['ok', 'success']) !== undefined ? toBool(pick(rec, ['ok', 'success']), true) : true,
        message: toStr(pick(rec, ['message', 'detail', 'status'])) || '测试邮件已发送',
      };
    },
    async attachments() {
      return normalizeAttachments(await request<unknown>('GET', '/api/admin/attachments'));
    },
    async cleanupAttachments(force = true) {
      return normalizeCleanupResult(
        await request<unknown>('POST', '/api/admin/attachments/cleanup', { force }),
      );
    },
    async activity(limit = 50) {
      return normalizeActivity(
        await request<unknown>('GET', `/api/admin/activity?limit=${encodeURIComponent(String(limit))}`),
      );
    },
    async checkAccess() {
      try {
        const raw = await request<unknown>('GET', '/api/auth/me');
        const rec = asRecord(raw);
        if (rec.role !== undefined || rec.is_admin !== undefined || rec.isAdmin !== undefined || rec.admin !== undefined) {
          const role = toStr(rec.role).toLowerCase();
          return role === 'admin' || role === 'administrator' || toBool(pick(rec, ['is_admin', 'isAdmin', 'admin']));
        }
        return true;
      } catch (error) {
        if (isForbiddenError(error) || isSessionError(error)) return false;
        // Older servers may not expose /api/admin/me: probe the overview.
        if (isAdminError(error) && (error.status === 404 || error.code === 'http_404' || error.code === 'not_found')) {
          try {
            await request<unknown>('GET', '/api/admin/overview?range=24h');
            return true;
          } catch (probeError) {
            if (isForbiddenError(probeError) || isSessionError(probeError)) return false;
            throw probeError;
          }
        }
        throw error;
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Unauthenticated setup client                                               */
/* -------------------------------------------------------------------------- */

export interface SetupHost {
  fetchImpl?: FetchLike;
  origin?: string;
}

export function createSetupApi(host: SetupHost = {}): SetupApi {
  const fetchImpl = host.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const origin = host.origin ?? originOf();

  async function send<T>(method: string, path: string, body?: unknown): Promise<{ status: number; payload: T | null }> {
    let response: Response;
    try {
      response = await fetchImpl(`${origin}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw errorOf('network_error', '无法连接服务器，请检查网络');
    }
    const payload = (await response.json().catch(() => null)) as T | null;
    return { status: response.status, payload };
  }

  function failure(status: number, payload: unknown, fallback: string): AdminError {
    const record = payload && typeof payload === 'object' ? (payload as Rec) : null;
    let code = '';
    let message = '';
    if (record) {
      const err = record.error;
      if (err && typeof err === 'object') {
        const inner = err as Rec;
        code = toStr(inner.code);
        message = toStr(inner.message);
      } else if (typeof err === 'string') {
        code = err;
        message = toStr(record.message) || err;
      } else {
        message = toStr(record.message);
      }
    }
    return errorOf(code || `http_${status}`, message || fallback, status);
  }

  return {
    async status() {
      const { status, payload } = await send<unknown>('GET', '/api/setup/status');
      if (status === 404) return { needsSetup: false, supported: false };
      if (status < 200 || status >= 300) {
        throw failure(status, payload, `读取初始化状态失败（${status}）`);
      }
      const rec = asRecord(payload);
      const needsRaw = pick(rec, ['needs_setup', 'needsSetup', 'setup_required', 'setupRequired', 'required']);
      let needsSetup = needsRaw !== undefined ? toBool(needsRaw) : false;
      if (needsRaw === undefined && rec.initialized !== undefined) needsSetup = !toBool(rec.initialized, true);
      if (needsRaw === undefined && rec.completed !== undefined) needsSetup = !toBool(rec.completed, true);
      return { needsSetup, supported: true };
    },
    async complete(input) {
      const payload = {
        admin_email: input.email.trim(),
        admin_password: input.password,
        registration_mode: apiRegistrationMode(input.mode),
        smtp: cleanupPayload(input.smtp),
        device_id: browserDeviceId(),
        device_name: '浏览器',
        platform: 'web',
      };
      const { status, payload: response } = await send<unknown>('POST', '/api/setup/complete', payload);
      if (status < 200 || status >= 300) {
        throw failure(status, response, `初始化失败（${status}）`);
      }
    },
    async testSmtp(to, smtp) {
      const { status, payload } = await send<unknown>('POST', '/api/setup/smtp/test', {
        to,
        smtp: cleanupPayload(smtp),
      });
      if (status === 404) {
        throw errorOf('not_supported', '完成初始化后可在「注册与邀请」页测试 SMTP');
      }
      if (status < 200 || status >= 300) {
        throw failure(status, payload, '测试邮件发送失败');
      }
      const rec = asRecord(payload);
      return {
        ok: pick(rec, ['ok', 'success']) !== undefined ? toBool(pick(rec, ['ok', 'success']), true) : true,
        message: toStr(pick(rec, ['message', 'detail', 'status'])) || '测试邮件已发送',
      };
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Default browser instances                                                  */
/* -------------------------------------------------------------------------- */

function browserHost(): AdminHost {
  return {
    fetchImpl: ((input: string, init?: RequestInit) => globalThis.fetch(input, init)) as FetchLike,
    origin: originOf(),
    getSession: loadSession,
    setSession: session => {
      if (session) saveSession(session);
      else clearSession();
    },
    onSessionLost: () => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('znotes:web-session-lost'));
      }
    },
  };
}

let cachedAdminApi: AdminApi | null = null;

/** Shared admin client for the browser build. */
export function defaultAdminApi(): AdminApi {
  if (!cachedAdminApi) cachedAdminApi = createAdminApi(browserHost());
  return cachedAdminApi;
}

export function defaultSetupApi(): SetupApi {
  return createSetupApi({
    fetchImpl: ((input: string, init?: RequestInit) => globalThis.fetch(input, init)) as FetchLike,
    origin: originOf(),
  });
}
