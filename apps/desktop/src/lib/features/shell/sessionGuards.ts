/**
 * Close / note-switch guard primitives (N77).
 *
 * `flush()` reports whether content actually reached disk, but a close or a
 * note switch cannot assume it. When autosave is paused (`conflict` or
 * `error`) the shell must ask, not silently proceed. These are pure and
 * exported from this module so tests can exercise the same decisions as the live editor.
 */
import type { FlushResult } from '../editor/autosave';
import type { CollabIdentityDto, SyncStatusDto, VaultLiveStatusDto } from '../../ipc/bindings';
import type { CollabRole } from '../collab/collabModel';

/** The collaboration room the open editor should join. */
export interface CollabRoomChoice {
  docId: string;
  serverUrl: string;
  token: string;
  role: CollabRole;
  displayName: string;
  /**
   * Presence-only room over `/api/web/vault` (whole-vault sync mode): the
   * editor only exchanges cursors/presence, document content travels through
   * the vault snapshot.
   */
  presenceOnly?: boolean;
  /** Snapshot note uid the presence room is scoped to. */
  noteUid?: string;
}

/**
 * How often the shell re-resolves the collaboration identity (N86).
 *
 * The host rotates the access token once it is within its refresh lead time
 * (180 s, see `REFRESH_LEEWAY_SECS` in `commands/collab.rs`), so checking at
 * least once a minute means a rotation always happens on a check *before* the
 * deadline. The previous five-minute timer could leave a socket on an
 * already-expired token for minutes.
 */
export const COLLAB_IDENTITY_CHECK_MS = 45_000;

/**
 * Decide which collaboration room the open note joins (N86).
 *
 * The identity is resolved by the host bridge, never invented here. A room
 * only exists when all three hold:
 *
 * * the host resolved an identity (a signed-in account with a usable token);
 * * the sync server is connected — an offline server carries no live room, so
 *   its identity is cleared instead of left pointing at a dead socket;
 * * a note is open (the room is per document).
 */
export function collabRoomFor(
  identity: Pick<CollabIdentityDto, 'server_url' | 'token' | 'role' | 'display_name'> | null,
  status: Pick<SyncStatusDto, 'phase' | 'server_url'> | null,
  noteId: number | null,
): CollabRoomChoice | null {
  if (!identity || !identity.token || !identity.server_url) return null;
  if (noteId === null || !Number.isFinite(noteId)) return null;
  if (!status || !status.server_url) return null;
  if (status.phase === 'offline' || status.phase === 'error') return null;
  return {
    // Same rule as `docIdForNote`, spelled here so the module-context helper
    // does not depend on the instance script's imports.
    docId: `note-${Math.trunc(noteId)}`,
    serverUrl: identity.server_url,
    token: identity.token,
    role: identity.role === 'read' ? 'read' : 'write',
    displayName: identity.display_name,
  };
}

/**
 * Decide whether the open note joins the whole-vault presence room (remote
 * cursors/selections over `/api/web/vault`) instead of the legacy `/collab`
 * document room.
 *
 * The presence room exists only in whole-vault mode: the account's live vault
 * channel (`vault:sync-status`) must be connected/syncing, the host must have
 * resolved an identity (signed in, access token fresh) and a note must be open
 * with a stable vault uid. Returns `null` otherwise, which keeps the legacy
 * single-document collaboration untouched.
 */
export function presenceRoomFor(
  identity: Pick<CollabIdentityDto, 'server_url' | 'token' | 'display_name'> | null,
  liveStatus: Pick<VaultLiveStatusDto, 'phase' | 'connected'> | null | undefined,
  note: { node: { id: number; uid?: string | null } } | null | undefined,
): CollabRoomChoice | null {
  if (!identity || !identity.token || !identity.server_url) return null;
  if (!note || note.node.id === undefined || !Number.isFinite(note.node.id)) return null;
  const noteUid = (note.node.uid ?? '').trim();
  if (!noteUid) return null;
  if (!liveStatus || !liveStatus.connected) return null;
  if (liveStatus.phase !== 'connected' && liveStatus.phase !== 'syncing') return null;
  return {
    docId: `note-${Math.trunc(note.node.id)}`,
    serverUrl: identity.server_url,
    token: identity.token,
    role: 'write',
    displayName: identity.display_name,
    presenceOnly: true,
    noteUid,
  };
}

/** Whether the share entry can open its panel, and why it cannot. */
export interface ShareEntryAvailability {
  available: boolean;
  /** Server address to prefill in the panel; empty when unknown. */
  serverUrl: string;
  /** One actionable sentence shown in the disabled entry. */
  reason: string;
}

