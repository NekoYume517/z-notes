/**
 * Pure snapshot logic for whole-vault synchronisation (`/api/vault` + `/api/web/vault`).
 *
 * Both the desktop build (SQLite-backed) and the browser build (server-backed)
 * speak the same snapshot JSON and emit the same `vault:changed` payload. This
 * module holds the parts that do not touch Tauri, SQLite, IndexedDB or sockets:
 * normalising a snapshot, rendering a flat directory tree for the merge
 * preview, diffing snapshots into the desktop's `VaultSyncChangeDto` list, and
 * classifying what changed between two snapshots for `vault:changed`.
 */

import type {
  VaultCountsDto,
  VaultSyncChangeDto,
  VaultSyncResultDto,
  VaultTreeDto,
  VaultTreeItemDto,
} from '../../ipc/bindings';

export interface VaultFolderSnapshot {
  uid: string;
  parent_uid: string | null;
  title: string;
  sort: number;
  created_at: string;
}

export interface VaultNoteSnapshot {
  uid: string;
  parent_uid: string;
  title: string;
  note_type: string;
  icon: string | null;
  sort: number;
  created_at: string;
  updated_at: string;
  markdown: string;
  tags: string[];
  attributes: Record<string, string>;
}

export interface VaultSnapshot {
  version: number;
  folders: VaultFolderSnapshot[];
  notes: VaultNoteSnapshot[];
  /**
   * Synced account preferences (theme, editor timings, AI provider config).
   * Opaque to the browser transport: kept intact so a browser save never drops
   * the desktop's preferences from the account snapshot.
   */
  preferences?: Record<string, unknown> | null;
}

export interface VaultChangedPayload {
  reason: string;
  note_uids: string[];
  changed_note_ids: number[];
  removed_uids: string[];
  version: number;
  /** Realtime `note-text` body (optional fast path for the open editor). */
  markdown?: string;
  updated_at?: string;
}

export const DEFAULT_FOLDER_TITLE = '默认';
const SEEDED_TITLES = new Set(['欢迎使用 Z-Notes', '使用教程']);

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function attrMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'string') out[key] = raw;
    else if (raw !== null && raw !== undefined) out[key] = JSON.stringify(raw);
  }
  return out;
}

/** Accept the server's (or a cached) snapshot JSON and fill defaults. */
export function normalizeVaultSnapshot(raw: unknown): VaultSnapshot {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const folders = Array.isArray(record.folders) ? record.folders : [];
  const notes = Array.isArray(record.notes) ? record.notes : [];
  const rawPreferences = record.preferences;
  const preferences =
    rawPreferences && typeof rawPreferences === 'object' && !Array.isArray(rawPreferences)
      ? (rawPreferences as Record<string, unknown>)
      : null;
  return {
    version: num(record.version),
    folders: folders.map((entry): VaultFolderSnapshot => {
      const folder = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
      const parent = folder.parent_uid;
      return {
        uid: str(folder.uid),
        parent_uid: typeof parent === 'string' && parent ? parent : null,
        title: str(folder.title),
        sort: num(folder.sort),
        created_at: str(folder.created_at),
      };
    }),
    notes: notes.map((entry): VaultNoteSnapshot => {
      const note = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
      const parent = note.parent_uid;
      const created = str(note.created_at);
      return {
        uid: str(note.uid),
        parent_uid: typeof parent === 'string' ? parent : '',
        title: str(note.title),
        note_type: str(note.note_type) || 'text',
        icon: typeof note.icon === 'string' ? note.icon : null,
        sort: num(note.sort),
        created_at: created,
        updated_at: str(note.updated_at) || created,
        markdown: str(note.markdown),
        tags: strArray(note.tags),
        attributes: attrMap(note.attributes),
      };
    }),
    ...(preferences ? { preferences } : {}),
  };
}

/** Convert a normalized snapshot to the wire DTO shape the shared UI expects. */
export function vaultSnapshotDto(snapshot: VaultSnapshot) {
  return {
    version: snapshot.version,
    folders: snapshot.folders.map((folder) => ({
      uid: folder.uid,
      parent_uid: folder.parent_uid,
      title: folder.title,
      sort: folder.sort,
      created_at: folder.created_at,
    })),
    notes: snapshot.notes.map((note) => ({
      uid: note.uid,
      parent_uid: note.parent_uid,
      title: note.title,
      note_type: note.note_type,
      icon: note.icon,
      sort: note.sort,
      created_at: note.created_at,
      updated_at: note.updated_at,
      markdown: note.markdown,
      tags: [...note.tags],
      attributes: { ...note.attributes },
    })),
    ...(snapshot.preferences ? { preferences: snapshot.preferences } : {}),
  };
}

