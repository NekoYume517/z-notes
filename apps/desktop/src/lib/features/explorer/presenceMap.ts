/**
 * Pure mapping from account-wide note-location peers to explorer rows.
 *
 * * Tree mode: a note row shows the peers viewing that note. When a note is
 *   hidden beneath one or more collapsed folders, its peers aggregate onto the
 *   topmost collapsed ancestor (the visible row that hides it) — expanding a
 *   folder moves them down to its notes / next collapsed subfolders.
 * * Directory (file-manager) mode: notes directly listed in the current folder
 *   show their own marker; peers on notes deeper inside a listed folder
 *   aggregate onto that folder row (folders in the listing are closed).
 *
 * Unknown/deleted notes and peers without a matching live note are ignored
 * gracefully. Multiple peers on the same row share one frame; the frame colour
 * is the lowest client id's colour (peers are sorted by `clientId`).
 */

import type { TreeEntryDto } from '../../ipc/bindings';

export interface PresencePeerLike {
  clientId: number;
  noteUid: string;
  name: string;
  device?: string;
  color: string;
}

export interface PresenceEntry extends PresencePeerLike {
  /** Title of the note this peer is viewing (shown on aggregated folders). */
  noteTitle?: string;
}

export interface RowPresence {
  /** Frame / dot colour (the first sorted peer's colour). */
  color: string;
  peers: PresenceEntry[];
  /** True when the marker sits on a folder row and aggregates descendants. */
  aggregated: boolean;
}

export interface PresenceMapOptions {
  browseMode: 'tree' | 'directory';
  /** Collapsed folder ids (tree mode). */
  collapsed: ReadonlySet<number>;
  /** Current folder id in directory mode (`null` = root). */
  currentDir: number | null;
}

/**
 * Topmost collapsed folder that hides `noteId` in tree mode, or `null` when the
 * note itself is visible. Missing parents end the walk (the note stays visible).
 */
function collapsedAncestor(
  byId: Map<number, TreeEntryDto['node']>,
  noteId: number,
  collapsed: ReadonlySet<number>,
): number | null {
  if (collapsed.size === 0) return null;
  const chain: number[] = [];
  const seen = new Set<number>([noteId]);
  let parent = byId.get(noteId)?.parent_id ?? null;
  while (parent !== null && !seen.has(parent)) {
    seen.add(parent);
    const node = byId.get(parent);
    if (!node) break;
    chain.push(node.id);
    parent = node.parent_id ?? null;
  }
  // Walk from the root down: the first collapsed ancestor hides everything
  // below it, so its row is the one actually visible.
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const id = chain[index];
    if (byId.get(id)?.node_type === 'folder' && collapsed.has(id)) return id;
  }
  return null;
}

/**
 * The node directly inside `currentDir` on the path to `noteId`, `noteId`
 * itself when it is a direct child, or `null` when the note is not under
 * `currentDir` / its ancestry is broken.
 */
function childUnderDirectory(
  byId: Map<number, TreeEntryDto['node']>,
  noteId: number,
  currentDir: number | null,
): number | null {
  const chain: number[] = [noteId];
  const seen = new Set<number>([noteId]);
  let parent = byId.get(noteId)?.parent_id ?? null;
  while (parent !== null) {
    if (seen.has(parent)) return null;
    seen.add(parent);
    const node = byId.get(parent);
    if (!node) return null;
    chain.push(node.id);
    parent = node.parent_id ?? null;
  }
  for (const id of chain) {
    const node = byId.get(id);
    if ((node?.parent_id ?? null) === currentDir) return id;
  }
  return null;
}

export function presenceByRow(
  entries: readonly TreeEntryDto[],
  peers: readonly PresencePeerLike[],
  options: PresenceMapOptions,
): Map<number, RowPresence> {
  const result = new Map<number, RowPresence>();
  if (peers.length === 0) return result;
  const byId = new Map<number, TreeEntryDto['node']>();
  const notesByUid = new Map<string, TreeEntryDto['node']>();
  for (const entry of entries) {
    if (entry.node.deleted) continue;
    byId.set(entry.node.id, entry.node);
    if (entry.node.node_type === 'note' && entry.node.uid && !notesByUid.has(entry.node.uid)) {
      notesByUid.set(entry.node.uid, entry.node);
    }
  }
  if (notesByUid.size === 0) return result;

  // Group peers by note uid, sorted by client id for a stable colour order.
  const grouped = new Map<string, PresencePeerLike[]>();
  for (const peer of peers) {
    const uid = typeof peer.noteUid === 'string' ? peer.noteUid.trim() : '';
    if (!uid) continue;
    const list = grouped.get(uid);
    if (list) list.push(peer);
    else grouped.set(uid, [peer]);
  }

  const add = (rowId: number, entry: PresenceEntry, aggregated: boolean): void => {
    const existing = result.get(rowId);
    if (existing) {
      existing.peers.push(entry);
      return;
    }
    result.set(rowId, { color: entry.color, peers: [entry], aggregated });
  };

  for (const [uid, list] of grouped) {
    const note = notesByUid.get(uid);
    if (!note) continue;
    let targetId: number | null = null;
    let aggregated = false;
    if (options.browseMode === 'tree') {
      const hiddenUnder = collapsedAncestor(byId, note.id, options.collapsed);
      if (hiddenUnder !== null) {
        targetId = hiddenUnder;
        aggregated = true;
      } else {
        targetId = note.id;
      }
    } else {
      const direct = childUnderDirectory(byId, note.id, options.currentDir);
      if (direct === null) continue;
      if (direct === note.id) {
        targetId = note.id;
      } else {
        const folder = byId.get(direct);
        if (!folder || folder.node_type !== 'folder') continue;
        targetId = folder.id;
        aggregated = true;
      }
    }
    if (targetId === null) continue;
    const noteTitle = note.title || '未命名';
    const sorted = list.slice().sort((a, b) => a.clientId - b.clientId);
    for (const peer of sorted) {
      const entry: PresenceEntry = {
        clientId: peer.clientId,
        noteUid: uid,
        name: peer.name,
        color: peer.color,
        noteTitle,
      };
      if (peer.device !== undefined) entry.device = peer.device;
      add(targetId, entry, aggregated);
    }
  }

  for (const row of result.values()) {
    row.peers.sort((a, b) => a.clientId - b.clientId);
    row.color = row.peers[0]?.color ?? row.color;
  }
  return result;
}
