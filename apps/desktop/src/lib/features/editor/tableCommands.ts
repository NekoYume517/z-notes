/**
 * Table structure command list.
 *
 * Shared by the editor's custom right-click menu (the only entry point for
 * table structure edits — there is no floating table toolbar any more) and by
 * `Editor.tsx`, which dispatches each id through `commands/table.ts`.
 */
export type TableCommandId =
  | 'insert-row-above'
  | 'insert-row-below'
  | 'insert-col-left'
  | 'insert-col-right'
  | 'toggle-header'
  | 'delete-row'
  | 'delete-col'
  | 'delete-table';

export interface TableCommandItem {
  id: TableCommandId;
  label: string;
  title: string;
  group: 'row' | 'column' | 'table';
  danger?: boolean;
}

export const TABLE_COMMANDS: readonly TableCommandItem[] = [
  { id: 'insert-row-above', label: '上方插行', title: '在上方插入行', group: 'row' },
  { id: 'insert-row-below', label: '下方插行', title: '在下方插入行', group: 'row' },
  { id: 'insert-col-left', label: '左侧插列', title: '在左侧插入列', group: 'column' },
  { id: 'insert-col-right', label: '右侧插列', title: '在右侧插入列', group: 'column' },
  { id: 'toggle-header', label: '首行表头', title: '切换首行是否为表头', group: 'table' },
  { id: 'delete-row', label: '删除行', title: '删除当前行', group: 'table' },
  { id: 'delete-col', label: '删除列', title: '删除当前列', group: 'table' },
  { id: 'delete-table', label: '删除表格', title: '删除整个表格', group: 'table', danger: true },
];