/** Stable content fingerprint of a snapshot (order-independent). */
export function snapshotFingerprint(
  snapshot: Pick<VaultSnapshot, 'folders' | 'notes' | 'preferences'>,
): string {
  const fnvHex = (value: string): string => {
    let low = 0x811c9dc5;
    let high = 0x01000193;
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      low = Math.imul(low ^ code, 0x01000193) >>> 0;
      high = Math.imul(high ^ code, 0x811c9dc5) >>> 0;
    }
    return (high >>> 0).toString(16).padStart(8, '0') + (low >>> 0).toString(16).padStart(8, '0');
  };
  const folders = [...snapshot.folders].sort((a, b) => a.uid.localeCompare(b.uid));
  const notes = [...snapshot.notes].sort((a, b) => a.uid.localeCompare(b.uid));
  return fnvHex(JSON.stringify({ folders, notes, preferences: snapshot.preferences ?? null }));
}

export function vaultCounts(snapshot: Pick<VaultSnapshot, 'folders' | 'notes'>): VaultCountsDto {
  return { folders: snapshot.folders.length, notes: snapshot.notes.length };
}

export function isEmptyVault(snapshot: Pick<VaultSnapshot, 'folders' | 'notes'>): boolean {
  return snapshot.folders.length === 0 && snapshot.notes.length === 0;
}

/** True when the vault holds only the seeded `默认` folder and its seeded notes. */
export function isPristineVault(snapshot: VaultSnapshot): boolean {
  if (snapshot.folders.length !== 1) return false;
  const folder = snapshot.folders[0];
  if (folder.title !== DEFAULT_FOLDER_TITLE || folder.parent_uid !== null) return false;
  const notes = snapshot.notes;
  if (notes.length === 0 || notes.length > 2) return false;
  return notes.every((note) => note.parent_uid === folder.uid && SEEDED_TITLES.has(note.title));
}

function noteFingerprint(note: VaultNoteSnapshot): string {
  return JSON.stringify([
    note.uid,
    note.parent_uid,
    note.title,
    note.note_type,
    note.icon,
    note.sort,
    note.created_at,
    note.updated_at,
    note.markdown,
    note.tags,
    Object.keys(note.attributes)
      .sort()
      .map((key) => [key, note.attributes[key]]),
  ]);
}

function folderFingerprint(folder: VaultFolderSnapshot): string {
  return JSON.stringify([folder.uid, folder.parent_uid, folder.title, folder.sort, folder.created_at]);
}

function itemCanonical(snapshot: VaultSnapshot, uid: string): string | null {
  const folder = snapshot.folders.find((entry) => entry.uid === uid);
  if (folder) return folderFingerprint(folder);
  const note = snapshot.notes.find((entry) => entry.uid === uid);
  return note ? noteFingerprint(note) : null;
}

/**
 * Flat directory tree of a snapshot: folders in (sort, uid) order, each
 * followed by its child folders (recursively) and then its notes, mirroring
 * the desktop's `tree_of_snapshot` and the RPC's depth-first `list_tree`.
 */
export function vaultTree(snapshot: VaultSnapshot): VaultTreeDto {
  const folderUids = new Set(snapshot.folders.map((folder) => folder.uid));
  const children = new Map<string | null, VaultFolderSnapshot[]>();
  for (const folder of snapshot.folders) {
    const parent =
      folder.parent_uid && folder.parent_uid !== folder.uid && folderUids.has(folder.parent_uid)
        ? folder.parent_uid
        : null;
    const list = children.get(parent) ?? [];
    list.push(folder);
    children.set(parent, list);
  }
  for (const list of children.values()) {
    list.sort((a, b) => a.sort - b.sort || a.uid.localeCompare(b.uid));
  }
  const notesByFolder = new Map<string, VaultNoteSnapshot[]>();
  for (const note of snapshot.notes) {
    if (!note.parent_uid || !folderUids.has(note.parent_uid)) continue;
    const list = notesByFolder.get(note.parent_uid) ?? [];
    list.push(note);
    notesByFolder.set(note.parent_uid, list);
  }
  for (const list of notesByFolder.values()) {
    list.sort((a, b) => a.sort - b.sort || a.uid.localeCompare(b.uid));
  }
  const items: VaultTreeItemDto[] = [];
  const seen = new Set<string>();
  let latest: string | null = null;
  const emit = (parent: string | null, depth: number): void => {
    for (const folder of children.get(parent) ?? []) {
      if (seen.has(folder.uid)) continue;
      seen.add(folder.uid);
      items.push({
        uid: folder.uid,
        parent_uid: folder.parent_uid,
        title: folder.title,
        kind: 'folder',
        depth,
        updated_at: null,
        tags: [],
      });
      emit(folder.uid, depth + 1);
      for (const note of notesByFolder.get(folder.uid) ?? []) {
        items.push({
          uid: note.uid,
          parent_uid: folder.uid,
          title: note.title,
          kind: 'note',
          depth: depth + 1,
          updated_at: note.updated_at || null,
          tags: [...note.tags],
        });
        if (note.updated_at && (latest === null || note.updated_at > latest)) latest = note.updated_at;
      }
    }
  };
  emit(null, 0);
  return { items, counts: vaultCounts(snapshot), latest_updated_at: latest };
}

