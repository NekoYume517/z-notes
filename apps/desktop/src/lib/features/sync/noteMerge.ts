/**
 * Line-level three-way merge for note Markdown bodies.
 *
 * Used by the realtime note-text channel on both the desktop and the browser:
 * when a local edit (`local`, based on `base`) collides with a remote edit
 * (`remote`), both sides are merged line by line so unrelated concurrent edits
 * survive. The rules are deliberately simple and deterministic:
 *
 * * identical texts return immediately;
 * * a side that did not change from `base` yields the other side's text;
 * * without a base (no prior server copy), the newer timestamp wins
 *   (ties keep the remote copy);
 * * otherwise each side's edits are diffed against `base` by line (LCS) into
 *   change blocks; non-overlapping blocks from both sides are applied;
 * * when blocks overlap on the same base lines, the side with the newer
 *   timestamp wins (ties keep the remote copy).
 *
 * Lines keep their own endings (LF, CRLF or a lone CR) and a missing final
 * newline is preserved, so a merge never reformats lines it did not change.
 */

interface Line {
  /** Line content without its terminator. */
  text: string;
  /** `\n`, `\r\n`, `\r`, or `''` for a final line with no newline. */
  eol: string;
}

interface Hunk {
  /** Base line range replaced by this hunk (empty range = insertion). */
  baseStart: number;
  baseEnd: number;
  /** Replacement lines from the edited side. */
  lines: Line[];
}

/** LCS table cell cap: beyond this the middle is treated as one changed block. */
const MAX_LCS_CELLS = 4_000_000;

function parseLines(text: string): Line[] {
  if (text === '') return [];
  const lines: Line[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      lines.push({ text: text.slice(start, i), eol: '\n' });
      start = i + 1;
    } else if (code === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        lines.push({ text: text.slice(start, i), eol: '\r\n' });
        i += 1;
      } else {
        lines.push({ text: text.slice(start, i), eol: '\r' });
      }
      start = i + 1;
    }
  }
  if (start < text.length) lines.push({ text: text.slice(start), eol: '' });
  return lines;
}

/**
 * LCS alignment of two line arrays (compared by content, so a line-ending
 * change alone is not treated as an edit). Returns `null` when the table
 * would be too large; the caller then treats the middle as one changed block.
 */
function lcsMatches(a: readonly Line[], b: readonly Line[]): Array<[number, number]> | null {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return [];
  if (n * m > MAX_LCS_CELLS) return null;
  const w = m + 1;
  // Values never exceed min(n, m) ≤ sqrt(MAX_LCS_CELLS) < 65536 under the cap.
  const dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (a[i].text === b[j].text) {
        dp[i * w + j] = dp[(i + 1) * w + j + 1] + 1;
      } else {
        const down = dp[(i + 1) * w + j];
        const right = dp[i * w + j + 1];
        dp[i * w + j] = down >= right ? down : right;
      }
    }
  }
  const out: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i].text === b[j].text) {
      out.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return out;
}

/** Change blocks turning `base` into `side`, in base line coordinates. */
function diffHunks(base: readonly Line[], side: readonly Line[]): Hunk[] {
  const n = base.length;
  const m = side.length;
  let prefix = 0;
  while (prefix < n && prefix < m && base[prefix].text === side[prefix].text) prefix += 1;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    base[n - 1 - suffix].text === side[m - 1 - suffix].text
  ) {
    suffix += 1;
  }
  const baseMiddle = n - prefix - suffix;
  const sideMiddle = m - prefix - suffix;
  if (baseMiddle === 0 && sideMiddle === 0) return [];
  if (baseMiddle === 0 || sideMiddle === 0) {
    return [
      {
        baseStart: prefix,
        baseEnd: prefix + baseMiddle,
        lines: side.slice(prefix, prefix + sideMiddle),
      },
    ];
  }
  const a = base.slice(prefix, n - suffix);
  const b = side.slice(prefix, m - suffix);
  const matches = lcsMatches(a, b);
  if (matches === null) {
    return [
      { baseStart: prefix, baseEnd: n - suffix, lines: side.slice(prefix, m - suffix) },
    ];
  }
  const hunks: Hunk[] = [];
  let basePos = 0;
  let sidePos = 0;
  for (const [matchBase, matchSide] of matches) {
    if (matchBase > basePos || matchSide > sidePos) {
      hunks.push({
        baseStart: prefix + basePos,
        baseEnd: prefix + matchBase,
        lines: side.slice(prefix + sidePos, prefix + matchSide),
      });
    }
    basePos = matchBase + 1;
    sidePos = matchSide + 1;
  }
  if (basePos < baseMiddle || sidePos < sideMiddle) {
    hunks.push({
      baseStart: prefix + basePos,
      baseEnd: prefix + baseMiddle,
      lines: side.slice(prefix + sidePos, prefix + sideMiddle),
    });
  }
  return hunks;
}

