import { describe, expect, it } from 'vitest';

import { mergeNoteText } from './noteMerge';

const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-01-02T00:00:00.000Z';

describe('mergeNoteText', () => {
  it('returns the text when both sides are identical', () => {
    expect(mergeNoteText('base', 'same', 'same', OLD, NEW)).toBe('same');
  });

  it('takes the local text when the remote side did not change', () => {
    expect(mergeNoteText('a\nb\n', 'a\nb\nlocal\n', 'a\nb\n', OLD, NEW)).toBe('a\nb\nlocal\n');
  });

  it('takes the remote text when the local side did not change', () => {
    expect(mergeNoteText('a\nb\n', 'a\nb\n', 'a\nb\nremote\n', NEW, OLD)).toBe('a\nb\nremote\n');
  });

  it('merges non-overlapping changes from both sides', () => {
    const base = 'line1\nline2\nline3\nline4\n';
    const local = 'LINE1\nline2\nline3\nline4\n';
    const remote = 'line1\nline2\nline3\nLINE4\n';
    expect(mergeNoteText(base, local, remote, OLD, NEW)).toBe('LINE1\nline2\nline3\nLINE4\n');
  });

  it('merges a change on one side with a deletion on the other', () => {
    const base = 'a\nb\nc\nd\n';
    const local = 'A\nb\nc\nd\n';
    const remote = 'a\nc\nd\n';
    expect(mergeNoteText(base, local, remote, OLD, NEW)).toBe('A\nc\nd\n');
  });

  it('keeps both lines when each side appends a different line at the end', () => {
    const base = 'a\nb\n';
    const merged = mergeNoteText(base, 'a\nb\nlocal-end\n', 'a\nb\nremote-end\n', OLD, NEW);
    expect(merged).toContain('local-end\n');
    expect(merged).toContain('remote-end\n');
    expect(merged).toBe('a\nb\nlocal-end\nremote-end\n');
    // Same result regardless of which side is newer (both edits are kept).
    expect(mergeNoteText(base, 'a\nb\nlocal-end\n', 'a\nb\nremote-end\n', NEW, OLD)).toBe(
      'a\nb\nlocal-end\nremote-end\n',
    );
  });

  it('lets the newer local side win an overlapping change', () => {
    const base = 'a\nb\nc\n';
    const local = 'a\nLOCAL\nc\n';
    const remote = 'a\nREMOTE\nc\n';
    expect(mergeNoteText(base, local, remote, NEW, OLD)).toBe('a\nLOCAL\nc\n');
  });

  it('lets the newer remote side win an overlapping change', () => {
    const base = 'a\nb\nc\n';
    const local = 'a\nLOCAL\nc\n';
    const remote = 'a\nREMOTE\nc\n';
    expect(mergeNoteText(base, local, remote, OLD, NEW)).toBe('a\nREMOTE\nc\n');
  });

  it('favours the remote side when timestamps tie', () => {
    const base = 'a\nb\nc\n';
    expect(mergeNoteText(base, 'a\nLOCAL\nc\n', 'a\nREMOTE\nc\n', OLD, OLD)).toBe('a\nREMOTE\nc\n');
  });

  it('keeps unrelated edits around an overlapping conflict', () => {
    const base = 'one\ntwo\nthree\nfour\nfive\n';
    const local = 'ONE\ntwo\nLOCAL\nfour\nfive\n';
    const remote = 'one\ntwo\nREMOTE\nfour\nFIVE\n';
    // `three` conflicts (remote newer wins); `one` and `five` merge cleanly.
    expect(mergeNoteText(base, local, remote, OLD, NEW)).toBe('ONE\ntwo\nREMOTE\nfour\nFIVE\n');
  });

  it('without a base takes the newer side and favours remote on ties', () => {
    expect(mergeNoteText(null, 'local', 'remote', NEW, OLD)).toBe('local');
    expect(mergeNoteText(null, 'local', 'remote', OLD, NEW)).toBe('remote');
    expect(mergeNoteText(null, 'local', 'remote', OLD, OLD)).toBe('remote');
  });

  it('preserves CRLF line endings in merged output', () => {
    const base = 'line1\r\nline2\r\nline3\r\n';
    const local = 'LINE1\r\nline2\r\nline3\r\n';
    const remote = 'line1\r\nline2\r\nline3\r\nLINE3\r\n';
    expect(mergeNoteText(base, local, remote, OLD, NEW)).toBe(
      'LINE1\r\nline2\r\nline3\r\nLINE3\r\n',
    );
  });

  it('preserves a missing trailing newline and merges appended lines', () => {
    const base = 'a\nb';
    const local = 'a\nb\nlocal\n';
    const remote = 'A\nb\nremote\n';
    const merged = mergeNoteText(base, local, remote, OLD, NEW);
    expect(merged).toBe('A\nb\nlocal\nremote\n');
    expect(merged.endsWith('\n')).toBe(true);
  });

  it('keeps the missing trailing newline when the final line is unchanged content', () => {
    const base = 'a\nb\nc';
    const local = 'A\nb\nc';
    const remote = 'a\nb\nC';
    expect(mergeNoteText(base, local, remote, OLD, NEW)).toBe('A\nb\nC');
  });

  it('treats a base equal to the local text as a pure remote edit', () => {
    const base = '';
    expect(mergeNoteText(base, '', 'fresh body\n', OLD, NEW)).toBe('fresh body\n');
  });
});
