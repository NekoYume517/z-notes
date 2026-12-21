/**
 * Block-level realtime sync model (TypeScript mirror of
 * `crates/znotes-sync/src/block_sync.rs`).
 *
 * Markdown is split into top-level blocks (blank-line separated, never inside
 * fences / `:::` callouts / `<details>`) with exact separators preserved;
 * GFM tables expose cells as sub-units. Different blocks or cells merge
 * without a whole-document conflict; same-block edits fall back to a
 * three-way text merge instead of rolling the note back.
 */

import { textFingerprint } from './textPatch';

export interface BlockNode {
  text: string;
  /** Exact separator following this block (empty for the last block). */
  gapAfter: string;
}

export interface BlockDoc {
  prefix: string;
  nodes: BlockNode[];
  suffix: string;
}

/* -------------------------------------------------------------------------- */
/* Splitting                                                                  */
/* -------------------------------------------------------------------------- */

function fenceOpen(trimmedStart: string): { ch: string; len: number } | null {
  const first = trimmedStart[0];
  if (first !== '`' && first !== '~') return null;
  let run = 0;
  while (run < trimmedStart.length && trimmedStart[run] === first) run += 1;
  if (run < 3) return null;
  if (first === '`' && trimmedStart.slice(run).includes('`')) return null;
  return { ch: first, len: run };
}

function countToken(lower: string, token: string): number {
  let count = 0;
  let from = 0;
  while (true) {
    const found = lower.indexOf(token, from);
    if (found === -1) break;
    const after = found + token.length;
    const next = lower[after] ?? '';
    if (next === '' || next === '>' || next === '/' || /\s/.test(next)) count += 1;
    from = after;
  }
  return count;
}

function updateContainers(
  line: string,
  state: { calloutDepth: number; detailsDepth: number },
): void {
  const trimmed = line.trim();
  if (trimmed.startsWith(':::')) {
    const rest = trimmed.slice(3);
    if (rest.trim() === '') state.calloutDepth = Math.max(0, state.calloutDepth - 1);
    else if (!rest.includes(':::')) state.calloutDepth += 1;
  }
  const lower = trimmed.toLowerCase();
  const opens = countToken(lower, '<details');
  const closes = countToken(lower, '</details');
  if (opens > 0 || closes > 0) {
    state.detailsDepth = Math.max(0, state.detailsDepth + opens - closes);
  }
}

export function parseBlockDoc(text: string): BlockDoc {
  const starts: number[] = [];
  const ends: number[] = [];
  let fence: { ch: string; len: number } | null = null;
  const container = { calloutDepth: 0, detailsDepth: 0 };
  let inBlock = false;
  let blockStart = 0;
  let blockEnd = 0;
  let pos = 0;
  while (pos < text.length) {
    const lineStart = pos;
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 ? text.length : nl;
    const next = nl === -1 ? text.length : nl + 1;
    const line = text.slice(lineStart, lineEnd);
    const trimmedStart = line.replace(/^[ \t]+/, '');
    const blank = /^[ \t\r]*$/.test(line);
    let protectedLine = false;
    if (fence) {
      protectedLine = true;
      if (trimmedStart.startsWith(fence.ch)) {
        let run = 0;
        while (run < trimmedStart.length && trimmedStart[run] === fence.ch) run += 1;
        if (run >= fence.len && trimmedStart.slice(run).trim() === '') fence = null;
      }
    } else {
      if (container.calloutDepth > 0 || container.detailsDepth > 0) protectedLine = true;
      const fo = fenceOpen(trimmedStart);
      if (fo) {
        fence = fo;
        protectedLine = true;
      } else {
        updateContainers(trimmedStart, container);
        if (container.calloutDepth > 0 || container.detailsDepth > 0) protectedLine = true;
      }
    }
    if (blank && !protectedLine) {
      if (inBlock) {
        starts.push(blockStart);
        ends.push(blockEnd);
        inBlock = false;
      }
    } else {
      if (!inBlock) {
        inBlock = true;
        blockStart = lineStart;
      }
      blockEnd = lineEnd;
    }
    pos = next;
    if (nl === -1) break;
  }
  if (inBlock) {
    starts.push(blockStart);
    ends.push(blockEnd);
  }
  if (starts.length === 0) {
    return { prefix: text, nodes: [], suffix: '' };
  }
  const nodes: BlockNode[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const gapAfter =
      i + 1 < starts.length ? text.slice(ends[i], starts[i + 1]) : '';
    nodes.push({ text: text.slice(starts[i], ends[i]), gapAfter });
  }
  return {
    prefix: text.slice(0, starts[0]),
    nodes,
    suffix: text.slice(ends[ends.length - 1]),
  };
}

