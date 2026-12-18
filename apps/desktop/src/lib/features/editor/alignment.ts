/**
 * Text and table-cell alignment model (pure, DOM-free).
 *
 *  - Normal body text (paragraphs / headings) has three alignments:
 *    left / center / right. `null` means the default (left).
 *  - Table cells have nine alignments: the horizontal axis
 *    (left / center / right, stored in the existing `align` attr) times the
 *    vertical axis (top / middle / bottom, stored in `valign`). `null`
 *    means the default: left horizontally, middle vertically.
 *
 * The same option table drives the toolbar popover, the context-menu 3×3
 * grid, the `/` slash menu and the command dispatcher, so labels, icons and
 * command ids stay identical everywhere.
 */
import type { IconName } from '../../design/icon/icons';

export type TextAlign = 'left' | 'center' | 'right';
export type TableValign = 'top' | 'middle' | 'bottom';
export type CellValign = 'top' | 'bottom' | null;

export const TEXT_ALIGN_VALUES: readonly TextAlign[] = ['left', 'center', 'right'];
export const TABLE_VALIGN_VALUES: readonly TableValign[] = ['top', 'middle', 'bottom'];

/** Horizontal alignment for text blocks and table cells. */
export type AlignCommandId = 'align-left' | 'align-center' | 'align-right';
/** Vertical alignment for table cells (the second axis of the cell alignment). */
export type ValignCommandId = 'valign-top' | 'valign-middle' | 'valign-bottom';
export type TableAlignCommandId =
  | 'table-align-left-top'
  | 'table-align-center-top'
  | 'table-align-right-top'
  | 'table-align-left-middle'
  | 'table-align-center-middle'
  | 'table-align-right-middle'
  | 'table-align-left-bottom'
  | 'table-align-center-bottom'
  | 'table-align-right-bottom';

export interface TextAlignOption {
  align: TextAlign;
  id: AlignCommandId;
  label: string;
  icon: IconName;
  shortcut?: string;
}

export const TEXT_ALIGN_OPTIONS: readonly TextAlignOption[] = [
  { align: 'left', id: 'align-left', label: '左对齐', icon: 'align-left', shortcut: 'Ctrl+Shift+L' },
  { align: 'center', id: 'align-center', label: '居中', icon: 'align-center', shortcut: 'Ctrl+Shift+E' },
  { align: 'right', id: 'align-right', label: '右对齐', icon: 'align-right', shortcut: 'Ctrl+Shift+R' },
];

/** One vertical row alignment option shown in the table right-click menu. */
export interface VerticalAlignOption {
  valign: TableValign;
  id: ValignCommandId;
  /** Short label, e.g. 「顶部对齐」. */
  label: string;
  /** Full accessible name, e.g. 「表格顶部对齐」. */
  title: string;
  icon: IconName;
  /** Keyboard shortcut shown in the right-click menu tooltip. */
  shortcut: string;
}

/**
 * The three vertical row alignments (top / middle / bottom) in visual order.
 * Used by the table right-click menu's six-button alignment row; the two axes
 * are independent, so the menu checks exactly one horizontal and one vertical
 * option for the current cell.
 */
export const VERTICAL_ALIGN_OPTIONS: readonly VerticalAlignOption[] = [
  { valign: 'top', id: 'valign-top', label: '顶部对齐', title: '表格顶部对齐', icon: 'valign-top', shortcut: 'Ctrl+Alt+Shift+T' },
  { valign: 'middle', id: 'valign-middle', label: '中部对齐', title: '表格中部对齐', icon: 'valign-middle', shortcut: 'Ctrl+Alt+Shift+M' },
  { valign: 'bottom', id: 'valign-bottom', label: '底部对齐', title: '表格底部对齐', icon: 'valign-bottom', shortcut: 'Ctrl+Alt+Shift+B' },
];

export interface TableAlignOption {
  id: TableAlignCommandId;
  align: TextAlign;
  valign: TableValign;
  /** Menu label (row order: top row first). */
  label: string;
  /** Full accessible name, e.g. 「表格左上对齐」. */
  title: string;
  icon: IconName;
}

