/**
 * Note sub-types and their display metadata (node N36).
 *
 * A note's *kind* (plain text, task list, board, whiteboard, table) is stored in
 * `nodes.note_type` and round-trips through this union. This module is the single
 * place the rest of the UI reads the label, glyph and description for a type, so
 * the badge, the switch menu and any future renderer agree.
 *
 * The spellings mirror the Rust `NoteType` (`znotes_core::db::note_type`).
 */

/** The five note kinds. */
export type NoteType = 'text' | 'task' | 'board' | 'whiteboard' | 'table';

/** The order the UI lists the types in. */
export const NOTE_TYPE_ORDER: readonly NoteType[] = [
  'text',
  'task',
  'board',
  'whiteboard',
  'table',
];

/** Display metadata for one note type. */
export interface NoteTypeMeta {
  /** The type itself (also the `data-type` attribute value). */
  type: NoteType;
  /** Chinese label shown on the badge and in the menu. */
  label: string;
  /** One-line description (badge tooltip / menu hint). */
  description: string;
  /** A single non-emoji glyph used before the label. */
  glyph: string;
}

/** Metadata keyed by type. */
export const NOTE_TYPE_META: Record<NoteType, NoteTypeMeta> = {
  text: {
    type: 'text',
    label: '文本',
    description: '自由文本，可含标题、列表与图片。',
    glyph: 'T',
  },
  task: {
    type: 'task',
    label: '任务',
    description: '勾选清单，每项有完成状态。',
    glyph: '☑',
  },
  board: {
    type: 'board',
    label: '看板',
    description: '任务按完成状态分为未完成 / 已完成两列。',
    glyph: '▦',
  },
  whiteboard: {
    type: 'whiteboard',
    label: '白板',
    description: '把笔记内容作为卡片在画布上自由摆放（需标题结构）。',
    glyph: '◱',
  },
  table: {
    type: 'table',
    label: '表格',
    description: 'Markdown 表格视图。',
    glyph: '▭',
  },
};

// The editor reads the first block as Markdown. A whiteboard needs a heading
// for its first card and a table needs a header and a separator.
export const INITIAL_MARKDOWN: Record<NoteType, string | null> = {
  text: null,
  task: '- [ ] 新任务',
  board: '## 未完成\n\n- [ ] 新任务\n\n## 已完成',
  whiteboard: '## 第一张卡片',
  table: '| 项目 | 备注 |\n| --- | --- |\n|  |  |',
};

/** Whether `value` is one of the five note types. */
export function isNoteType(value: unknown): value is NoteType {
  return (
    value === 'text' ||
    value === 'task' ||
    value === 'board' ||
    value === 'whiteboard' ||
    value === 'table'
  );
}

/**
 * Parse a stored/wire value. Blank or unknown yields `'text'`, mirroring the
 * backend's lenient read so a foreign value never breaks the UI.
 */
export function parseNoteType(raw: string | null | undefined): NoteType {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'canvas') {
    // Legacy alias the backend still accepts for the whiteboard.
    return 'whiteboard';
  }
  return isNoteType(value) ? value : 'text';
}

/** The Chinese label for a type. */
export function noteTypeLabel(type: NoteType): string {
  return NOTE_TYPE_META[type].label;
}
