/**
 * Compact single-replacement text patches (UTF-16 code-unit offsets).
 *
 * Shared by the vault realtime channel (`note-text`) and the share page's
 * `/api/web/sync` socket. Mirrors `crates/znotes-sync/src/text_patch.rs`:
 * offsets match JavaScript string indices (`String.length`), and patches are
 * only computed/applied on code-point boundaries so surrogate pairs are never
 * split.
 */

export interface TextPatch {
  /** UTF-16 offset into the base text where the replacement starts. */
  from: number;
  /** Number of UTF-16 code units removed from the base text. */
  delete: number;
  /** Replacement text (may be empty for a pure deletion). */
  insert: string;
}

/** Validate an untrusted wire value as a `TextPatch`. */
export function parseTextPatch(value: unknown): TextPatch | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { from?: unknown; delete?: unknown; insert?: unknown };
  const from = raw.from;
  const del = raw.delete;
  const insert = raw.insert;
  if (typeof from !== 'number' || !Number.isInteger(from) || from < 0) return null;
  if (typeof del !== 'number' || !Number.isInteger(del) || del < 0) return null;
  if (typeof insert !== 'string') return null;
  return { from, delete: del, insert };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Start index of the code point that ends right before `end` (never below `floor`). */
function prevCodePointStart(text: string, end: number, floor: number): number {
  let start = end - 1;
  if (start > floor) {
    const low = text.charCodeAt(start);
    if (isLowSurrogate(low)) {
      const high = text.charCodeAt(start - 1);
      if (isHighSurrogate(high)) start -= 1;
    }
  }
  return start;
}

/**
 * Compute the smallest single-replacement patch turning `base` into `next`.
 * Returns `null` when the texts are identical.
 */
export function diffTextPatch(base: string, next: string): TextPatch | null {
  if (base === next) return null;
  // Common prefix, compared by code point so surrogate pairs stay intact.
  let start = 0;
  const minLen = Math.min(base.length, next.length);
  while (start < minLen) {
    const a = base.codePointAt(start)!;
    const b = next.codePointAt(start)!;
    if (a !== b) break;
    start += a > 0xffff ? 2 : 1;
  }
  // Common suffix, walked backwards by code point without crossing the prefix.
  let baseEnd = base.length;
  let nextEnd = next.length;
  while (baseEnd > start && nextEnd > start) {
    const bStart = prevCodePointStart(base, baseEnd, start);
    const nStart = prevCodePointStart(next, nextEnd, start);
    const a = base.codePointAt(bStart)!;
    const b = next.codePointAt(nStart)!;
    if (a !== b) break;
    baseEnd = bStart;
    nextEnd = nStart;
  }
  return {
    from: start,
    delete: baseEnd - start,
    insert: next.slice(start, nextEnd),
  };
}

/**
 * Apply `patch` to `base`, returning the patched text. Returns `null` when the
 * offsets are out of range or would split a surrogate pair.
 */
export function applyTextPatch(base: string, patch: TextPatch): string | null {
  const { from, delete: del, insert } = patch;
  if (!Number.isInteger(from) || !Number.isInteger(del) || from < 0 || del < 0) return null;
  const end = from + del;
  if (!Number.isSafeInteger(end) || end > base.length) return null;
  // Reject offsets that land between a high and a low surrogate.
  if (from > 0 && from < base.length) {
    if (isHighSurrogate(base.charCodeAt(from - 1)) && isLowSurrogate(base.charCodeAt(from))) {
      return null;
    }
  }
  if (end > 0 && end < base.length) {
    if (isHighSurrogate(base.charCodeAt(end - 1)) && isLowSurrogate(base.charCodeAt(end))) {
      return null;
    }
  }
  return base.slice(0, from) + insert + base.slice(end);
}

/**
 * Deterministic 64-bit fingerprint of a text, as 16 lowercase hex digits.
 * Mirrors `text_fingerprint` in `crates/znotes-sync/src/text_patch.rs`.
 */
export function textFingerprint(text: string): string {
  let a = 0x811c9dc5 >>> 0;
  let b = 0x9e3779b9 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    a = (a ^ unit) >>> 0;
    a = Math.imul(a, 0x01000193) >>> 0;
    b = (b ^ unit) >>> 0;
    b = Math.imul(b, 0x85ebca6b) >>> 0;
    b = ((b << 13) | (b >>> 19)) >>> 0;
  }
  const hi = (a ^ ((b << 7) | (b >>> 25))) >>> 0;
  const lo = (b ^ Math.imul(a, 0x9e3779b1)) >>> 0;
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}
