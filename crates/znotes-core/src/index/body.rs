//! Search-index truncation for very large note bodies (N59).
//!
//! A note body is stored in `blocks.content`; the three FTS5 mirrors in
//! `blocks_fts`, `blocks_fts_trigram` and `blocks_fts_bigram` are populated by
//! `AFTER INSERT/UPDATE/DELETE` triggers (migration 2 and 3). Indexing a
//! multi-megabyte body is pure waste for search: the first few hundred
//! kilobytes already hold every term a user is likely to type, while the tail
//! costs index space, write time and memory. docs/ARCHITECTURE.md §3.3 sets
//! the rule: **above 5 MB, only the first 256 KB of the body is indexed**.
//! Titles are never truncated (they are small and searchable in full).
//!
//! # Why the triggers are re-installed here
//!
//! The index is written *by the schema's triggers*, not by Rust code, and the
//! triggers see the whole `new.content` / `old.content` value. Editing the
//! stored body is not an option (the note must keep every byte), and FTS5's
//! external-content tables are only corruptible if an insert and its matching
//! delete disagree: replaying the full text against an index that only holds
//! the prefix leaves stale terms and a negative document size.
//!
//! The only consistent design is therefore to make **every** trigger path use
//! the same truncating expression:
//!
//! * inserts and updates index `prefix(content)`;
//! * deletes replay `prefix(old.content)`, so the tokens removed are exactly
//!   the tokens that were added;
//! * rows written before this guard existed are rewritten once, with an FTS5
//!   `'delete'` of their *currently indexed* full text followed by an insert of
//!   the prefix, before the new triggers take over.
//!
//! [`ensure_index_truncation`] performs that migration lazily, inside one
//! `BEGIN IMMEDIATE` transaction, from every note write path
//! ([`crate::note::create_note`], [`crate::note::save_note`] and the editor's
//! [`crate::recovery::save_note_body`]). It is idempotent: a marker comment in
//! `sqlite_master` makes later calls a single read, and the marker is checked
//! again *after* the write lock is taken so two connections racing on their
//! first call cannot both replay the old full text into the index.
//!
//! A future schema migration that runs FTS5's `'rebuild'` on the body mirrors
//! would re-index the full text behind these triggers' back. Such a migration
//! must either index [`indexable_body`] prefixes for the oversized rows or
//! re-run the truncating rewrite afterwards, otherwise a later delete would
//! replay the prefix against a full index.
//!
//! # The prefix expression
//!
//! SQLite's `substr(text, 1, n)` counts characters, while the contract is in
//! bytes. The expression below takes the first 262 144 characters when that
//! already fits in 256 KiB (the ASCII case is exact), and otherwise falls back
//! to 65 536 characters — at most four bytes each — so the result is always
//! valid UTF-8 and never exceeds 256 KiB. [`indexable_body`] mirrors it in Rust
//! and a test asserts the two agree.

use rusqlite::{params, Connection, OptionalExtension};

use crate::tree::TreeResult;

/// Bodies larger than this are indexed by their prefix only.
pub const OVERSIZED_BODY_BYTES: usize = 5 * 1024 * 1024;

/// Bytes of an oversized body that still enter the search index.
pub const INDEXED_BODY_PREFIX_BYTES: usize = 256 * 1024;

/// Marker embedded in the installed triggers; also the idempotence check.
const TRIGGER_MARKER: &str = "znotes_truncating_triggers_v1 (N59)";