/** Three-way change list between local, cloud and the merged snapshot. */
export function diffVaultSnapshots(
  local: VaultSnapshot,
  cloud: VaultSnapshot,
  merged: VaultSnapshot,
): VaultSyncChangeDto[] {
  const out: VaultSyncChangeDto[] = [];
  const classify = (
    itemKind: 'folder' | 'note',
    uid: string,
    title: string,
    updatedAt: string | null,
  ): void => {
    const localHas = itemCanonical(local, uid) !== null;
    const cloudHas = itemCanonical(cloud, uid) !== null;
    let kind: VaultSyncChangeDto['kind'];
    let source: VaultSyncChangeDto['source'];
    if (localHas && !cloudHas) {
      kind = 'local-only';
      source = 'local';
    } else if (!localHas && cloudHas) {
      kind = 'remote-only';
      source = 'cloud';
    } else if (localHas && cloudHas) {
      if (itemCanonical(local, uid) === itemCanonical(cloud, uid)) {
        kind = 'unchanged';
        source = 'both';
      } else if (itemCanonical(merged, uid) === itemCanonical(local, uid)) {
        kind = 'updated';
        source = 'local';
      } else {
        kind = 'updated';
        source = 'cloud';
      }
    } else {
      kind = 'added';
      source = 'both';
    }
    out.push({ kind, item_kind: itemKind, uid, title, source, updated_at: updatedAt });
  };
  for (const folder of merged.folders) classify('folder', folder.uid, folder.title, null);
  for (const note of merged.notes) classify('note', note.uid, note.title, note.updated_at || null);
  return out;
}

/**
 * Which note uids were added or changed, and which nodes disappeared, going
 * from `before` to `after` — the browser twin of the desktop's `changed_uids`
 * used to build a `vault:changed` payload.
 */
export function classifyVaultChanges(
  before: VaultSnapshot,
  after: VaultSnapshot,
): { changedNoteUids: string[]; removedUids: string[] } {
  const beforeNotes = new Map(before.notes.map((note) => [note.uid, note]));
  const afterNotes = new Map(after.notes.map((note) => [note.uid, note]));
  const changedNoteUids: string[] = [];
  for (const note of after.notes) {
    const previous = beforeNotes.get(note.uid);
    if (!previous || noteFingerprint(previous) !== noteFingerprint(note)) changedNoteUids.push(note.uid);
  }
  const removedUids: string[] = [];
  for (const note of before.notes) {
    if (!afterNotes.has(note.uid)) removedUids.push(note.uid);
  }
  const afterFolders = new Set(after.folders.map((folder) => folder.uid));
  for (const folder of before.folders) {
    if (!afterFolders.has(folder.uid)) removedUids.push(folder.uid);
  }
  return { changedNoteUids, removedUids };
}

/** Build a `VaultSyncResultDto` for upload / pull / merge-apply answers. */
export function vaultSyncResult(
  version: number,
  counts: VaultCountsDto,
  action: string,
  nowMs: number = Date.now(),
): VaultSyncResultDto {
  return {
    version,
    counts,
    applied: { nodes: counts.folders + counts.notes, folders: counts.folders, notes: counts.notes },
    initialized: true,
    last_synced_at: Math.floor(nowMs / 1000),
    action,
  };
}

/** `VaultChangedPayload` for a vault snapshot change. */
export function vaultChangedPayload(
  reason: string,
  before: VaultSnapshot,
  after: VaultSnapshot,
  changedNoteIds: number[] = [],
): VaultChangedPayload {
  const { changedNoteUids, removedUids } = classifyVaultChanges(before, after);
  return {
    reason,
    note_uids: changedNoteUids,
    changed_note_ids: changedNoteIds,
    removed_uids: removedUids,
    version: after.version,
  };
}

/** Seconds since the epoch (desktop `last_synced_at` unit). */
export function nowSeconds(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 1000);
}