export function renderBlockDoc(doc: BlockDoc): string {
  if (doc.nodes.length === 0) return '';
  let out = doc.prefix + doc.nodes[0].text;
  for (let i = 0; i < doc.nodes.length - 1; i += 1) {
    const gap = doc.nodes[i].gapAfter === '' ? '\n\n' : doc.nodes[i].gapAfter;
    out += gap + doc.nodes[i + 1].text;
  }
  return out + doc.suffix;
}

export function blockTexts(doc: BlockDoc): string[] {
  return doc.nodes.map((node) => node.text);
}

export function blockHashes(doc: BlockDoc): string[] {
  return doc.nodes.map((node) => textFingerprint(node.text));
}

export function insertBlock(doc: BlockDoc, pos: number, text: string): void {
  const at = Math.min(Math.max(0, pos), doc.nodes.length);
  if (at === doc.nodes.length) {
    const last = doc.nodes[doc.nodes.length - 1];
    if (last && last.gapAfter === '') last.gapAfter = '\n\n';
    doc.nodes.push({ text, gapAfter: '' });
  } else if (at === 0) {
    doc.nodes.unshift({ text, gapAfter: '\n\n' });
  } else {
    const prev = doc.nodes[at - 1];
    const oldGap = prev.gapAfter;
    prev.gapAfter = '\n\n';
    doc.nodes.splice(at, 0, { text, gapAfter: oldGap === '' ? '\n\n' : oldGap });
  }
}

export function removeBlock(doc: BlockDoc, index: number): string | null {
  if (index < 0 || index >= doc.nodes.length) return null;
  const [removed] = doc.nodes.splice(index, 1);
  if (index > 0) {
    const prev = doc.nodes[index - 1];
    prev.gapAfter =
      index < doc.nodes.length
        ? removed.gapAfter === ''
          ? '\n\n'
          : removed.gapAfter
        : '';
  }
  return removed.text;
}

/* -------------------------------------------------------------------------- */
/* Tables                                                                     */
/* -------------------------------------------------------------------------- */

export interface TableBlock {
  header: string[];
  delimiter: string[];
  rows: string[][];
  tail: string;
}

export function splitTableRow(line: string): string[] {
  let body = line.trim();
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|')) {
    let backslashes = 0;
    let i = body.length - 2;
    while (i >= 0 && body[i] === '\\') {
      backslashes += 1;
      i -= 1;
    }
    if (backslashes % 2 === 0) body = body.slice(0, -1);
  }
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\' && body[i + 1] === '|') {
      current += '\\|';
      i += 1;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isDelimiterCell(cell: string): boolean {
  const trimmed = cell.trim();
  if (!trimmed) return false;
  let inner = trimmed;
  if (inner.startsWith(':')) inner = inner.slice(1);
  if (inner.endsWith(':')) inner = inner.slice(0, -1);
  return inner.length > 0 && /^-+$/.test(inner);
}

export function parseTableBlock(block: string): TableBlock | null {
  const lines = block.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (lines.length < 2) return null;
  let tableLines = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.includes('|') && !trimmed.startsWith('<!--')) tableLines += 1;
    else break;
  }
  if (tableLines < 2) return null;
  const header = splitTableRow(lines[0]);
  const delimiter = splitTableRow(lines[1]);
  if (header.length === 0 || delimiter.length !== header.length) return null;
  if (!delimiter.every(isDelimiterCell)) return null;
  const rows: string[][] = [];
  for (let i = 2; i < tableLines; i += 1) {
    const row = splitTableRow(lines[i]);
    if (row.length !== header.length) return null;
    rows.push(row);
  }
  const tail = tableLines < lines.length ? `\n${lines.slice(tableLines).join('\n')}` : '';
  return { header, delimiter, rows, tail };
}

export function tableRowCount(table: TableBlock): number {
  return table.rows.length + 1;
}

export function tableColCount(table: TableBlock): number {
  return table.header.length;
}