/// The FTS parameter named by the marker comment on every installed trigger.
fn trigger_ddl() -> String {
    let inserted = index_prefix_expr("new.content");
    let deleted = index_prefix_expr("old.content");
    format!(
        r#"
DROP TRIGGER IF EXISTS blocks_fts_ai;
CREATE TRIGGER blocks_fts_ai AFTER INSERT ON blocks BEGIN
    /* {TRIGGER_MARKER} */
    INSERT INTO blocks_fts(rowid, content) VALUES (new.id, {inserted});
    INSERT INTO blocks_fts_trigram(rowid, content) VALUES (new.id, {inserted});
END;
DROP TRIGGER IF EXISTS blocks_fts_ad;
CREATE TRIGGER blocks_fts_ad AFTER DELETE ON blocks BEGIN
    /* {TRIGGER_MARKER} */
    INSERT INTO blocks_fts(blocks_fts, rowid, content)
        VALUES ('delete', old.id, {deleted});
    INSERT INTO blocks_fts_trigram(blocks_fts_trigram, rowid, content)
        VALUES ('delete', old.id, {deleted});
END;
DROP TRIGGER IF EXISTS blocks_fts_au;
CREATE TRIGGER blocks_fts_au AFTER UPDATE OF content ON blocks BEGIN
    /* {TRIGGER_MARKER} */
    INSERT INTO blocks_fts(blocks_fts, rowid, content)
        VALUES ('delete', old.id, {deleted});
    INSERT INTO blocks_fts_trigram(blocks_fts_trigram, rowid, content)
        VALUES ('delete', old.id, {deleted});
    INSERT INTO blocks_fts(rowid, content) VALUES (new.id, {inserted});
    INSERT INTO blocks_fts_trigram(rowid, content) VALUES (new.id, {inserted});
END;
DROP TRIGGER IF EXISTS blocks_bigram_ai;
CREATE TRIGGER blocks_bigram_ai AFTER INSERT ON blocks BEGIN
    /* {TRIGGER_MARKER} */
    INSERT INTO blocks_fts_bigram(rowid, content)
        VALUES (new.id, cjk_bigrams({inserted}));
END;
DROP TRIGGER IF EXISTS blocks_bigram_ad;
CREATE TRIGGER blocks_bigram_ad AFTER DELETE ON blocks BEGIN
    /* {TRIGGER_MARKER} */
    DELETE FROM blocks_fts_bigram WHERE rowid = old.id;
END;
DROP TRIGGER IF EXISTS blocks_bigram_au;
CREATE TRIGGER blocks_bigram_au AFTER UPDATE OF content ON blocks BEGIN
    /* {TRIGGER_MARKER} */
    DELETE FROM blocks_fts_bigram WHERE rowid = old.id;
    INSERT INTO blocks_fts_bigram(rowid, content)
        VALUES (new.id, cjk_bigrams({inserted}));
END;
"#
    )
}

/// The SQL expression that indexes `column` up to [`INDEXED_BODY_PREFIX_BYTES`].
///
/// Below [`OVERSIZED_BODY_BYTES`] the column is returned untouched, so a note
/// that is merely large (but under the hard guard) stays fully searchable.
fn index_prefix_expr(column: &str) -> String {
    let max = INDEXED_BODY_PREFIX_BYTES;
    let fallback_chars = INDEXED_BODY_PREFIX_BYTES / 4;
    format!(
        "CASE \
           WHEN length(CAST({column} AS BLOB)) <= {OVERSIZED_BODY_BYTES} THEN {column} \
           WHEN length(CAST(substr({column}, 1, {max}) AS BLOB)) <= {max} \
             THEN substr({column}, 1, {max}) \
           ELSE substr({column}, 1, {fallback_chars}) \
         END"
    )
}

/// The part of `content` that is actually indexed.
///
/// Mirrors [`index_prefix_expr`] exactly: bodies at or below 5 MiB are whole,
/// larger ones keep at most 256 KiB without ever splitting a UTF-8 character.
pub fn indexable_body(content: &str) -> &str {
    if content.len() <= OVERSIZED_BODY_BYTES {
        return content;
    }
    let character_prefix = take_chars(content, INDEXED_BODY_PREFIX_BYTES);
    if character_prefix.len() <= INDEXED_BODY_PREFIX_BYTES {
        character_prefix
    } else {
        // A UTF-8 character is at most four bytes, so 65 536 of them can
        // never exceed 256 KiB.
        take_chars(content, INDEXED_BODY_PREFIX_BYTES / 4)
    }
}

/// The first `count` characters of `text` (never splits a character).
fn take_chars(text: &str, count: usize) -> &str {
    match text.char_indices().nth(count) {
        Some((offset, _)) => &text[..offset],
        None => text,
    }
}

/// Install the truncating triggers once, rewriting existing oversized rows.
///
/// Call this from a write path before blocks are inserted, deleted or updated.
/// It is a cheap no-op (one `sqlite_master` read) after the first call on a
/// database.
///
/// The transaction is `IMMEDIATE`: the write lock is taken before the marker is
/// checked for the second time, so two connections that both observed the old
/// triggers cannot both replay the full text with an FTS5 `'delete'`. The loser
/// waits for the lock, re-reads the now-installed marker inside its own
/// transaction and returns without touching the index (see the module docs for
/// why a double replay corrupts it).
pub fn ensure_index_truncation(conn: &Connection) -> TreeResult<()> {
    if truncating_triggers_installed(conn)? {
        return Ok(());
    }

    let tx = crate::db::begin_immediate_unchecked(conn)?;
    // The check above ran outside the write lock; another connection may have
    // installed the triggers while this one waited for `BEGIN IMMEDIATE`.
    // Re-check inside the transaction before replaying any `'delete'`.
    if truncating_triggers_installed(&tx)? {
        return Ok(());
    }
    trim_existing_oversized_bodies(&tx)?;
    tx.execute_batch(&trigger_ddl())?;
    tx.commit()?;
    Ok(())
}

