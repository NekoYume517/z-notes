// Pure helpers for the vault's folder rules and the folder picker.
//
// Notes live inside folders only; the root level holds folders. Every vault has
// a root folder titled `默认` that owns quick-capture notes and notes created
// without an explicit destination.

import type { NodeDto, TreeEntryDto } from '../../ipc/bindings';

export const DEFAULT_FOLDER_TITLE = '默认';

/** The live root folder titled `默认`, if the tree has one. */
export function findDefaultFolder(entries: readonly TreeEntryDto[]): NodeDto | null {
  const found = entries.find(
    ({ node }) =>
      node.node_type === 'folder' &&
      !node.deleted &&
      node.parent_id == null &&
      node.title.trim() === DEFAULT_FOLDER_TITLE,
  );
  return found?.node ?? null;
}

export interface FolderTreeOption {
  id: number;
  title: string;
  depth: number;
  parentId: number | null;
  hasChildren: boolean;
}

/** Depth-first listing of every live folder, rooted at the top-level folders. */
export function folderOutline(entries: readonly TreeEntryDto[]): FolderTreeOption[] {
  const folders = entries
    .filter(({ node }) => node.node_type === 'folder' && !node.deleted)
    .map(({ node }) => node);
  const byId = new Map(folders.map((node) => [node.id, node]));
  const children = new Map<number | null, NodeDto[]>();
  for (const node of folders) {
    const parentId =
      node.parent_id != null && byId.has(node.parent_id) ? node.parent_id : null;
    const siblings = children.get(parentId) ?? [];
    siblings.push(node);
    children.set(parentId, siblings);
  }
  const out: FolderTreeOption[] = [];
  const seen = new Set<number>();
  const walk = (parentId: number | null, depth: number): void => {
    for (const node of children.get(parentId) ?? []) {
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      const kids = (children.get(node.id) ?? []).filter((child) => !seen.has(child.id));
      out.push({
        id: node.id,
        title: node.title.trim() || '未命名',
        depth,
        parentId,
        hasChildren: kids.length > 0,
      });
      walk(node.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/** Drop rows hidden beneath a collapsed folder. */
export function visibleFolderOptions(
  options: readonly FolderTreeOption[],
  collapsed: ReadonlySet<number>,
): FolderTreeOption[] {
  const byId = new Map(options.map((option) => [option.id, option]));
  return options.filter((option) => {
    const seen = new Set<number>();
    let parentId = option.parentId;
    while (parentId != null && !seen.has(parentId)) {
      if (collapsed.has(parentId)) return false;
      seen.add(parentId);
      parentId = byId.get(parentId)?.parentId ?? null;
    }
    return true;
  });
}

/** Folder titles from the top-level folder down to `folderId`. */
function folderTitles(entries: readonly TreeEntryDto[], folderId: number | null): string[] {
  if (folderId == null) return [];
  const byId = new Map(entries.map(({ node }) => [node.id, node]));
  const titles: string[] = [];
  const seen = new Set<number>();
  let current: number | null = folderId;
  while (current != null && !seen.has(current)) {
    seen.add(current);
    const node = byId.get(current);
    if (!node) break;
    titles.unshift(node.title.trim() || '未命名');
    current = node.parent_id ?? null;
  }
  return titles;
}

/** Human-readable root-to-folder path (`根目录 / 默认 / 子目录`). */
export function folderPath(entries: readonly TreeEntryDto[], folderId: number | null): string {
  return ['根目录', ...folderTitles(entries, folderId)].join(' / ');
}

/**
 * Top-level folder down to `folderId`, joined with ` / ` and without the root
 * prefix (`日记 / 2026年 / 12月`, or `默认` for a top-level folder).
 * Returns `''` when the folder is missing or sits at the root.
 */
export function folderChainPath(
  entries: readonly TreeEntryDto[],
  folderId: number | null,
): string {
  return folderTitles(entries, folderId).join(' / ');
}

export interface FolderCrumbOption {
  id: number;
  title: string;
}

/**
 * Live child folders of `parentId` (`null` = top-level folders), in the same
 * `(sort, id)` order the directory listing uses. The breadcrumb arrow
 * dropdown lists these as the sibling folders at that path level.
 */
export function childFolderCrumbs(
  entries: readonly TreeEntryDto[],
  parentId: number | null,
): FolderCrumbOption[] {
  return entries
    .filter(
      ({ node }) =>
        node.node_type === 'folder' &&
        !node.deleted &&
        (node.parent_id ?? null) === parentId,
    )
    .slice()
    .sort((a, b) => a.node.sort - b.node.sort || a.node.id - b.node.id)
    .map(({ node }) => ({ id: node.id, title: node.title.trim() || '未命名' }));
}