export function tableCell(table: TableBlock, row: number, col: number): string | null {
  if (row === 0) return table.header[col] ?? null;
  return table.rows[row - 1]?.[col] ?? null;
}

function formatRow(cells: string[]): string {
  return `| ${cells.map((cell) => cell.trim()).join(' | ')} |`;
}

export function renderTableBlock(table: TableBlock): string {
  const lines = [formatRow(table.header), formatRow(table.delimiter)];
  for (const row of table.rows) lines.push(formatRow(row));
  return lines.join('\n') + table.tail;
}

export function escapeCellPipes(content: string): string {
  let out = '';
  let prevEscape = false;
  for (const ch of content) {
    if (ch === '|' && !prevEscape) out += '\\';
    out += ch;
    prevEscape = ch === '\\' && !prevEscape;
  }
  return out;
}

export function updateTableCell(block: string, row: number, col: number, content: string): string | null {
  const table = parseTableBlock(block);
  if (!table) return null;
  const value = escapeCellPipes(content.trim());
  if (row === 0) {
    if (col < 0 || col >= table.header.length) return null;
    table.header[col] = value;
  } else {
    const target = table.rows[row - 1];
    if (!target || col < 0 || col >= target.length) return null;
    target[col] = value;
  }
  return renderTableBlock(table);
}

export function cellHash(content: string): string {
  return textFingerprint(content.trim());
}

/* -------------------------------------------------------------------------- */
/* Operations                                                                 */
/* -------------------------------------------------------------------------- */

export type BlockOp =
  | { op: 'update'; base_hash: string; content: string; hint?: number }
  | {
      op: 'update_cell';
      base_hash: string;
      row: number;
      col: number;
      base_cell_hash: string;
      content: string;
      hint?: number;
    }
  | {
      op: 'insert';
      after_hash?: string;
      before_hash?: string;
      content: string;
      hint?: number;
    }
  | { op: 'delete'; base_hash: string; hint?: number }
  | {
      op: 'move';
      base_hash: string;
      after_hash?: string;
      before_hash?: string;
      hint?: number;
    };

export type BlockOpResult =
  | {
      status: 'ok';
      index: number;
      hash: string;
      row?: number;
      col?: number;
      cell_hash?: string;
    }
  | {
      status: 'conflict';
      index: number;
      hash: string;
      content: string;
      row?: number;
      col?: number;
      cell_hash?: string;
      cell_content?: string;
    }
  | { status: 'missing'; index?: number };

export function findBlockIndex(blocks: string[], hash: string, hint?: number | null): number | null {
  if (!hash) return null;
  if (hint !== undefined && hint !== null && hint >= 0 && hint < blocks.length) {
    if (textFingerprint(blocks[hint]) === hash) return hint;
  }
  let first: number | null = null;
  for (let i = 0; i < blocks.length; i += 1) {
    if (textFingerprint(blocks[i]) === hash) {
      if (hint !== undefined && hint !== null && i >= hint) return i;
      if (first === null) first = i;
    }
  }
  return first;
}

function findTableIndex(
  blocks: string[],
  baseHash: string,
  hint: number | undefined | null,
  row: number,
  col: number,
  baseCellHash: string,
): number | null {
  const exact = findBlockIndex(blocks, baseHash, hint);
  if (exact !== null && parseTableBlock(blocks[exact])) return exact;
  if (hint !== undefined && hint !== null && hint >= 0 && hint < blocks.length) {
    const table = parseTableBlock(blocks[hint]);
    const cell = table ? tableCell(table, row, col) : null;
    if (cell !== null && cellHash(cell) === baseCellHash) return hint;
  }
  for (let i = 0; i < blocks.length; i += 1) {
    const table = parseTableBlock(blocks[i]);
    const cell = table ? tableCell(table, row, col) : null;
    if (cell !== null && cellHash(cell) === baseCellHash) return i;
  }
  if (hint !== undefined && hint !== null && hint >= 0 && hint < blocks.length) {
    const table = parseTableBlock(blocks[hint]);
    if (table && tableCell(table, row, col) !== null) return hint;
  }
  return null;
}

