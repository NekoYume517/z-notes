//! Compact single-replacement text patches used by the realtime channels.
//!
//! Both the vault `note-text` channel and the share page's `/api/web/sync`
//! channel used to ship the whole note body on every keystroke. A [`TextPatch`]
//! replaces that with one splice:
//!
//! ```text
//! base[from .. from + delete]  ->  insert
//! ```
//!
//! Offsets (`from`, `delete`) are measured in **UTF-16 code units**, matching
//! JavaScript string indices (`String.length` / `String.prototype.slice`), so
//! the browser and Rust clients agree without any re-encoding. A patch is only
//! applied at code-point boundaries: an offset that would split a surrogate
//! pair is rejected and the caller falls back to a full-text frame.
//!
//! The fingerprint helper is a small deterministic 64-bit hash (two 32-bit
//! FNV-1a lanes over UTF-16 code units) shared by the server and the share
//! page to name a base text version.

use serde::{Deserialize, Serialize};

/// One single-replacement text patch (UTF-16 code-unit offsets).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextPatch {
    /// UTF-16 offset into the base text where the replacement starts.
    pub from: usize,
    /// Number of UTF-16 code units to remove from the base text.
    #[serde(rename = "delete")]
    pub delete: usize,
    /// Replacement text (may be empty for a pure deletion).
    #[serde(rename = "insert")]
    pub insert: String,
}

/// Length of `text` in UTF-16 code units.
pub fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// Convert a UTF-16 code-unit offset to a byte index in `text`.
///
/// Returns `None` when the offset is out of range or lands inside a surrogate
/// pair (not a code-point boundary).
pub fn utf16_to_byte_index(text: &str, utf16: usize) -> Option<usize> {
    if utf16 == 0 {
        return Some(0);
    }
    let mut units = 0usize;
    for (byte, ch) in text.char_indices() {
        if units == utf16 {
            return Some(byte);
        }
        units += ch.len_utf16();
        if units > utf16 {
            return None;
        }
    }
    if units == utf16 {
        Some(text.len())
    } else {
        None
    }
}

/// Compute the smallest single-replacement patch turning `base` into `next`.
///
/// Returns `None` when the texts are identical. Offsets are UTF-16 code units
/// and always land on code-point boundaries in both strings.
pub fn diff_text_patch(base: &str, next: &str) -> Option<TextPatch> {
    if base == next {
        return None;
    }
    // Common prefix, compared by code point so a surrogate pair is never split.
    let mut prefix_bytes = 0usize;
    let mut prefix_units = 0usize;
    {
        let mut base_iter = base.char_indices();
        let mut next_iter = next.char_indices();
        loop {
            let (Some((base_at, base_ch)), Some((next_at, next_ch))) =
                (base_iter.next(), next_iter.next())
            else {
                break;
            };
            if base_at != prefix_bytes || next_at != prefix_bytes || base_ch != next_ch {
                break;
            }
            prefix_bytes += base_ch.len_utf8();
            prefix_units += base_ch.len_utf16();
        }
    }
    // Common suffix, walked from the end by code point, never crossing the
    // prefix.
    let mut base_end = base.len();
    let mut next_end = next.len();
    {
        let mut base_iter = base.char_indices().rev();
        let mut next_iter = next.char_indices().rev();
        loop {
            if base_end <= prefix_bytes || next_end <= prefix_bytes {
                break;
            }
            let Some((base_at, base_ch)) = base_iter.next() else {
                break;
            };
            let Some((next_at, next_ch)) = next_iter.next() else {
                break;
            };
            if base_at < prefix_bytes || next_at < prefix_bytes || base_ch != next_ch {
                break;
            }
            base_end = base_at;
            next_end = next_at;
        }
    }
    let delete = utf16_len(&base[prefix_bytes..base_end]);
    let insert = next[prefix_bytes..next_end].to_string();
    Some(TextPatch {
        from: prefix_units,
        delete,
        insert,
    })
}

/// Apply `patch` to `base`, returning the patched text.
///
/// Rejects out-of-range offsets, offsets that split a surrogate pair, or a
/// `from + delete` overflow with `None` so callers can request the full text.
pub fn apply_text_patch(base: &str, patch: &TextPatch) -> Option<String> {
    let end_units = patch.from.checked_add(patch.delete)?;
    let from_byte = utf16_to_byte_index(base, patch.from)?;
    let end_byte = utf16_to_byte_index(base, end_units)?;
    if from_byte > end_byte {
        return None;
    }
    let mut out = String::with_capacity(base.len() - (end_byte - from_byte) + patch.insert.len());
    out.push_str(&base[..from_byte]);
    out.push_str(&patch.insert);
    out.push_str(&base[end_byte..]);
    Some(out)
}