const CELL_ICONS: Readonly<Record<TableAlignCommandId, IconName>> = {
  'table-align-left-top': 'table-left-top',
  'table-align-center-top': 'table-center-top',
  'table-align-right-top': 'table-right-top',
  'table-align-left-middle': 'table-left-middle',
  'table-align-center-middle': 'table-center-middle',
  'table-align-right-middle': 'table-right-middle',
  'table-align-left-bottom': 'table-left-bottom',
  'table-align-center-bottom': 'table-center-bottom',
  'table-align-right-bottom': 'table-right-bottom',
};

function cellOption(
  align: TextAlign,
  valign: TableValign,
  label: string,
  title: string,
): TableAlignOption {
  const id = `table-align-${align}-${valign}` as TableAlignCommandId;
  return { id, align, valign, label, title, icon: CELL_ICONS[id] };
}

/**
 * The nine cell alignments in visual row order:
 * 左上 / 中上 / 右上 / 左中 / 居中 / 右中 / 左下 / 中下 / 右下.
 */
export const TABLE_ALIGN_OPTIONS: readonly TableAlignOption[] = [
  cellOption('left', 'top', '左上对齐', '表格左上对齐'),
  cellOption('center', 'top', '中上对齐', '表格中上对齐'),
  cellOption('right', 'top', '右上对齐', '表格右上对齐'),
  cellOption('left', 'middle', '左中对齐', '表格左中对齐'),
  cellOption('center', 'middle', '居中对齐', '表格居中对齐'),
  cellOption('right', 'middle', '右中对齐', '表格右中对齐'),
  cellOption('left', 'bottom', '左下对齐', '表格左下对齐'),
  cellOption('center', 'bottom', '中下对齐', '表格中下对齐'),
  cellOption('right', 'bottom', '右下对齐', '表格右下对齐'),
];

/** Look up a table-alignment option from any command id (`null` otherwise). */
export function tableAlignOptionFromCommand(id: string): TableAlignOption | null {
  for (const option of TABLE_ALIGN_OPTIONS) {
    if (option.id === id) return option;
  }
  return null;
}

/** Text-align command id for a horizontal alignment. */
export function alignCommandIdFor(align: TextAlign): AlignCommandId {
  return `align-${align}` as AlignCommandId;
}

/** Normalise a stored text-block alignment: `left` is the default (`null`). */
export function normalizeTextAlign(value: unknown): TextAlign | null {
  return value === 'center' || value === 'right' ? value : null;
}

/** Effective horizontal alignment (default left). */
export function effectiveAlign(value: unknown): TextAlign {
  return value === 'center' || value === 'right' || value === 'left' ? value : 'left';
}

/**
 * Normalise a stored table-cell horizontal alignment. The default left is
 * stored as `null` when set by the editor; Markdown `:---` columns carry the
 * explicit `'left'` from the parser and keep it for byte-stable round-trips.
 */
export function normalizeCellAlign(value: unknown): TextAlign | null {
  return value === 'center' || value === 'right' ? value : null;
}

/** Normalise a stored vertical alignment; middle is the default (`null`). */
export function normalizeValign(value: unknown): CellValign {
  return value === 'top' || value === 'bottom' ? value : null;
}

/** Effective vertical alignment (default middle). */
export function effectiveValign(value: unknown): TableValign {
  return value === 'top' || value === 'bottom' ? value : 'middle';
}

/** Human-readable horizontal alignment value from pasted HTML. */
export function parseAlignCss(value: string | null | undefined): TextAlign | null {
  const raw = (value ?? '').trim().toLowerCase();
  return raw === 'left' || raw === 'center' || raw === 'right' ? raw : null;
}

/** Vertical alignment value from pasted HTML (`middle` maps to the default). */
export function parseValignCss(value: string | null | undefined): CellValign {
  const raw = (value ?? '').trim().toLowerCase();
  return raw === 'top' || raw === 'bottom' ? raw : null;
}