function insertionIndex(
  blocks: string[],
  afterHash: string | undefined | null,
  beforeHash: string | undefined | null,
  hint: number | undefined | null,
): number {
  if (afterHash) {
    const i = findBlockIndex(blocks, afterHash, null);
    if (i !== null) return i + 1;
  }
  if (beforeHash) {
    const i = findBlockIndex(blocks, beforeHash, null);
    if (i !== null) return i;
  }
  if (hint !== undefined && hint !== null) return Math.min(Math.max(0, hint), blocks.length);
  return blocks.length;
}

export function applyBlockOps(doc: BlockDoc, ops: BlockOp[]): BlockOpResult[] {
  const results: BlockOpResult[] = [];
  for (const op of ops) results.push(applyOneOp(doc, op));
  return results;
}

function applyOneOp(doc: BlockDoc, op: BlockOp): BlockOpResult {
  const blocks = blockTexts(doc);
  if (op.op === 'update') {
    const index = findBlockIndex(blocks, op.base_hash, op.hint);
    if (index !== null) {
      doc.nodes[index].text = op.content;
      return { status: 'ok', index, hash: textFingerprint(op.content) };
    }
    if (op.hint !== undefined && op.hint >= 0 && op.hint < doc.nodes.length) {
      return {
        status: 'conflict',
        index: op.hint,
        hash: textFingerprint(doc.nodes[op.hint].text),
        content: doc.nodes[op.hint].text,
      };
    }
    return { status: 'missing', index: op.hint };
  }
  if (op.op === 'update_cell') {
    const index = findTableIndex(blocks, op.base_hash, op.hint, op.row, op.col, op.base_cell_hash);
    if (index === null) return { status: 'missing', index: op.hint };
    const block = blocks[index];
    const table = parseTableBlock(block);
    const cell = table ? tableCell(table, op.row, op.col) : null;
    if (!table || cell === null) {
      return {
        status: 'conflict',
        index,
        hash: textFingerprint(block),
        content: block,
        row: op.row,
        col: op.col,
      };
    }
    if (cellHash(cell) !== op.base_cell_hash) {
      return {
        status: 'conflict',
        index,
        hash: textFingerprint(block),
        content: block,
        row: op.row,
        col: op.col,
        cell_hash: cellHash(cell),
        cell_content: cell.trim(),
      };
    }
    const updated = updateTableCell(block, op.row, op.col, op.content);
    if (updated === null) {
      return {
        status: 'conflict',
        index,
        hash: textFingerprint(block),
        content: block,
        row: op.row,
        col: op.col,
        cell_hash: cellHash(cell),
        cell_content: cell.trim(),
      };
    }
    doc.nodes[index].text = updated;
    return {
      status: 'ok',
      index,
      hash: textFingerprint(updated),
      row: op.row,
      col: op.col,
      cell_hash: cellHash(op.content),
    };
  }
  if (op.op === 'insert') {
    const pos = insertionIndex(blocks, op.after_hash, op.before_hash, op.hint);
    insertBlock(doc, pos, op.content);
    return { status: 'ok', index: pos, hash: textFingerprint(op.content) };
  }
  if (op.op === 'delete') {
    const index = findBlockIndex(blocks, op.base_hash, op.hint);
    if (index !== null) {
      removeBlock(doc, index);
      return { status: 'ok', index, hash: '' };
    }
    if (op.hint !== undefined && op.hint >= 0 && op.hint < doc.nodes.length) {
      return {
        status: 'conflict',
        index: op.hint,
        hash: textFingerprint(doc.nodes[op.hint].text),
        content: doc.nodes[op.hint].text,
      };
    }
    return { status: 'missing', index: op.hint };
  }
  // move
  const index = findBlockIndex(blocks, op.base_hash, op.hint);
  if (index === null) {
    if (op.hint !== undefined && op.hint >= 0 && op.hint < doc.nodes.length) {
      return {
        status: 'conflict',
        index: op.hint,
        hash: textFingerprint(doc.nodes[op.hint].text),
        content: doc.nodes[op.hint].text,
      };
    }
    return { status: 'missing', index: op.hint };
  }
  const text = removeBlock(doc, index) ?? '';
  const remaining = blockTexts(doc);
  const pos = insertionIndex(remaining, op.after_hash, op.before_hash, null);
  insertBlock(doc, pos, text);
  return { status: 'ok', index: pos, hash: textFingerprint(text) };
}

/* -------------------------------------------------------------------------- */
/* Client diff                                                                */
/* -------------------------------------------------------------------------- */