/// Deterministic 64-bit fingerprint of a text, as 16 lowercase hex digits.
///
/// Mirrors `textFingerprint` in `apps/desktop/src/lib/features/sync/textPatch.ts`.
pub fn text_fingerprint(text: &str) -> String {
    // Two independent 32-bit FNV-1a lanes over UTF-16 code units.
    let mut a: u32 = 0x811c_9dc5;
    let mut b: u32 = 0x9e37_79b9;
    for unit in text.encode_utf16() {
        let unit = u32::from(unit);
        a ^= unit;
        a = a.wrapping_mul(0x0100_0193);
        b ^= unit;
        b = b.wrapping_mul(0x85eb_ca6b);
        b = b.rotate_left(13);
    }
    // Mix the lanes so neither half alone drives the hex string.
    let hi = a ^ b.rotate_left(7);
    let lo = b ^ a.wrapping_mul(0x9e37_79b1);
    format!("{hi:08x}{lo:08x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roundtrip(base: &str, next: &str) -> Option<TextPatch> {
        let patch = diff_text_patch(base, next)?;
        let applied = apply_text_patch(base, &patch).expect("patch applies");
        assert_eq!(applied, next, "patch {patch:?} must reproduce the target");
        Some(patch)
    }

    #[test]
    fn identical_texts_produce_no_patch() {
        assert_eq!(diff_text_patch("abc", "abc"), None);
        assert_eq!(diff_text_patch("", ""), None);
    }

    #[test]
    fn insert_delete_and_replace_use_utf16_offsets() {
        let insert = roundtrip("hello world", "hello brave world").unwrap();
        assert_eq!(insert.from, 6);
        assert_eq!(insert.delete, 0);
        assert_eq!(insert.insert, "brave ");

        let delete = roundtrip("hello brave world", "hello world").unwrap();
        assert_eq!(delete.from, 6);
        assert_eq!(delete.delete, 6);
        assert_eq!(delete.insert, "");

        let replace = roundtrip("abcde", "abXYe").unwrap();
        assert_eq!((replace.from, replace.delete, replace.insert.as_str()), (2, 2, "XY"));
    }

    #[test]
    fn chinese_and_emoji_offsets_are_utf16_units() {
        // 中 = 1 unit/3 bytes, 😀 = 2 units/4 bytes, あ = 1 unit/3 bytes.
        let base = "中文😀测试";
        let next = "中文😀新测试";
        let patch = roundtrip(base, next).unwrap();
        // "中文" (2) + "😀" (2) = 4 UTF-16 units.
        assert_eq!(patch.from, 4);
        assert_eq!(patch.delete, 0);
        assert_eq!(patch.insert, "新");

        // Deleting the emoji in front of a Chinese suffix.
        let removed = roundtrip("A😀B", "AB").unwrap();
        assert_eq!(removed.from, 1);
        assert_eq!(removed.delete, 2);
        assert_eq!(removed.insert, "");

        // Emoji at the end replaced by another emoji.
        let emoji = roundtrip("x😀", "x🎉").unwrap();
        assert_eq!(emoji.from, 1);
        assert_eq!(emoji.delete, 2);
        assert_eq!(emoji.insert, "🎉");
    }

    #[test]
    fn offsets_that_split_a_surrogate_pair_are_rejected() {
        let base = "a😀b";
        assert_eq!(utf16_to_byte_index(base, 1), Some(1));
        assert_eq!(utf16_to_byte_index(base, 2), None); // inside the pair
        assert_eq!(utf16_to_byte_index(base, 3), Some(5));
        assert_eq!(utf16_to_byte_index(base, 4), Some(6));
        assert_eq!(utf16_to_byte_index(base, 5), None);

        let bad_start = TextPatch { from: 2, delete: 0, insert: "x".into() };
        assert_eq!(apply_text_patch(base, &bad_start), None);
        let bad_end = TextPatch { from: 1, delete: 1, insert: "x".into() };
        assert_eq!(apply_text_patch(base, &bad_end), None);
        let overflow = TextPatch { from: usize::MAX, delete: 1, insert: String::new() };
        assert_eq!(apply_text_patch(base, &overflow), None);
        let past_end = TextPatch { from: 10, delete: 0, insert: "x".into() };
        assert_eq!(apply_text_patch(base, &past_end), None);
    }

    #[test]
    fn patch_serde_uses_compact_field_names() {
        let patch = TextPatch { from: 1, delete: 2, insert: "z".into() };
        let value = serde_json::to_value(&patch).unwrap();
        assert_eq!(value, serde_json::json!({ "from": 1, "delete": 2, "insert": "z" }));
        let back: TextPatch = serde_json::from_value(value).unwrap();
        assert_eq!(back, patch);
    }

    #[test]
    fn fingerprint_is_stable_and_distinguishes_texts() {
        assert_eq!(text_fingerprint(""), "9aa0410ad8994b8c");
        assert_eq!(text_fingerprint("你好😀"), text_fingerprint("你好😀"));
        assert_ne!(text_fingerprint("你好😀"), text_fingerprint("你好😁"));
        assert_eq!(text_fingerprint("a\nb"), text_fingerprint("a\nb"));
        assert_eq!(text_fingerprint("test").len(), 16);
    }
}
