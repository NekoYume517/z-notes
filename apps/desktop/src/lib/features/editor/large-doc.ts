/**
 * Large-note guard rails (N59).
 *
 * Opening a very large note is the one path where the editor can freeze the
 * window before the user sees anything: the shell has to read every block,
 * join them into Markdown and parse the whole text into a ProseMirror
 * document. Benchmark numbers (docs/BENCHMARK.md, 2026-12-10):
 *
 * | body     | read (`get_note`) | frontend parse |
 * |----------|------------------:|---------------:|
 * | 120 KB   |              6 ms |          17 ms |
 * | 1 MB     |             44 ms |         133 ms |
 * | 5 MB     |            377 ms |         813 ms |
 *
 * So 1 MB is "slow but usable" and 5 MB is "freeze on open". This module is
 * the single, dependency-free place that decides:
 *
 * * **>`LARGE_DOC_BYTES` (1 MiB) or >`LARGE_DOC_LINES` (5000)** — the editor
 *   shows a non-blocking banner and offers to switch to Markdown source mode;
 * * **>`HUGE_DOC_BYTES` (5 MiB)** — the shell must **not** parse the whole
 *   Markdown body into an editor document. It opens the note directly in the
 *   source view (CodeMirror handles multi-megabyte text far better) and shows
 *   the banner there.
 *
 * Keeping this pure (no ProseMirror, no Markdown parser) means the shell can
 * import it into the first-paint bundle for a few hundred bytes, and the
 * decision is unit-testable without paying for a real 5 MB conversion.
 *
 * The thresholds are deliberately strict (`>`): exactly 1 MiB / 5000 lines is
 * still the normal path, matching docs/ARCHITECTURE.md §5.3.
 */

/** Body size that starts the "this note is large" prompt. */
export const LARGE_DOC_BYTES = 1024 * 1024;

/** Line count that starts the "this note is large" prompt. */
export const LARGE_DOC_LINES = 5000;

/** Body size above which the editor must not build a full ProseMirror doc. */
export const HUGE_DOC_BYTES = 5 * 1024 * 1024;

/** How the editor should open a note. */
export type LargeDocLevel = 'none' | 'large' | 'huge';

/** Byte and line size of a note body (Markdown text). */
export interface DocSize {
  bytes: number;
  lines: number;
}

/**
 * UTF-8 byte length of `text`.
 *
 * Implemented by hand instead of `TextEncoder` so it works in every test
 * environment and can scan a 5 MB string (one pass, no 5 MB allocation).
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // A surrogate pair encodes one code point in four bytes.
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Number of lines in `text` (an empty body has zero lines). */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  let offset = text.indexOf('\n');
  while (offset !== -1) {
    lines += 1;
    offset = text.indexOf('\n', offset + 1);
  }
  return lines;
}

/** Measure a note body once; the result feeds {@link classifyDoc}. */
export function measureDoc(text: string): DocSize {
  return { bytes: utf8ByteLength(text), lines: countLines(text) };
}

/**
 * The guard level for a body size.
 *
 * * `huge` — above 5 MiB: open in source mode, never build the whole doc.
 * * `large` — above 1 MiB or 5000 lines: show the prompt, keep editing rich.
 * * `none` — ordinary note.
 */
export function classifyDoc(size: DocSize): LargeDocLevel {
  if (size.bytes > HUGE_DOC_BYTES) return 'huge';
  if (size.bytes > LARGE_DOC_BYTES || size.lines > LARGE_DOC_LINES) return 'large';
  return 'none';
}

/** Whether the note should start in the Markdown source view. */
export function shouldOpenInSourceMode(size: DocSize): boolean {
  return classifyDoc(size) === 'huge';
}

/** Whether the editor should show the large-note banner at all. */
export function shouldPromptLargeDoc(size: DocSize): boolean {
  return classifyDoc(size) !== 'none';
}

/** Human-readable `X.X MB / N 行` summary used by the banner. */
export function largeDocSummary(size: DocSize): string {
  const megabytes = (size.bytes / (1024 * 1024)).toFixed(1);
  return `${megabytes} MB / ${size.lines} 行`;
}

/**
 * The banner sentence, shared by the rich editor and the source view.
 *
 * The source view appends its own "已自动切换到源码模式" note, so this one stays
 * identical for both levels and is what the tests assert.
 */
export function largeDocMessage(level: LargeDocLevel, size: DocSize): string {
  if (level === 'none') return '';
  return `这篇笔记很大（${largeDocSummary(size)}），打开和编辑可能变慢`;
}

/**
 * Search-scope sentence for a >5 MiB body (N59).
 *
 * The index truncation guard (`crates/znotes-core/src/index/body.rs`) only
 * feeds the first 256 KiB of an oversized body to the FTS mirrors. Search
 * surfaces use this sentence when a result set is empty or when such a note is
 * returned, so "not found" is not mistaken for "not in the document".
 */
export const SEARCH_TRUNCATION_HINT = '该笔记正文超过 5MB，仅前 256KB 可搜索';

/** The search-scope hint for a guard level (`''` below the huge threshold). */
export function searchTruncationHint(level: LargeDocLevel): string {
  return level === 'huge' ? SEARCH_TRUNCATION_HINT : '';
}

/* -------------------------------------------------------------------------- */
/* Per-session dismissal                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Notes the user chose to ignore in this app session.
 *
 * Module scope on purpose: the editor component is remounted whenever the
 * note changes (and the source view is keyed separately), so component-local
 * state would resurrect the banner on the next visit. Nothing is persisted —
 * a restart prompts again, which is what "本次会话" means.
 */
const dismissedNoteIds = new Set<number>();

/** Whether the banner was dismissed for `noteId` in this session. */
export function isLargeDocNoticeDismissed(noteId: number): boolean {
  return dismissedNoteIds.has(noteId);
}

/** Remember that `noteId` should not be prompted again this session. */
export function dismissLargeDocNotice(noteId: number): void {
  dismissedNoteIds.add(noteId);
}

/** Clear every dismissal (tests, and a future "reset prompts" action). */
export function resetLargeDocNoticeDismissals(): void {
  dismissedNoteIds.clear();
}