function lcsMatches(a: string[], b: string[]): Array<[number, number]> | null {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return [];
  if (n * m > 4_000_000) return null;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * w + j] =
        a[i] === b[j]
          ? dp[(i + 1) * w + j + 1] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const out: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i += 1;
    else j += 1;
  }
  return out;
}

export function diffBlocks(baseline: string[], local: string[]): BlockOp[] {
  const baseHashes = baseline.map((b) => textFingerprint(b));
  const localHashes = local.map((b) => textFingerprint(b));
  const matches = lcsMatches(baseHashes, localHashes) ?? [];
  const ops: BlockOp[] = [];
  let bi = 0;
  let li = 0;
  let anchorAfter: string | undefined;

  const flushSegment = (
    bFrom: number,
    bTo: number,
    lFrom: number,
    lTo: number,
    nextMatchHash: string | undefined,
  ): void => {
    const bLen = bTo - bFrom;
    const lLen = lTo - lFrom;
    if (bLen === 0 && lLen === 0) return;
    if (bLen === lLen) {
      for (let k = 0; k < bLen; k += 1) {
        if (baseHashes[bFrom + k] === localHashes[lFrom + k]) {
          anchorAfter = localHashes[lFrom + k];
          continue;
        }
        const baseBlock = baseline[bFrom + k];
        const localBlock = local[lFrom + k];
        const baseHash = baseHashes[bFrom + k];
        const baseTable = parseTableBlock(baseBlock);
        const localTable = parseTableBlock(localBlock);
        let emitted = false;
        if (
          baseTable &&
          localTable &&
          baseTable.header.length === localTable.header.length &&
          baseTable.rows.length === localTable.rows.length &&
          baseTable.delimiter.join('|') === localTable.delimiter.join('|') &&
          baseTable.tail === localTable.tail
        ) {
          const changes: BlockOp[] = [];
          for (let row = 0; row < tableRowCount(baseTable); row += 1) {
            for (let col = 0; col < tableColCount(baseTable); col += 1) {
              const bcell = tableCell(baseTable, row, col) ?? '';
              const lcell = tableCell(localTable, row, col) ?? '';
              if (bcell.trim() !== lcell.trim()) {
                changes.push({
                  op: 'update_cell',
                  base_hash: baseHash,
                  row,
                  col,
                  base_cell_hash: cellHash(bcell),
                  content: lcell.trim(),
                  hint: bFrom + k,
                });
              }
            }
          }
          if (changes.length > 0) {
            ops.push(...changes);
            emitted = true;
          }
        }
        if (!emitted) {
          ops.push({ op: 'update', base_hash: baseHash, content: localBlock, hint: bFrom + k });
        }
        anchorAfter = localHashes[lFrom + k];
      }
      return;
    }
    for (let k = 0; k < bLen; k += 1) {
      ops.push({ op: 'delete', base_hash: baseHashes[bFrom + k], hint: bFrom + k });
    }
    for (let k = 0; k < lLen; k += 1) {
      const content = local[lFrom + k];
      if (anchorAfter !== undefined) {
        ops.push({ op: 'insert', after_hash: anchorAfter, content });
      } else {
        ops.push({
          op: 'insert',
          before_hash: nextMatchHash,
          content,
          hint: 0,
        });
      }
      anchorAfter = localHashes[lFrom + k];
    }
  };

  for (const [matchB, matchL] of matches) {
    flushSegment(bi, matchB, li, matchL, localHashes[matchL]);
    anchorAfter = localHashes[matchL];
    bi = matchB + 1;
    li = matchL + 1;
  }
  flushSegment(bi, baseline.length, li, local.length, undefined);
  return ops;
}

/* -------------------------------------------------------------------------- */
/* Remote apply                                                               */
/* -------------------------------------------------------------------------- */

export interface RemoteApplyOutcome {
  localChanged: boolean;
  needResync: boolean;
  conflicts: number;
}

