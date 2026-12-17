/**
 * Table layout persistence (column widths / row heights).
 *
 * Widths and heights are stored on the `table` editor node as two optional
 * arrays (`colWidths`, `rowHeights`). Each entry is a CSS pixel integer or
 * `null` (use the default), so deleting/inserting a row or column keeps the
 * remaining entries aligned with their cells.
 *
 * In Markdown the layout is carried by one HTML comment line directly after
 * the GFM table:
 *
 *     | A | B |
 *     | --- | --- |
 *     | 1 | 2 |
 *     <!-- znotes-table {"cols":[180,240],"rows":[44]} -->
 *
 * CommonMark readers treat the comment as an HTML block and render it as
 * nothing, so the table looks ordinary everywhere else. A table without any
 * stored dimensions writes no comment at all, keeping its bytes identical to
 * a plain GFM table. Everything here is pure (no DOM/prosemirror imports) so
 * the schema's parseDOM/toDOM rules and the Markdown bridge share one
 * validator.
 */

export const MIN_COL_WIDTH = 60;
export const MAX_COL_WIDTH = 2400;
export const MIN_ROW_HEIGHT = 32;
export const MAX_ROW_HEIGHT = 2400;

/** Width used when a table has stored column widths but one column is auto. */
export const DEFAULT_COL_WIDTH = 160;
/** Fallback height when a row has no stored height and cannot be measured. */
export const DEFAULT_ROW_HEIGHT = 36;

export type DimensionList = Array<number | null>;

