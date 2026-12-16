// Copy for the delete confirmation popover shown next to the cursor.
//
// One model for both the explorer rows (folder / note / mixed batch) and the
// note list (single note / batch of notes). Kept framework-free so the exact
// wording is pinned by unit tests.

/** Safety note shown under every delete confirmation. */
export const TRASH_RECOVERY_DETAIL = '30天内可恢复或在回收站中永久删除';

export type DeleteConfirmKind = 'folder' | 'note' | 'items' | 'notes';

export interface DeleteConfirmInput {
  kind: DeleteConfirmKind;
  /** Title of the single node (folder / note); empty falls back to 未命名. */
  title?: string;
  /** Count for the batch kinds (`items` / `notes`). */
  count?: number;
}

export interface DeleteConfirmCopy {
  heading: string;
  detail: string;
}

/** Name shown inside the quotes; blank titles read as 未命名. */
function displayName(title: string | undefined): string {
  return title?.trim() || '未命名';
}

/** Build the heading (what is about to be trashed) and the fixed detail line. */
export function buildDeleteConfirm(input: DeleteConfirmInput): DeleteConfirmCopy {
  const count = input.count ?? 0;
  let heading: string;
  switch (input.kind) {
    case 'folder':
      heading = `文件夹“${displayName(input.title)}”将会被放入回收站`;
      break;
    case 'note':
      heading = `笔记“${displayName(input.title)}”将会被放入回收站`;
      break;
    case 'notes':
      heading = `选中的 ${count} 条笔记将会被放入回收站`;
      break;
    default:
      heading = `选中的 ${count} 项将会被放入回收站`;
      break;
  }
  return { heading, detail: TRASH_RECOVERY_DETAIL };
}