export function applyRemoteOps(
  localDoc: BlockDoc,
  baseline: string[],
  ops: BlockOp[],
): RemoteApplyOutcome {
  const outcome: RemoteApplyOutcome = { localChanged: false, needResync: false, conflicts: 0 };
  for (const op of ops) {
    if (op.op === 'update') {
      const baseIndex = findBlockIndex(baseline, op.base_hash, op.hint);
      const baseContent = baseIndex !== null ? baseline[baseIndex] : null;
      if (baseIndex === null) {
        // Stale/out-of-order or missed frame: never overwrite the local block.
        const localTexts = blockTexts(localDoc);
        const already =
          localTexts.includes(op.content) ||
          baseline.includes(op.content) ||
          (op.hint !== undefined && localTexts[op.hint] === op.content);
        if (!already) outcome.needResync = true;
        continue;
      }
      baseline[baseIndex] = op.content;
      const localTexts = blockTexts(localDoc);
      let localIndex = findBlockIndex(localTexts, op.base_hash, op.hint);
      if (localIndex === null && op.hint !== undefined && op.hint >= 0 && op.hint < localTexts.length) {
        localIndex = op.hint;
      }
      if (localIndex === null && baseIndex < localDoc.nodes.length) localIndex = baseIndex;
      if (localIndex !== null) {
        const localBlock = localDoc.nodes[localIndex].text;
        if (localBlock === op.content) {
          // already equal
        } else if (localBlock === baseContent) {
          localDoc.nodes[localIndex].text = op.content;
          outcome.localChanged = true;
        } else {
          const { text: merged, conflict } = mergeBlockText(baseContent ?? '', localBlock, op.content);
          if (conflict) outcome.conflicts += 1;
          if (merged !== localBlock) {
            localDoc.nodes[localIndex].text = merged;
            outcome.localChanged = true;
          }
        }
      } else {
        outcome.needResync = true;
      }
      continue;
    }
    if (op.op === 'update_cell') {
      const baseBlock =
        baseline.find((b) => textFingerprint(b) === op.base_hash) ?? null;
      const baseTable = baseBlock ? parseTableBlock(baseBlock) : null;
      const baseCell = baseTable ? tableCell(baseTable, op.row, op.col) : null;
      const baseIndex = findTableIndex(baseline, op.base_hash, op.hint, op.row, op.col, op.base_cell_hash);
      if (baseIndex !== null) {
        const updated = updateTableCell(baseline[baseIndex], op.row, op.col, op.content);
        if (updated !== null) baseline[baseIndex] = updated;
        else {
          outcome.needResync = true;
          continue;
        }
      } else {
        // Baseline no longer holds the op's base table: ignore it only when
        // the cell already carries the new value, otherwise resync.
        const already = baseline.some((b) => {
          const table = parseTableBlock(b);
          const cell = table ? tableCell(table, op.row, op.col) : null;
          return cell !== null && cellHash(cell) === cellHash(op.content);
        });
        if (!already) outcome.needResync = true;
        continue;
      }
      const localTexts = blockTexts(localDoc);
      const localIndex = findTableIndex(localTexts, op.base_hash, op.hint, op.row, op.col, op.base_cell_hash);
      if (localIndex !== null) {
        const block = localDoc.nodes[localIndex].text;
        const table = parseTableBlock(block);
        const localCell = table ? tableCell(table, op.row, op.col) : null;
        if (!table || localCell === null) {
          outcome.needResync = true;
          continue;
        }
        if (localCell.trim() === op.content.trim()) {
          // already applied
        } else if (cellHash(localCell) === op.base_cell_hash) {
          const updated = updateTableCell(block, op.row, op.col, op.content);
          if (updated !== null) {
            localDoc.nodes[localIndex].text = updated;
            outcome.localChanged = true;
          }
        } else {
          const { text: merged, conflict } = mergeBlockText(baseCell ?? '', localCell, op.content);
          if (conflict) outcome.conflicts += 1;
          if (merged !== localCell.trim()) {
            const updated = updateTableCell(block, op.row, op.col, merged);
            if (updated !== null) {
              localDoc.nodes[localIndex].text = updated;
              outcome.localChanged = true;
            }
          }
        }
      } else if (!outcome.needResync) {
        outcome.needResync = true;
      }
      continue;
    }
    if (op.op === 'insert') {
      const localTexts = blockTexts(localDoc);
      const posLocal = insertionIndex(localTexts, op.after_hash, op.before_hash, op.hint);
      insertBlock(localDoc, posLocal, op.content);
      outcome.localChanged = true;
      const posBase = insertionIndex(baseline, op.after_hash, op.before_hash, op.hint);
      baseline.splice(posBase, 0, op.content);
      continue;
    }
    if (op.op === 'delete') {
      const localTexts = blockTexts(localDoc);
      const localIndex = findBlockIndex(localTexts, op.base_hash, op.hint);
      if (localIndex !== null) {
        removeBlock(localDoc, localIndex);
        outcome.localChanged = true;
      }
      const baseIndex = findBlockIndex(baseline, op.base_hash, op.hint);
      if (baseIndex !== null) baseline.splice(baseIndex, 1);
      else if (op.hint === undefined || op.hint >= baseline.length) outcome.needResync = true;
      else outcome.needResync = true;
      continue;
    }
    // move
    const localTexts = blockTexts(localDoc);
    const localIndex = findBlockIndex(localTexts, op.base_hash, op.hint);
    if (localIndex !== null) {
      const text = removeBlock(localDoc, localIndex) ?? '';
      const remaining = blockTexts(localDoc);
      const pos = insertionIndex(remaining, op.after_hash, op.before_hash, null);
      insertBlock(localDoc, pos, text);
      outcome.localChanged = true;
    } else {
      outcome.needResync = true;
    }
    const baseIndex = findBlockIndex(baseline, op.base_hash, op.hint);
    if (baseIndex !== null) {
      const [text] = baseline.splice(baseIndex, 1);
      const pos = insertionIndex(baseline, op.after_hash, op.before_hash, null);
      baseline.splice(pos, 0, text);
    } else {
      outcome.needResync = true;
    }
  }
  return outcome;
}