/**
 * Decide whether "分享" may open the SharePanel (N85).
 *
 * A share is minted on the same self-hosted server the shell syncs with, so
 * the entry is only usable once that connection exists. Before the first
 * `sync_status` answer (or when the server URL is unknown), the entry stays
 * visible but explains what to do instead of opening an empty panel.
 */
export function shareEntryAvailability(
  status: Pick<SyncStatusDto, 'phase' | 'server_url'> | null,
): ShareEntryAvailability {
  if (!status || !status.server_url) {
    return {
      available: false,
      serverUrl: '',
      reason: '先连接同步服务器才能分享：在侧边栏点「连接同步…」。',
    };
  }
  if (status.phase === 'offline') {
    return {
      available: false,
      serverUrl: status.server_url,
      reason: '同步服务器当前离线，恢复连接后再分享。',
    };
  }
  return { available: true, serverUrl: status.server_url, reason: '' };
}

/**
 * Share-entry availability in whole-vault sync mode.
 *
 * The legacy single-note sync status (`shareEntryAvailability`) is stale here:
 * once whole-vault sync owns the account the legacy `/sync` channel is
 * short-circuited, so its status would read offline even while the live vault
 * channel is connected. In whole-vault mode the live channel itself decides:
 *
 * * connected/syncing: shareable against `serverUrl` (shareApi converts the
 *   ws:// address to http itself);
 * * offline / not connected: unavailable, explain the server is offline;
 * * no server address at all (not signed in / unknown): unavailable, explain
 *   that signing in and connecting is needed first.
 */
export function vaultShareAvailability(
  liveStatus: Pick<VaultLiveStatusDto, 'phase' | 'connected' | 'server_url'> | null | undefined,
  serverUrl: string | null | undefined,
): ShareEntryAvailability {
  const url = (liveStatus?.server_url || serverUrl || '').trim();
  if (!url) {
    return {
      available: false,
      serverUrl: '',
      reason: '先登录账号并连接同步服务器才能分享。',
    };
  }
  const phase = liveStatus?.phase ?? 'offline';
  const connected =
    !!liveStatus?.connected || phase === 'connected' || phase === 'syncing';
  if (!connected) {
    return {
      available: false,
      serverUrl: url,
      reason: '同步服务器当前离线，恢复连接后再分享。',
    };
  }
  return { available: true, serverUrl: url, reason: '' };
}

/**
 * Share-entry availability for the signed-out / offline temporary flow.
 *
 * When the signed-in account share path is unavailable (not signed in, or the
 * live vault channel is offline), a user can still share exactly one note
 * temporarily through the configured server. Any usable server address is
 * enough; the panel itself lets the user adjust the address.
 */
export function tempShareEntryAvailability(
  serverUrl: string | null | undefined,
): ShareEntryAvailability {
  const url = (serverUrl ?? '').trim();
  if (!url) {
    return {
      available: false,
      serverUrl: '',
      reason: '请先填写分享服务器地址。',
    };
  }
  return { available: true, serverUrl: url, reason: '' };
}

/** Explanation shown by the in-app close/switch dialog while paused. */
export const CLOSE_PAUSED_PROMPT =
  '有未保存的更改处于冲突或保存失败状态，直接关闭会丢失最近的编辑。请选择如何处理：';

/** The three ways out of a paused close/switch. */
export type CloseChoice = 'keep-local' | 'discard-local' | 'cancel';

/** Each choice plus its action-verb label, in the order the dialog renders. */
export const CLOSE_PAUSED_ACTIONS: ReadonlyArray<{ choice: CloseChoice; label: string }> = [
  { choice: 'keep-local', label: '保留本地并保存' },
  { choice: 'discard-local', label: '放弃本地更改' },
  { choice: 'cancel', label: '取消关闭' },
];

/** What the guard needs from an autosave controller (kept structural). */
export interface CloseChoiceHandlers {
  /** Keep the local edits: overwrite (conflict) or retry (error). */
  keepAndSave(): Promise<void>;
  /** Abandon the local edits without writing. */
  discard(): Promise<void>;
  /** Flush again to confirm a keep-and-save actually landed. */
  flush(): Promise<FlushResult>;
}

/**
 * Apply the user's choice and answer "may the window close / note switch?".
 *
 * * `cancel` → `false` (stay put); nothing is written.
 * * `discard-local` → `false` local edits are dropped, then `true` (proceed);
 *   the discard path never writes the local content.
 * * `keep-local` → keep-and-save, then flush; proceed only when the retry
 *   actually saved. A retry that is still paused keeps the window open.
 */
export async function resolveCloseChoice(
  choice: CloseChoice,
  handlers: CloseChoiceHandlers,
): Promise<boolean> {
  if (choice === 'cancel') return false;
  if (choice === 'discard-local') {
    await handlers.discard();
    return true;
  }
  await handlers.keepAndSave();
  const result = await handlers.flush();
  return result.saved === true;
}

