/**
 * Large-document guard tests (N59).
 *
 * The decision itself is pure, so it can be tested without ProseMirror or
 * markdown-it. The last block also builds a real 5 MiB body and times the
 * *processing path* the shell runs for it — measuring, classifying and
 * formatting — to prove the huge-note branch never pays for a full document
 * conversion (the shell skips `markdownToEditorDoc` entirely when
 * {@link shouldOpenInSourceMode} is true).
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  HUGE_DOC_BYTES,
  LARGE_DOC_BYTES,
  LARGE_DOC_LINES,
  classifyDoc,
  countLines,
  dismissLargeDocNotice,
  isLargeDocNoticeDismissed,
  largeDocMessage,
  largeDocSummary,
  measureDoc,
  resetLargeDocNoticeDismissals,
  searchTruncationHint,
  SEARCH_TRUNCATION_HINT,
  shouldOpenInSourceMode,
  shouldPromptLargeDoc,
  utf8ByteLength,
  type DocSize,
} from './large-doc';

const MB = 1024 * 1024;

function size(bytes: number, lines = 1): DocSize {
  return { bytes, lines };
}

afterEach(() => {
  resetLargeDocNoticeDismissals();
});

describe('utf8ByteLength / countLines / measureDoc', () => {
  it('counts UTF-8 bytes without allocating an encoder buffer', () => {
    expect(utf8ByteLength('')).toBe(0);
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('中文')).toBe(6);
    expect(utf8ByteLength('é')).toBe(2);
    expect(utf8ByteLength('😀')).toBe(4);
  });

  it('counts lines by newline, with no line for an empty body', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('one')).toBe(1);
    expect(countLines('one\ntwo')).toBe(2);
    expect(countLines('one\ntwo\n')).toBe(3);
  });

  it('measures bytes and lines in one result', () => {
    expect(measureDoc('中文\nabc')).toEqual({ bytes: 10, lines: 2 });
  });
});

describe('classifyDoc thresholds', () => {
  it('treats ordinary notes as no prompt', () => {
    expect(classifyDoc(size(120 * 1024, 3_700))).toBe('none');
    // The thresholds are strict: exactly on the boundary is still normal.
    expect(classifyDoc(size(LARGE_DOC_BYTES, LARGE_DOC_LINES))).toBe('none');
  });

  it('prompts above 1 MiB or above 5000 lines', () => {
    expect(classifyDoc(size(LARGE_DOC_BYTES + 1, 10))).toBe('large');
    expect(classifyDoc(size(2 * 1024, LARGE_DOC_LINES + 1))).toBe('large');
    // 1 MB of one-line data still prompts; both axes are independent.
    expect(classifyDoc(size(1, LARGE_DOC_LINES + 1))).toBe('large');
  });

  it('escalates above 5 MiB to source-mode-only', () => {
    // Exactly 5 MiB is still the "large" prompt, not the hard guard.
    expect(classifyDoc(size(HUGE_DOC_BYTES, 10))).toBe('large');
    expect(classifyDoc(size(HUGE_DOC_BYTES + 1, 10))).toBe('huge');
    expect(shouldOpenInSourceMode(size(HUGE_DOC_BYTES + 1, 10))).toBe(true);
    expect(shouldOpenInSourceMode(size(HUGE_DOC_BYTES, 10))).toBe(false);
  });

  it('maps the level to a prompt decision', () => {
    expect(shouldPromptLargeDoc(size(10, 1))).toBe(false);
    expect(shouldPromptLargeDoc(size(LARGE_DOC_BYTES + 1, 1))).toBe(true);
    expect(shouldPromptLargeDoc(size(HUGE_DOC_BYTES + 1, 1))).toBe(true);
  });
});

describe('banner copy', () => {
  it('formats a one-decimal MB / integer line summary', () => {
    expect(largeDocSummary(size(MB + 300 * 1024, 1234))).toBe('1.3 MB / 1234 行');
    expect(largeDocSummary(size(5.5 * MB, 30_726))).toBe('5.5 MB / 30726 行');
  });

  it('uses the documented sentence for both prompt levels', () => {
    const value = largeDocMessage('large', size(1.5 * MB, 9000));
    expect(value).toBe('这篇笔记很大（1.5 MB / 9000 行），打开和编辑可能变慢');
    expect(largeDocMessage('huge', size(6 * MB, 40_000))).toBe(
      '这篇笔记很大（6.0 MB / 40000 行），打开和编辑可能变慢',
    );
    expect(largeDocMessage('none', size(10, 1))).toBe('');
  });

  it('states the search scope only above the 5 MiB guard', () => {
    expect(SEARCH_TRUNCATION_HINT).toBe('该笔记正文超过 5MB，仅前 256KB 可搜索');
    expect(searchTruncationHint('huge')).toBe(SEARCH_TRUNCATION_HINT);
    expect(searchTruncationHint('large')).toBe('');
    expect(searchTruncationHint('none')).toBe('');
  });
});

describe('per-session dismissal', () => {
  it('remembers dismissed notes and forgets them on reset', () => {
    expect(isLargeDocNoticeDismissed(7)).toBe(false);
    dismissLargeDocNotice(7);
    expect(isLargeDocNoticeDismissed(7)).toBe(true);
    expect(isLargeDocNoticeDismissed(8)).toBe(false);
    resetLargeDocNoticeDismissals();
    expect(isLargeDocNoticeDismissed(7)).toBe(false);
  });
});

/** Build a ~5.5 MiB Markdown body with unique first and last bytes. */
function hugeMarkdown(): string {
  const head = '# 大文档\n\nhead-marker 开头段落。\n';
  const chunk = '本地优先的笔记应用把数据放在用户自己的磁盘上，离线也能完整使用。段落 fillerword\n';
  // `repeat` keeps this O(n); joining an ever-growing array inside a loop
  // would be quadratic and time the test harness instead of the guard.
  const repeats = Math.ceil((HUGE_DOC_BYTES + 512 * 1024) / utf8ByteLength(chunk));
  return `${head}${chunk.repeat(repeats)}\ntail-marker 结尾段落。\n`;
}