/* -------------------------------------------------------------------------- */
/* Three-way merge                                                            */
/* -------------------------------------------------------------------------- */

interface Hunk {
  baseStart: number;
  baseEnd: number;
  lines: string[];
}

function diffHunks(base: string[], side: string[]): Hunk[] {
  const n = base.length;
  const m = side.length;
  let prefix = 0;
  while (prefix < n && prefix < m && base[prefix] === side[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    base[n - 1 - suffix] === side[m - 1 - suffix]
  ) {
    suffix += 1;
  }
  const baseMid = n - prefix - suffix;
  const sideMid = m - prefix - suffix;
  if (baseMid === 0 && sideMid === 0) return [];
  if (baseMid === 0 || sideMid === 0 || baseMid * sideMid > 4_000_000) {
    return [{ baseStart: prefix, baseEnd: prefix + baseMid, lines: side.slice(prefix, prefix + sideMid) }];
  }
  const a = base.slice(prefix, n - suffix);
  const b = side.slice(prefix, m - suffix);
  const w = sideMid + 1;
  const dp = new Uint32Array((baseMid + 1) * w);
  for (let i = baseMid - 1; i >= 0; i -= 1) {
    for (let j = sideMid - 1; j >= 0; j -= 1) {
      dp[i * w + j] =
        a[i] === b[j]
          ? dp[(i + 1) * w + j + 1] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const hunks: Hunk[] = [];
  let basePos = 0;
  let sidePos = 0;
  let i = 0;
  let j = 0;
  while (i < baseMid && j < sideMid) {
    if (a[i] === b[j]) {
      if (i > basePos || j > sidePos) {
        hunks.push({
          baseStart: prefix + basePos,
          baseEnd: prefix + i,
          lines: b.slice(sidePos, j),
        });
      }
      i += 1;
      j += 1;
      basePos = i;
      sidePos = j;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i += 1;
    else j += 1;
  }
  if (basePos < baseMid || sidePos < sideMid) {
    hunks.push({
      baseStart: prefix + basePos,
      baseEnd: prefix + baseMid,
      lines: b.slice(sidePos, sideMid),
    });
  }
  return hunks;
}

function singleEdit(base: string[], side: string[]): { start: number; end: number; insert: string[] } {
  let prefix = 0;
  while (prefix < base.length && prefix < side.length && base[prefix] === side[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < base.length - prefix &&
    suffix < side.length - prefix &&
    base[base.length - 1 - suffix] === side[side.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    start: prefix,
    end: base.length - suffix,
    insert: side.slice(prefix, side.length - suffix),
  };
}

function applyTwoEdits(
  base: string[],
  a: { start: number; end: number; insert: string[] },
  b: { start: number; end: number; insert: string[] },
): string | null {
  const edits = [a, b].sort((x, y) => x.start - y.start);
  if (edits[0].end > edits[1].start) return null;
  let out = '';
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) return null;
    out += base.slice(cursor, edit.start).join('') + edit.insert.join('');
    cursor = edit.end;
  }
  out += base.slice(cursor).join('');
  return out;
}

function mergeSingleLine(base: string, local: string, remote: string): { text: string; conflict: boolean } {
  if (local === remote) return { text: local, conflict: false };
  if (remote === base) return { text: local, conflict: false };
  if (local === base) return { text: remote, conflict: false };
  const baseChars = [...base];
  const localChars = [...local];
  const remoteChars = [...remote];
  const le = singleEdit(baseChars, localChars);
  const re = singleEdit(baseChars, remoteChars);
  const lInsert = le.start === le.end;
  const rInsert = re.start === re.end;
  if (lInsert && rInsert) {
    if (le.start === re.start) {
      return {
        text: baseChars.slice(0, le.start).join('') + le.insert.join('') + re.insert.join('') + baseChars.slice(le.start).join(''),
        conflict: false,
      };
    }
    const combined = applyTwoEdits(baseChars, le, re);
    return combined !== null ? { text: combined, conflict: false } : { text: local, conflict: true };
  }
  if (le.end <= re.start || re.end <= le.start) {
    const combined = applyTwoEdits(baseChars, le, re);
    return combined !== null ? { text: combined, conflict: false } : { text: local, conflict: true };
  }
  return { text: local, conflict: true };
}

export function mergeBlockText(
  base: string,
  local: string,
  remote: string,
): { text: string; conflict: boolean } {
  if (local === remote) return { text: local, conflict: false };
  if (remote === base) return { text: local, conflict: false };
  if (local === base) return { text: remote, conflict: false };
  if (!base.includes('\n') && !local.includes('\n') && !remote.includes('\n')) {
    return mergeSingleLine(base, local, remote);
  }
  const eol =
    base.includes('\r\n') || local.includes('\r\n') || remote.includes('\r\n') ? '\r\n' : '\n';
  const split = (s: string): string[] =>
    s === '' ? [] : s.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const baseLines = split(base);
  const localLines = split(local);
  const remoteLines = split(remote);
  const localHunks = diffHunks(baseLines, localLines);
  const remoteHunks = diffHunks(baseLines, remoteLines);
  let conflict = false;
  const merged: string[] = [];
  let cursor = 0;
  while (cursor <= baseLines.length) {
    for (const h of localHunks) {
      if (h.baseStart === cursor && h.baseEnd === cursor) merged.push(...h.lines);
    }
    for (const h of remoteHunks) {
      if (h.baseStart === cursor && h.baseEnd === cursor) merged.push(...h.lines);
    }
    if (cursor === baseLines.length) break;
    const lh = localHunks.find((h) => h.baseStart <= cursor && cursor < h.baseEnd);
    const rh = remoteHunks.find((h) => h.baseStart <= cursor && cursor < h.baseEnd);
    if (!lh && !rh) {
      merged.push(baseLines[cursor]);
      cursor += 1;
    } else if (lh && !rh) {
      if (lh.baseStart === cursor) merged.push(...lh.lines);
      cursor = Math.max(lh.baseEnd, cursor + 1);
    } else if (!lh && rh) {
      if (rh.baseStart === cursor) merged.push(...rh.lines);
      cursor = Math.max(rh.baseEnd, cursor + 1);
    } else if (lh && rh) {
      const sameRange = lh.baseStart === rh.baseStart && lh.baseEnd === rh.baseEnd;
      const singleLine =
        lh.baseEnd === lh.baseStart + 1 &&
        rh.baseEnd === rh.baseStart + 1 &&
        lh.lines.length <= 1 &&
        rh.lines.length <= 1;
      if (sameRange && singleLine) {
        const res = mergeSingleLine(
          baseLines[lh.baseStart],
          lh.lines[0] ?? '',
          rh.lines[0] ?? '',
        );
        if (res.conflict) conflict = true;
        merged.push(res.text);
        cursor = lh.baseEnd;
      } else if (lh.baseStart === cursor || rh.baseStart === cursor) {
        conflict = true;
        if (lh.baseStart === cursor) merged.push(...lh.lines);
        cursor = Math.max(lh.baseEnd, rh.baseEnd, cursor + 1);
      } else {
        cursor += 1;
      }
    }
  }
  return { text: merged.join(eol), conflict };
}