/* ---------------------------------------------------------------------- */
/* Permanent save failure exit (N64)                                      */
/* ---------------------------------------------------------------------- */

/**
 * How a save failure behaves.
 *
 * * `permanent` — retrying cannot help: the disk is full or the vault is not
 *   writable. The shell must offer a way out instead of retrying forever and
 *   locking the user in the note.
 * * `temporary` — a lock, a busy database, a timeout, or an unrecognised
 *   hiccup. The existing retry behaviour stays and no discard exit is shown:
 *   offering "throw your changes away" for a transient lock would push the
 *   user to lose work that a retry can still save.
 */
export type SaveFailureKind = 'permanent' | 'temporary';

/**
 * Signatures of a permanently failing write, from the OS and from SQLite.
 *
 * The command's `message` is deliberately coarse ("database error",
 * "database I/O error"); the cause arrives in `detail` (e.g. "os error 28",
 * "database or disk is full"). The shell records message **and** detail, so
 * these signatures are what tell a full disk / read-only vault apart from a
 * temporary lock. Anything unrecognised stays temporary.
 */
const PERMANENT_SAVE_FAILURE_PATTERNS: readonly RegExp[] = [
  /no space left on device/i,
  /not enough space/i,
  /disk (?:is )?full/i,
  /database or disk is full/i,
  /disk quota/i,
  /os error 28\b/i, // ENOSPC
  /os error 30\b/i, // EROFS
  /read[- ]?only (?:file system|database)/i,
  /attempt to write a readonly database/i,
  /readonly database/i,
  /unable to open database file/i,
  /sqlite_cantopen/i,
  /permission denied/i,
  /access is denied/i,
  /os error (?:5|13)\b/i, // ERROR_ACCESS_DENIED / EACCES
  /磁盘(?:空间)?已满/,
  /空间不足/,
  /只读/,
  /没有(?:写入)?权限|权限不足|拒绝访问/,
];

/** Classify a save failure message (message + backend detail) as permanent or temporary. */
export function saveFailureKind(message: string | null | undefined): SaveFailureKind {
  const text = (message ?? '').trim();
  if (!text) return 'temporary';
  return PERMANENT_SAVE_FAILURE_PATTERNS.some((pattern) => pattern.test(text))
    ? 'permanent'
    : 'temporary';
}

/**
 * The readable failure text recorded in the autosave state.
 *
 * The stock adapter throws only the coarse `message`; the shell's write path
 * keeps `detail` too because that is where the disk-full / permission cause
 * lives. The two are joined once, so neither the banner nor the classifier
 * has to guess.
 */
export function saveFailureMessage(message: string, detail?: string | null): string {
  const base = message.trim();
  const extra = (detail ?? '').trim();
  if (!extra || extra === base || base.includes(extra)) return base;
  return `${base}：${extra}`;
}

/** Banner explanation while a save failure cannot be fixed by retrying. */
export const PERMANENT_SAVE_PROMPT =
  '保存无法完成：磁盘已满或没有写入权限，继续编辑也不会写入磁盘。可以先释放空间或修复权限后重试，或放弃这次更改并离开这篇笔记。';

/** Close-dialog prompt when a permanent failure makes saving impossible. */
export const PERMANENT_CLOSE_PROMPT =
  '保存无法完成（磁盘已满或没有写入权限）。关闭窗口会丢弃自上次成功保存以来的更改，且无法恢复。';

/** The two actions of the discard-and-leave confirmation. */
export const ABANDON_SAVE_ACTIONS = {
  abandon: '放弃更改并离开',
  cancel: '继续编辑',
} as const;

/** Second confirmation for the discard exit; says exactly what is lost. */
export const ABANDON_SAVE_CONFIRM_PROMPT =
  '放弃后，自上次成功保存以来的更改会被丢弃，不会写入这篇笔记，也无法恢复。确定放弃并离开吗？';

/** What the discard exit needs from the shell (kept structural, like above). */
export interface AbandonSaveHandlers {
  /** Stop retrying and leave the note without writing the local content. */
  abandon(): Promise<void>;
}

/**
 * Apply the discard exit's second confirmation.
 *
 * `false` (cancelled) changes nothing; `true` runs the abandon path exactly
 * once. The copy never writes the local content — the point of the exit is
 * that writing it is impossible.
 */
export async function confirmAbandonSave(
  confirmed: boolean,
  handlers: AbandonSaveHandlers,
): Promise<boolean> {
  if (!confirmed) return false;
  await handlers.abandon();
  return true;
}