describe('the 5 MiB path does no full conversion', () => {
  it('classifies a real 5 MiB body as huge, quickly, without parsing', () => {
    const body = hugeMarkdown();
    expect(utf8ByteLength(body)).toBeGreaterThan(HUGE_DOC_BYTES);

    const started = performance.now();
    const measured = measureDoc(body);
    const level = classifyDoc(measured);
    const openInSource = shouldOpenInSourceMode(measured);
    const message = largeDocMessage(level, measured);
    const elapsed = performance.now() - started;

    expect(measured.bytes).toBeGreaterThan(HUGE_DOC_BYTES);
    expect(level).toBe('huge');
    expect(openInSource).toBe(true);
    expect(message).toContain('打开和编辑可能变慢');
    // The shell's branch decision must be cheap: the 5 MB body is only
    // scanned, never handed to markdown-it / ProseMirror.
    expect(elapsed).toBeLessThan(1000);
  });

  it('keeps the guard module free of the editor/parser runtime', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(resolve(here, './large-doc.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"]prosemirror/);
    expect(source).not.toMatch(/markdown-it/);
    expect(source).not.toMatch(/from ['"]\.\/md\//);
  });

  it('builds a CodeMirror state for the 5.5 MiB body well inside 1 s', async () => {
    // Option (a) of N59 is "open huge notes in source mode": this is the cost
    // the source view itself pays on open (CodeMirror state creation, no DOM),
    // as opposed to the ~813 ms Markdown -> ProseMirror conversion the guard
    // skips.
    const { EditorState } = await import('@codemirror/state');
    const body = hugeMarkdown();
    const started = performance.now();
    const state = EditorState.create({ doc: body });
    const elapsed = performance.now() - started;
    expect(state.doc.length).toBe(body.length);
    expect(elapsed).toBeLessThan(1000);
  });
});
