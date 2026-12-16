// Batch-operation helpers for the explorer tree (N22).
//
// Deleting or moving a set of selected rows needs two decisions that are easy
// to get subtly wrong and worth isolating:
//
// * which ids to actually operate on (drop rows whose ancestor is also in the
//   selection — deleting the ancestor already removes them, and a second
//   delete/move of a now-gone node would just error); and
// * which folders a batch of nodes may move into (the root plus every folder
//   that is not itself inside one of the moving subtrees).

import type { TreeEntryDto } from '../../ipc/bindings';
import { ROOT_OPTION_LABEL, type PromptOption } from '../../components/promptDialog';
import { subtreeIds } from './treeLogic';

/** The selected rows, in tree order. */
export function selectedEntries(
  entries: readonly TreeEntryDto[],
  selected: ReadonlySet<number>,
): TreeEntryDto[] {
  return entries.filter((entry) => selected.has(entry.node.id));
}

/** Note-node ids among the given entries (folders cannot hold tags). */
export function noteIdsFrom(entries: readonly TreeEntryDto[]): number[] {
  return entries
    .filter((entry) => entry.node.node_type === 'note')
    .map((entry) => entry.node.id);
}

/**
 * Drop ids whose ancestor is also present, keeping only the top-most rows.
 *
 * `ids` is expected to be in tree (depth-first) order; a row is kept when no
 * earlier selected id is one of its ancestors. Operates over `ids` alone, so a
 * deleted ancestor that already left the tree still guards its children.
 */
export function dropNestedIds(
  entries: readonly TreeEntryDto[],
  ids: readonly number[],
): number[] {
  const wanted = new Set(ids);
  const byId = new Map(entries.map((entry) => [entry.node.id, entry]));
  return ids.filter((id) => {
    let current = byId.get(id)?.node.parent_id ?? null;
    const seen = new Set<number>();
    while (current !== null && !seen.has(current)) {
      if (wanted.has(current)) {
        return false;
      }
      seen.add(current);
      current = byId.get(current)?.node.parent_id ?? null;
    }
    return true;
  });
}

/**
 * Move-prompt options for a batch: the root plus every folder that is not the
 * moving node or inside one of the moving subtrees.
 */
export function buildBatchMoveOptions(
  entries: readonly TreeEntryDto[],
  movingIds: readonly number[],
): PromptOption[] {
  const byId = new Map(entries.map((entry) => [entry.node.id, entry]));
  const excluded = new Set<number>();
  for (const id of movingIds) {
    for (const descendant of subtreeIds(entries as TreeEntryDto[], id)) {
      excluded.add(descendant);
    }
  }

  const pathOf = (entry: TreeEntryDto): string => {
    const parts: string[] = [];
    const seen = new Set<number>();
    let current: TreeEntryDto | undefined = entry;
    while (current && !seen.has(current.node.id)) {
      seen.add(current.node.id);
      parts.unshift(current.node.title.trim() || '未命名');
      const parentId: number | null = current.node.parent_id ?? null;
      current = parentId === null ? undefined : byId.get(parentId);
    }
    return parts.join(' / ');
  };

  const folders = entries
    .filter(
      (entry) =>
        entry.node.node_type === 'folder' &&
        !entry.node.deleted &&
        !excluded.has(entry.node.id),
    )
    .map((entry) => ({ value: String(entry.node.id), label: pathOf(entry) }));

  // Notes cannot move to the root, so the root option is only offered when
  // every moving node is a folder.
  const movingHasNote = movingIds.some(
    (id) => byId.get(id)?.node.node_type !== 'folder',
  );
  return movingHasNote ? folders : [{ value: '', label: ROOT_OPTION_LABEL }, ...folders];
}
