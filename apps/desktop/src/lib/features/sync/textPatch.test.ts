import { describe, expect, it } from 'vitest';
import {
  applyTextPatch,
  diffTextPatch,
  parseTextPatch,
  textFingerprint,
  type TextPatch,
} from './textPatch';

function roundtrip(base: string, next: string): TextPatch | null {
  const patch = diffTextPatch(base, next);
  if (!patch) return null;
  expect(applyTextPatch(base, patch)).toBe(next);
  return patch;
}

describe('textPatch diff/apply', () => {
  it('returns null for identical texts', () => {
    expect(diffTextPatch('abc', 'abc')).toBeNull();
    expect(diffTextPatch('', '')).toBeNull();
  });

  it('covers insert, delete and replace with UTF-16 offsets', () => {
    expect(roundtrip('hello world', 'hello brave world')).toEqual({
      from: 6,
      delete: 0,
      insert: 'brave ',
    });
    expect(roundtrip('hello brave world', 'hello world')).toEqual({
      from: 6,
      delete: 6,
      insert: '',
    });
    expect(roundtrip('abcde', 'abXYe')).toEqual({ from: 2, delete: 2, insert: 'XY' });
  });

  it('counts Chinese and emoji in UTF-16 code units', () => {
    // 中 = 1 unit, 😀 = 2 units, あ = 1 unit.
    expect(roundtrip('中文😀测试', '中文😀新测试')).toEqual({ from: 4, delete: 0, insert: '新' });
    expect(roundtrip('A😀B', 'AB')).toEqual({ from: 1, delete: 2, insert: '' });
    expect(roundtrip('x😀', 'x🎉')).toEqual({ from: 1, delete: 2, insert: '🎉' });
    // Emoji at the boundary of a removed/inserted run.
    const patch = roundtrip('前😀中', '前🎉🎉中')!;
    expect(applyTextPatch('前😀中', patch)).toBe('前🎉🎉中');
  });

  it('rejects offsets that split a surrogate pair or overflow', () => {
    const base = 'a😀b';
    expect(applyTextPatch(base, { from: 2, delete: 0, insert: 'x' })).toBeNull();
    expect(applyTextPatch(base, { from: 1, delete: 1, insert: 'x' })).toBeNull();
    expect(applyTextPatch(base, { from: 10, delete: 0, insert: 'x' })).toBeNull();
    expect(applyTextPatch(base, { from: 0, delete: -1, insert: 'x' })).toBeNull();
    expect(applyTextPatch(base, { from: 1.5, delete: 0, insert: 'x' })).toBeNull();
    expect(applyTextPatch(base, { from: Number.MAX_SAFE_INTEGER, delete: 1, insert: '' })).toBeNull();
    // Valid boundaries still apply.
    expect(applyTextPatch(base, { from: 3, delete: 1, insert: '!' })).toBe('a😀!');
  });

  it('validates untrusted wire patches', () => {
    expect(parseTextPatch({ from: 1, delete: 2, insert: 'x' })).toEqual({ from: 1, delete: 2, insert: 'x' });
    expect(parseTextPatch({ from: 0, delete: 0, insert: '' })).toEqual({ from: 0, delete: 0, insert: '' });
    expect(parseTextPatch(null)).toBeNull();
    expect(parseTextPatch({ from: -1, delete: 0, insert: '' })).toBeNull();
    expect(parseTextPatch({ from: 1.2, delete: 0, insert: '' })).toBeNull();
    expect(parseTextPatch({ from: 1, delete: '0', insert: '' })).toBeNull();
    expect(parseTextPatch({ from: 1, delete: 0, insert: 5 })).toBeNull();
  });

  it('fingerprints text identically to the Rust helper', () => {
    // Cross-checked with crates/znotes-sync/src/text_patch.rs unit tests.
    expect(textFingerprint('')).toBe('9aa0410ad8994b8c');
    expect(textFingerprint('你好😀')).toBe(textFingerprint('你好😀'));
    expect(textFingerprint('你好😀')).not.toBe(textFingerprint('你好😁'));
    expect(textFingerprint('test')).toHaveLength(16);
  });
});