/// Whether the installed body triggers already truncate the index.
fn truncating_triggers_installed(conn: &Connection) -> TreeResult<bool> {
    let sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'blocks_fts_ai'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    Ok(sql
        .as_deref()
        .is_some_and(|sql| sql.contains(TRIGGER_MARKER)))
}

/// Rewrite every already-indexed oversized body to its prefix.
///
/// Safe because the trigger being replaced indexed the *full* text, which is
/// what the FTS5 `'delete'` command replays before the prefix is inserted.
fn trim_existing_oversized_bodies(conn: &Connection) -> TreeResult<()> {
    let rows: Vec<(i64, String)> = {
        let mut stmt = conn.prepare(
            "SELECT id, content FROM blocks \
             WHERE length(CAST(content AS BLOB)) > ?1",
        )?;
        let mapped = stmt.query_map([OVERSIZED_BODY_BYTES as i64], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        mapped.collect::<rusqlite::Result<Vec<_>>>()?
    };

    for (block_id, content) in rows {
        let prefix = indexable_body(&content).to_string();
        rewrite_index_row(conn, block_id, &content, &prefix)?;
    }
    Ok(())
}

/// Replace one block's index entries (`old` was indexed, `new` should be).
fn rewrite_index_row(
    conn: &Connection,
    block_id: i64,
    old: &str,
    new: &str,
) -> TreeResult<()> {
    for table in ["blocks_fts", "blocks_fts_trigram"] {
        // Replaying the exact text the trigger indexed keeps the external
        // content index consistent (a mismatched delete corrupts it).
        conn.execute(
            &format!(
                "INSERT INTO {table}({table}, rowid, content) VALUES ('delete', ?1, ?2)"
            ),
            params![block_id, old],
        )?;
        conn.execute(
            &format!("INSERT INTO {table}(rowid, content) VALUES (?1, ?2)"),
            params![block_id, new],
        )?;
    }
    // The bigram mirror owns its derived text, so a plain DELETE is exact.
    conn.execute("DELETE FROM blocks_fts_bigram WHERE rowid = ?1", [block_id])?;
    conn.execute(
        "INSERT INTO blocks_fts_bigram(rowid, content) VALUES (?1, ?2)",
        params![block_id, crate::search::bigram::bigrams(new)],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Run the SQL prefix expression against `text` (bound as `?1`).
    fn sql_prefix(text: &str) -> String {
        let conn = Connection::open_in_memory().unwrap();
        let expr = index_prefix_expr("?1");
        conn.query_row(&format!("SELECT {expr}"), [text], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn small_bodies_are_returned_whole() {
        let body = "small body with needle";
        assert_eq!(indexable_body(body), body);
        assert_eq!(sql_prefix(body), body);
    }

    #[test]
    fn bodies_at_the_5mb_boundary_are_not_truncated() {
        let body = "a".repeat(OVERSIZED_BODY_BYTES);
        assert_eq!(indexable_body(&body).len(), body.len());
        assert_eq!(sql_prefix(&body), body);
    }

    #[test]
    fn ascii_oversized_bodies_keep_exactly_256kb() {
        let body = "a".repeat(OVERSIZED_BODY_BYTES + 1);
        let prefix = indexable_body(&body);
        assert_eq!(prefix.len(), INDEXED_BODY_PREFIX_BYTES);
        assert_eq!(sql_prefix(&body), prefix);
    }

    #[test]
    fn cjk_oversized_bodies_are_truncated_on_a_character_boundary() {
        // 1.5 M characters of 3-byte CJK text: over 5 MB.
        let body = "中".repeat(1_800_000);
        assert!(body.len() > OVERSIZED_BODY_BYTES);
        let prefix = indexable_body(&body);
        assert!(prefix.len() <= INDEXED_BODY_PREFIX_BYTES);
        assert_eq!(prefix.len() % 3, 0, "the prefix must not split a character");
        assert_eq!(sql_prefix(&body), prefix);
    }

    #[test]
    fn mixed_text_prefix_matches_the_sql_expression() {
        let mut body = String::from("prefix-marker ");
        while body.len() <= OVERSIZED_BODY_BYTES {
            body.push_str("中文 and ascii filler 内容 ");
        }
        body.push_str("tail-marker");
        assert_eq!(sql_prefix(&body), indexable_body(&body));
    }
}
