//! CJK bigram indexing for two-character queries (N57).
//!
//! The `unicode61` index treats a whole run of Han characters as **one** token,
//! so `搜索` can only match the start of a token (`搜索技巧`) and never the
//! middle of `这是中文搜索内容`. The `trigram` index examines three-character
//! sequences, so it cannot answer a two-character query at all. Chinese words
//! are overwhelmingly two characters, which made both indexes miss the common
//! case.
//!
//! [`bigrams`] closes that gap: it turns every adjacent pair of characters
//! where at least one side is CJK into its own space-separated token
//! (`中文搜索` → `中文 文搜 搜索`), which migration 3 indexes in two more FTS5
//! tables (`nodes_fts_bigram`, `blocks_fts_bigram`, see
//! [`crate::db::schema::SCHEMA_V3`]). A two-character CJK query is then an
//! ordinary whole-token match, and `搜索` finds the pair anywhere in the text.
//! Pairs that straddle whitespace or punctuation are never emitted, so
//! `中文 搜索` does not produce `文搜`.
//!
//! # Why a scalar function
//!
//! SQLite has no built-in string-splitting function, and the migration's
//! triggers have to compute the bigram text for every write. The split is
//! therefore exposed to SQL as the deterministic scalar function
//! `cjk_bigrams(text)`. [`register`] installs it on a connection; [`migrate`]
//! calls it before running any migration, so every connection the crate hands
//! out can fire the triggers. The function is registered through raw FFI
//! because this crate builds `rusqlite` without its `functions` feature.
//!
//! [`migrate`]: crate::db::migrate::migrate

use std::ffi::{c_char, c_int};

use rusqlite::{ffi, Connection};

/// The query length (in characters) the bigram index answers.
pub const BIGRAM_CHARS: usize = 2;

/// Whether `ch` belongs to a CJK script (Han, kana, Hangul, Bopomofo).
///
/// Only letters are relevant: [`bigrams`] additionally requires both sides of a
/// pair to be alphanumeric, so punctuation in these ranges never reaches the
/// index.
pub const fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x1100..=0x11FF     // Hangul Jamo
        | 0x2E80..=0x2EFF   // CJK radicals supplement
        | 0x2F00..=0x2FDF   // Kangxi radicals
        | 0x3005..=0x3007   // 々 〆 〇
        | 0x3040..=0x309F   // Hiragana
        | 0x30A0..=0x30FF   // Katakana
        | 0x3100..=0x312F   // Bopomofo
        | 0x31A0..=0x31BF   // Bopomofo extended
        | 0x3400..=0x4DBF   // CJK unified ideographs extension A
        | 0x4E00..=0x9FFF   // CJK unified ideographs
        | 0xAC00..=0xD7AF   // Hangul syllables
        | 0xF900..=0xFAFF   // CJK compatibility ideographs
        | 0x20000..=0x2FA1F // CJK extensions B–F and compatibility supplement
    )
}

/// Split `text` into adjacent bigrams, joined by single spaces.
///
/// A pair is emitted when both characters are alphanumeric and at least one of
/// them is CJK. ASCII-only runs (and thus English text) produce nothing, so the
/// index only grows where CJK content exists.
///
/// ```
/// assert_eq!(znotes_core::search::bigram::bigrams("中文搜索"), "中文 文搜 搜索");
/// assert_eq!(znotes_core::search::bigram::bigrams("中文 搜索"), "中文 搜索");
/// assert_eq!(znotes_core::search::bigram::bigrams("plain ascii"), "");
/// ```
pub fn bigrams(text: &str) -> String {
    let mut out = String::new();
    let mut previous: Option<char> = None;
    for ch in text.chars() {
        if let Some(prev) = previous {
            if is_pair(prev, ch) {
                if !out.is_empty() {
                    out.push(' ');
                }
                out.push(prev);
                out.push(ch);
            }
        }
        previous = Some(ch);
    }
    out
}

/// Whether two adjacent characters form an indexable bigram.
///
/// Both sides must be alphanumeric (so punctuation, whitespace and control
/// characters cannot produce a token the `unicode61` query tokenizer would
/// split apart) and at least one side must be CJK.
fn is_pair(left: char, right: char) -> bool {
    (is_cjk(left) || is_cjk(right)) && left.is_alphanumeric() && right.is_alphanumeric()
}