/**
 * Whether two change blocks touch the same base content.
 *
 * Two insertions (even at the same position) never conflict: both are kept, so
 * two people appending different lines at the end of a note both survive. An
 * insertion at the boundary of a replaced range is applied before/after that
 * range rather than treated as a conflict; only an insertion strictly inside a
 * multi-line replacement conflicts with it.
 */
function overlaps(a: Hunk, b: Hunk): boolean {
  const aInsert = a.baseStart === a.baseEnd;
  const bInsert = b.baseStart === b.baseEnd;
  if (aInsert && bInsert) return false;
  if (aInsert) return b.baseStart < a.baseStart && a.baseStart < b.baseEnd;
  if (bInsert) return a.baseStart < b.baseStart && b.baseStart < a.baseEnd;
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}

function firstEol(lines: readonly Line[]): string {
  for (const line of lines) {
    if (line.eol !== '') return line.eol;
  }
  return '';
}

function joinLines(lines: readonly Line[], fallbackEol: string): string {
  let out = '';
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    out += line.text;
    if (line.eol !== '') out += line.eol;
    else if (index < lines.length - 1) out += fallbackEol;
  }
  return out;
}

/**
 * Merge a local and a remote note body against a common base.
 *
 * `localUpdatedAt` / `remoteUpdatedAt` are ISO-8601 strings; the newer one
 * wins an unresolvable conflict, with ties favouring the remote copy.
 */
export function mergeNoteText(
  base: string | null,
  local: string,
  remote: string,
  localUpdatedAt: string,
  remoteUpdatedAt: string,
): string {
  if (local === remote) return local;
  if (base === null) return localUpdatedAt > remoteUpdatedAt ? local : remote;
  if (remote === base) return local;
  if (local === base) return remote;

  const localNewer = localUpdatedAt > remoteUpdatedAt;
  const baseLines = parseLines(base);
  const localLines = parseLines(local);
  const remoteLines = parseLines(remote);
  const localHunks = diffHunks(baseLines, localLines);
  const remoteHunks = diffHunks(baseLines, remoteLines);

  const keptLocal = localNewer
    ? localHunks
    : localHunks.filter((hunk) => !remoteHunks.some((other) => overlaps(hunk, other)));
  const keptRemote = localNewer
    ? remoteHunks.filter((hunk) => !localHunks.some((other) => overlaps(hunk, other)))
    : remoteHunks;

  const localInserts = new Map<number, Line[]>();
  const remoteInserts = new Map<number, Line[]>();
  const replaceAt = new Map<number, Hunk>();
  for (const hunk of keptLocal) {
    if (hunk.baseStart === hunk.baseEnd) {
      const list = localInserts.get(hunk.baseStart) ?? [];
      list.push(...hunk.lines);
      localInserts.set(hunk.baseStart, list);
    } else {
      replaceAt.set(hunk.baseStart, hunk);
    }
  }
  for (const hunk of keptRemote) {
    if (hunk.baseStart === hunk.baseEnd) {
      const list = remoteInserts.get(hunk.baseStart) ?? [];
      list.push(...hunk.lines);
      remoteInserts.set(hunk.baseStart, list);
    } else {
      // A local replacement at the same start would have conflicted and one
      // side dropped above; the surviving hunk owns this base range.
      if (!replaceAt.has(hunk.baseStart)) replaceAt.set(hunk.baseStart, hunk);
    }
  }

  const merged: Line[] = [];
  let cursor = 0;
  while (cursor <= baseLines.length) {
    const localInsert = localInserts.get(cursor);
    if (localInsert) merged.push(...localInsert);
    const remoteInsert = remoteInserts.get(cursor);
    if (remoteInsert) merged.push(...remoteInsert);
    if (cursor === baseLines.length) break;
    const replacement = replaceAt.get(cursor);
    if (replacement) {
      merged.push(...replacement.lines);
      cursor = Math.max(cursor + 1, replacement.baseEnd);
      continue;
    }
    merged.push(baseLines[cursor]);
    cursor += 1;
  }

  const fallbackEol =
    firstEol(baseLines) || firstEol(localLines) || firstEol(remoteLines) || '\n';
  return joinLines(merged, fallbackEol);
}