function clampFinite(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function clampColumnWidth(width: number): number {
  return clampFinite(width, MIN_COL_WIDTH, MAX_COL_WIDTH);
}

export function clampRowHeight(height: number): number {
  return clampFinite(height, MIN_ROW_HEIGHT, MAX_ROW_HEIGHT);
}

/**
 * Validate and normalise a dimension list.
 *
 * Invalid entries become `null` (default size); trailing nulls are trimmed
 * because a missing tail means "default" too, while leading/internal nulls
 * stay to keep later entries on their column/row index.
 */
export function normalizeDimensionList(
  raw: unknown,
  clamp: (value: number) => number,
): DimensionList | null {
  if (!Array.isArray(raw)) return null;
  const out: DimensionList = [];
  for (const entry of raw) {
    if (entry === null || entry === undefined) {
      out.push(null);
    } else if (typeof entry === 'number' && Number.isFinite(entry)) {
      out.push(clamp(entry));
    } else {
      out.push(null);
    }
  }
  while (out.length > 0 && out[out.length - 1] === null) out.pop();
  return out.length > 0 ? out : null;
}

export function normalizeColWidths(raw: unknown): DimensionList | null {
  return normalizeDimensionList(raw, clampColumnWidth);
}

export function normalizeRowHeights(raw: unknown): DimensionList | null {
  return normalizeDimensionList(raw, clampRowHeight);
}

/** Whether a normalised list contains at least one explicit size. */
export function hasDimensionValues(list: DimensionList | null | undefined): boolean {
  return Array.isArray(list) && list.some((value) => typeof value === 'number');
}

/**
 * Scale stored column widths down proportionally when their total exceeds the
 * available reading width, so a table sized in a wider pane never shows a
 * horizontal scrollbar in a narrower one.
 *
 * Returns percentage strings (summing to exactly `100%`) for the `<col>`
 * elements, or `null` when the widths already fit and should keep their exact
 * pixel sizes. A non-positive `available` (unmeasured / jsdom) also returns
 * `null` so tests and first paints keep the stored pixels.
 */
export function fitColumnWidths(
  widths: readonly number[],
  available: number,
): string[] | null {
  if (!(available > 0) || widths.length === 0) return null;
  let total = 0;
  for (const width of widths) {
    if (!Number.isFinite(width) || width <= 0) return null;
    total += width;
  }
  if (total <= available) return null;
  const percents: string[] = [];
  let used = 0;
  for (let i = 0; i < widths.length; i += 1) {
    if (i === widths.length - 1) {
      percents.push(`${Math.max(0, 100 - used).toFixed(4)}%`);
    } else {
      const pct = Math.round((widths[i] / total) * 100 * 10000) / 10000;
      used += pct;
      percents.push(`${pct}%`);
    }
  }
  return percents;
}

export function sameDimensionList(a: DimensionList | null, b: DimensionList | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

/* -------------------------------------------------------------------------- */
/* Markdown sidecar                                                            */
/* -------------------------------------------------------------------------- */

export interface TableLayout {
  colWidths: DimensionList | null;
  rowHeights: DimensionList | null;
  /**
   * Per-cell horizontal alignment overrides (row-major), present only when a
   * cell differs from its column's GFM delimiter alignment (for example a
   * single centered body cell in a default-left column).
   */
  cellAligns?: CellAlignGrid | null;
  /**
   * Per-cell vertical alignment (row-major, `top` / `bottom`; `null` is the
   * default middle). GFM has no syntax for vertical alignment.
   */
  cellValigns?: CellValignGrid | null;
  /** False when the first row has been switched off as a header row. */
  headerRow?: boolean | null;
}

export type CellAlignValue = 'left' | 'center' | 'right';
export type CellValignValue = 'top' | 'bottom';
export type CellAlignGrid = Array<Array<CellAlignValue | null>>;
export type CellValignGrid = Array<Array<CellValignValue | null>>;

function isValidCellGrid(value: unknown, allowed: readonly string[]): value is Array<Array<unknown>> {
  if (!Array.isArray(value)) return false;
  return value.every(
    (row) =>
      Array.isArray(row) &&
      row.every(
        (entry) =>
          entry === null ||
          entry === undefined ||
          (typeof entry === 'string' && allowed.includes(entry)),
      ),
  );
}

function normalizeCellGrid(
  raw: unknown,
  kind: 'align',
): CellAlignGrid | null;
function normalizeCellGrid(
  raw: unknown,
  kind: 'valign',
): CellValignGrid | null;
function normalizeCellGrid(
  raw: unknown,
  kind: 'align' | 'valign',
): CellAlignGrid | CellValignGrid | null {
  if (kind === 'align') {
    if (!isValidCellGrid(raw, ['left', 'center', 'right'])) return null;
    const grid: CellAlignGrid = raw.map((row) =>
      row.map((entry) =>
        entry === 'left' || entry === 'center' || entry === 'right' ? entry : null,
      ),
    );
    return grid.some((row) => row.some((entry) => entry !== null)) ? grid : null;
  }
  if (!isValidCellGrid(raw, ['top', 'middle', 'bottom'])) return null;
  const grid: CellValignGrid = raw.map((row) =>
    row.map((entry) => (entry === 'top' || entry === 'bottom' ? entry : null)),
  );
  return grid.some((row) => row.some((entry) => entry !== null)) ? grid : null;
}

/** Normalise a per-cell horizontal alignment grid (null when empty/invalid). */
export function normalizeCellAligns(raw: unknown): CellAlignGrid | null {
  return normalizeCellGrid(raw, 'align');
}

/** Normalise a per-cell vertical alignment grid (null when empty/invalid). */
export function normalizeCellValigns(raw: unknown): CellValignGrid | null {
  return normalizeCellGrid(raw, 'valign');
}

const SIDECAR_PATTERN = /^<!-- znotes-table (\{[\s\S]*\}) -->$/;

function isValidSidecarArray(value: unknown): value is Array<number | null> {
  if (!Array.isArray(value)) return false;
  return value.every(
    (entry) =>
      entry === null ||
      (typeof entry === 'number' && Number.isFinite(entry)),
  );
}

/**
 * Render the layout sidecar comment for a table, or `null` when the table has
 * no stored dimensions or alignment overrides (so an untouched table writes no
 * extra bytes).
 *
 * JSON keys appear in a fixed order: `cols`, `rows`, `align`, `valign`.
 */
export function tableSidecarFor(
  colWidths: unknown,
  rowHeights: unknown,
  cellAligns?: unknown,
  cellValigns?: unknown,
  headerRow?: unknown,
): string | null {
  const cols = normalizeColWidths(colWidths);
  const rows = normalizeRowHeights(rowHeights);
  const aligns = normalizeCellAligns(cellAligns);
  const valigns = normalizeCellValigns(cellValigns);
  const headerOff = headerRow === false;
  if (cols === null && rows === null && aligns === null && valigns === null && !headerOff) {
    return null;
  }
  const payload: {
    cols?: DimensionList;
    rows?: DimensionList;
    align?: CellAlignGrid;
    valign?: CellValignGrid;
    header?: boolean;
  } = {};
  if (cols !== null) payload.cols = cols;
  if (rows !== null) payload.rows = rows;
  if (aligns !== null) payload.align = aligns;
  if (valigns !== null) payload.valign = valigns;
  if (headerOff) payload.header = false;
  return `<!-- znotes-table ${JSON.stringify(payload)} -->`;
}

/** Recognise a sidecar comment and return its validated layout. */
export function parseTableSidecar(value: string | null | undefined): TableLayout | null {
  if (typeof value !== 'string') return null;
  const match = SIDECAR_PATTERN.exec(value.trim());
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.cols !== undefined && record.cols !== null && !isValidSidecarArray(record.cols)) {
    return null;
  }
  if (record.rows !== undefined && record.rows !== null && !isValidSidecarArray(record.rows)) {
    return null;
  }
  if (
    record.align !== undefined &&
    record.align !== null &&
    !isValidCellGrid(record.align, ['left', 'center', 'right'])
  ) {
    return null;
  }
  if (
    record.valign !== undefined &&
    record.valign !== null &&
    !isValidCellGrid(record.valign, ['top', 'middle', 'bottom'])
  ) {
    return null;
  }
  if (record.header !== undefined && record.header !== null && typeof record.header !== 'boolean') {
    return null;
  }
  const colWidths = normalizeColWidths(record.cols);
  const rowHeights = normalizeRowHeights(record.rows);
  const cellAligns = normalizeCellAligns(record.align);
  const cellValigns = normalizeCellValigns(record.valign);
  const headerRow = record.header === false ? false : null;
  if (
    colWidths === null &&
    rowHeights === null &&
    cellAligns === null &&
    cellValigns === null &&
    headerRow === null
  ) {
    return null;
  }
  return {
    colWidths,
    rowHeights,
    ...(cellAligns !== null ? { cellAligns } : {}),
    ...(cellValigns !== null ? { cellValigns } : {}),
    ...(headerRow === false ? { headerRow: false } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Clipboard data attributes                                                   */
/* -------------------------------------------------------------------------- */

/** Serialise a dimension list for a `data-*` attribute (null when empty). */
export function dimensionAttr(list: unknown, kind: 'cols' | 'rows'): string | null {
  const normalized =
    kind === 'cols' ? normalizeColWidths(list) : normalizeRowHeights(list);
  return normalized === null ? null : JSON.stringify(normalized);
}

/** Parse a `data-*` dimension attribute copied through clipboard HTML. */
export function parseDimensionAttr(
  raw: string | null | undefined,
  kind: 'cols' | 'rows',
): DimensionList | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return kind === 'cols' ? normalizeColWidths(parsed) : normalizeRowHeights(parsed);
}