/// Register `cjk_bigrams(text)` on `conn`.
///
/// Idempotent: SQLite replaces an existing function with the same name and
/// arity. [`crate::db::migrate::migrate`] calls this on every connection before
/// touching the schema, because migration 3's triggers invoke the function.
pub fn register(conn: &Connection) -> rusqlite::Result<()> {
    // `SQLITE_INNOCUOUS` keeps the function usable from triggers even when a
    // caller turns `PRAGMA trusted_schema` off.
    let flags = ffi::SQLITE_UTF8 | ffi::SQLITE_DETERMINISTIC | ffi::SQLITE_INNOCUOUS;
    let code = unsafe {
        ffi::sqlite3_create_function_v2(
            conn.handle(),
            c"cjk_bigrams".as_ptr(),
            1,
            flags,
            std::ptr::null_mut(),
            Some(sql_cjk_bigrams),
            None,
            None,
            None,
        )
    };
    if code == ffi::SQLITE_OK {
        Ok(())
    } else {
        Err(rusqlite::Error::SqliteFailure(
            ffi::Error::new(code),
            Some("registering the cjk_bigrams() scalar function".to_string()),
        ))
    }
}

/// The SQL implementation of `cjk_bigrams(text)`.
///
/// SQLite owns every argument; the result is copied with `SQLITE_TRANSIENT`, so
/// the temporary [`String`] can be dropped on return. The callback must never
/// panic: it runs inside SQLite's C stack (`panic = "abort"` in release).
unsafe extern "C" fn sql_cjk_bigrams(
    context: *mut ffi::sqlite3_context,
    argc: c_int,
    argv: *mut *mut ffi::sqlite3_value,
) {
    if argc < 1 || argv.is_null() {
        unsafe { ffi::sqlite3_result_null(context) };
        return;
    }
    let value = unsafe { *argv };
    if value.is_null() || unsafe { ffi::sqlite3_value_type(value) } == ffi::SQLITE_NULL {
        unsafe { ffi::sqlite3_result_null(context) };
        return;
    }
    let pointer = unsafe { ffi::sqlite3_value_text(value) };
    if pointer.is_null() {
        unsafe { ffi::sqlite3_result_null(context) };
        return;
    }
    let length = unsafe { ffi::sqlite3_value_bytes(value) }.max(0) as usize;
    // `sqlite3_value_text` guarantees a NUL-terminated UTF-8 buffer of
    // `sqlite3_value_bytes` bytes.
    let bytes = unsafe { std::slice::from_raw_parts(pointer, length) };
    let Ok(text) = std::str::from_utf8(bytes) else {
        unsafe {
            ffi::sqlite3_result_error(
                context,
                c"cjk_bigrams: input is not valid UTF-8".as_ptr(),
                -1,
            )
        };
        return;
    };

    let output = bigrams(text);
    if output.len() > c_int::MAX as usize {
        unsafe { ffi::sqlite3_result_error_toobig(context) };
        return;
    }
    unsafe {
        ffi::sqlite3_result_text(
            context,
            output.as_ptr() as *const c_char,
            output.len() as c_int,
            ffi::SQLITE_TRANSIENT(),
        )
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_a_han_run_into_adjacent_pairs() {
        assert_eq!(bigrams("中文搜索"), "中文 文搜 搜索");
        assert_eq!(bigrams("搜索引擎"), "搜索 索引 引擎");
    }

    #[test]
    fn never_bridges_whitespace_or_punctuation() {
        assert_eq!(bigrams("中文 搜索"), "中文 搜索");
        assert_eq!(bigrams("中文，搜索"), "中文 搜索");
        assert_eq!(bigrams("搜-索"), "");
    }

    #[test]
    fn ascii_only_text_produces_no_bigrams() {
        assert_eq!(bigrams("plain ascii words"), "");
        assert_eq!(bigrams(""), "");
    }

    #[test]
    fn mixed_script_pairs_are_indexed() {
        assert_eq!(bigrams("Rust语言"), "t语 语言");
    }

    #[test]
    fn single_characters_and_punctuation_do_not_form_pairs() {
        assert_eq!(bigrams("中"), "");
        assert_eq!(bigrams("。！"), "");
    }

    #[test]
    fn kana_and_hangul_count_as_cjk() {
        assert_eq!(bigrams("かな"), "かな");
        assert_eq!(bigrams("한글"), "한글");
    }
}
