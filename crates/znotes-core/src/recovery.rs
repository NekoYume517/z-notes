//! Autosave safety: versioned note-body writes and crash-recovery drafts (N14).
//!
//! The editor autosaves through this module because two things must survive a
//! crash or a second writer:
//!
//! * **A save must not clobber someone else's work.** [`save_note_body`] takes
//!   the modification stamp the caller observed when it opened the note — the
//!   database equivalent of a file mtime, `nodes.updated_at` — and refuses the
//!   write (`RecoveryError::Conflict`) if the row moved on since. Every
//!   successful save returns a new, strictly greater stamp, so consecutive
//!   saves (even within the same millisecond) always produce distinct versions
//!   and a stale writer is always detected.
//! * **Unsaved edits must survive a crash.** [`write_draft`] atomically
//!   persists a snapshot to `<vault>/.znotes/drafts/<note_id>.json`; the editor
//!   calls it every few seconds while a note is dirty. A successful save
//!   removes only the snapshots it superseded ([`discard_stale_draft`]: a
//!   snapshot stamped after the save may hold input the save never saw, so it
//!   is kept); [`list_drafts`] surfaces the snapshots that are newer than their
//!   note so the next launch can offer to restore them.
//!
//! ## Why the version is `updated_at`, not a filesystem mtime
//!
//! The index database is the single source of truth for a note in M1 (see
//! `crate::note`: there is deliberately no per-note disk mapping yet). The
//! note's `updated_at` column therefore plays exactly the role the architecture
//! names `mtime`: it changes whenever the note body is written, whoever writes
//! it, and is compared before a save proceeds.
//!
//! ## Draft files
//!
//! A draft is a small JSON document:
//!
//! ```json
//! {
//!   "version": 1,
//!   "note_id": 12,
//!   "saved_at": "2026-12-10T10:57:14.051Z",
//!   "base_version": "2026-12-10T10:55:00.123Z",
//!   "content": "…markdown…"
//! }
//! ```
//!
//! Like `tags.json`, the crate decodes this with the minimal JSON reader in
//! [`crate::db::view::parse_json`] instead of pulling in `serde_json`, and
//! encodes it by hand. Writes go through [`crate::atomic::write_atomic`], so a
//! crash mid-snapshot leaves the previous snapshot (or no file) behind — never
//! a truncated one.

use std::ffi::OsStr;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::atomic::write_atomic;
use crate::db::view::{parse_json, Json};
use crate::db::{self, DbError};
use crate::vault::CONFIG_DIR;

/// Subdirectory of `.znotes/` holding crash snapshots.
pub const DRAFTS_DIR_NAME: &str = "drafts";

/// Format version written into every draft document.
pub const DRAFT_FORMAT_VERSION: u32 = 1;

/// Errors produced by the autosave/recovery helpers.
#[derive(Debug, Error)]
pub enum RecoveryError {
    /// The note id does not name a live note.
    #[error("note {0} not found")]
    NotFound(i64),
    /// The note changed since the caller read it; nothing was written.
    #[error("note {note_id} was modified outside the editor")]
    Conflict {
        note_id: i64,
        /// The stamp the caller expected.
        expected: String,
        /// The stamp the row carries now.
        actual: String,
    },
    /// A draft file exists but is not a valid draft document.
    #[error("draft file {} is corrupt: {message}", path.display())]
    Corrupt { path: PathBuf, message: String },
    /// Note ids are the positive `nodes.id` rowids.
    #[error("invalid note id {0}")]
    InvalidNoteId(i64),
    /// Underlying SQLite failure from a raw query.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// Underlying database-layer failure.
    #[error(transparent)]
    Db(#[from] DbError),
    /// Search-index maintenance failed (the N59 truncation guard).
    #[error(transparent)]
    Tree(#[from] crate::tree::TreeError),
    /// Filesystem failure while reading or writing a draft.
    #[error("io error: {0}")]
    Io(#[from] io::Error),
}

/// A crash snapshot of the editor content of one note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Draft {
    /// `nodes.id` of the note the snapshot belongs to.
    pub note_id: i64,
    /// When the snapshot was written (UTC, ISO-8601, milliseconds).
    pub saved_at: String,
    /// The note stamp the snapshot was based on (`None` when unknown).
    pub base_version: Option<String>,
    /// The serialized Markdown body at snapshot time.
    pub content: String,
}

impl Draft {
    /// Snapshot `content`, stamped with the current UTC time.
    pub fn new(note_id: i64, content: impl Into<String>, base_version: Option<String>) -> Self {
        Self {
            note_id,
            saved_at: now_iso8601(),
            base_version,
            content: content.into(),
        }
    }

    /// Snapshot with an explicit timestamp (deterministic callers, tests).
    pub fn at(
        note_id: i64,
        saved_at: impl Into<String>,
        base_version: Option<String>,
        content: impl Into<String>,
    ) -> Self {
        Self {
            note_id,
            saved_at: saved_at.into(),
            base_version,
            content: content.into(),
        }
    }
}

/// One draft as listed for the startup recovery prompt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftSummary {
    /// Note the snapshot belongs to.
    pub note_id: i64,
    /// Current note title (`""` when the note no longer exists).
    pub title: String,
    /// When the snapshot was written.
    pub saved_at: String,
    /// Note stamp the snapshot was based on.
    pub base_version: Option<String>,
    /// The note's current stamp (`None` when the note is gone or deleted).
    pub note_version: Option<String>,
    /// Whether the snapshot is newer than the note and worth offering.
    ///
    /// A draft whose note no longer exists is reported as recoverable too: the
    /// snapshot is the only copy left.
    pub newer_than_note: bool,
}

/// Result of a versioned note-body write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaveOutcome {
    /// The note's new stamp; pass it back as `expected` on the next save.
    pub version: String,
    /// Rowid of the block holding the saved body.
    pub block_id: i64,
}

/* -------------------------------------------------------------------------- */
/* Paths                                                                       */
/* -------------------------------------------------------------------------- */

/// The vault root for a database path shaped `<vault>/.znotes/index.db`.
///
/// A database that does not sit inside a `.znotes` directory is treated as if
/// its parent were the vault root.
pub fn vault_root_for_db(db_path: impl AsRef<Path>) -> PathBuf {
    let parent = db_path.as_ref().parent().unwrap_or_else(|| Path::new("."));
    if parent.file_name() == Some(OsStr::new(CONFIG_DIR)) {
        parent
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| parent.to_path_buf())
    } else {
        parent.to_path_buf()
    }
}

/// `<vault>/.znotes/drafts`.
pub fn drafts_dir(vault_root: impl AsRef<Path>) -> PathBuf {
    vault_root.as_ref().join(CONFIG_DIR).join(DRAFTS_DIR_NAME)
}

/// `<vault>/.znotes/drafts/<note_id>.json`.
pub fn draft_path(vault_root: impl AsRef<Path>, note_id: i64) -> Result<PathBuf, RecoveryError> {
    if note_id <= 0 {
        return Err(RecoveryError::InvalidNoteId(note_id));
    }
    Ok(drafts_dir(vault_root).join(format!("{note_id}.json")))
}

/* -------------------------------------------------------------------------- */
/* Draft snapshots                                                             */
/* -------------------------------------------------------------------------- */

/// Atomically write (or replace) the crash snapshot of `draft.note_id`.
pub fn write_draft(vault_root: impl AsRef<Path>, draft: &Draft) -> Result<(), RecoveryError> {
    let path = draft_path(vault_root, draft.note_id)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    write_atomic(&path, encode_draft(draft).as_bytes())?;
    Ok(())
}

/// Read the snapshot of `note_id`, if one exists.
pub fn read_draft(
    vault_root: impl AsRef<Path>,
    note_id: i64,
) -> Result<Option<Draft>, RecoveryError> {
    let path = draft_path(vault_root, note_id)?;
    match std::fs::read_to_string(&path) {
        Ok(text) => decode_draft(&text, note_id)
            .map(Some)
            .map_err(|message| RecoveryError::Corrupt { path, message }),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(RecoveryError::Io(err)),
    }
}

/// Remove the snapshot of `note_id`. Returns whether a file was removed.
///
/// Idempotent: the save path deletes through [`discard_stale_draft`], which
/// calls this even when no snapshot was ever written.
pub fn discard_draft(vault_root: impl AsRef<Path>, note_id: i64) -> Result<bool, RecoveryError> {
    let path = draft_path(vault_root, note_id)?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(RecoveryError::Io(err)),
    }
}

/// Remove the snapshot of `note_id` unless it is newer than `saved_at`.
///
/// `saved_at` is the stamp a successful save returned (the `SaveOutcome`
/// version). The snapshot timer runs every few seconds independently of the
/// save, so a snapshot can be written while a save is in flight; its content
/// then includes editor input the save never carried. Comparing stamps is how
/// that race is decided:
///
/// * `draft.saved_at <= saved_at` — the save already covers the snapshot (or
///   is at least as new), so the snapshot is stale and gets deleted;
/// * `draft.saved_at > saved_at` — the snapshot is newer than the body on
///   disk; it is the only copy of that input and must survive.
///
/// Returns whether a file was removed. A missing snapshot is `Ok(false)`, like
/// [`discard_draft`]; an unreadable one is reported as an error and left in
/// place, because deleting a snapshot whose timestamp cannot be checked could
/// destroy unsaved input.
pub fn discard_stale_draft(
    vault_root: impl AsRef<Path>,
    note_id: i64,
    saved_at: &str,
) -> Result<bool, RecoveryError> {
    let vault_root = vault_root.as_ref();
    match read_draft(vault_root, note_id)? {
        Some(draft) if draft.saved_at.as_str() > saved_at => Ok(false),
        _ => discard_draft(vault_root, note_id),
    }
}

/// Every snapshot under `<vault>/.znotes/drafts`, newest first.
///
/// `db_path` is the index database path (`<vault>/.znotes/index.db`); the note
/// titles and stamps needed for the recovery prompt come from it. Unreadable or
/// malformed draft files are skipped: one corrupt snapshot must never block
/// startup recovery for the others.
pub fn list_drafts(db_path: impl AsRef<Path>) -> Result<Vec<DraftSummary>, RecoveryError> {
    let db_path = db_path.as_ref();
    let dir = drafts_dir(vault_root_for_db(db_path));
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(RecoveryError::Io(err)),
    };

    let conn = db::open_db(db_path)?;
    let mut drafts = Vec::new();
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        if path.extension() != Some(OsStr::new("json")) {
            continue;
        }
        let Some(note_id) = path
            .file_stem()
            .and_then(OsStr::to_str)
            .and_then(|stem| stem.parse::<i64>().ok())
        else {
            continue;
        };
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(draft) = decode_draft(&text, note_id) else {
            continue;
        };

        let note = note_meta(&conn, draft.note_id)?;
        let (title, note_version) = match note {
            Some((title, updated_at, false)) => (title, Some(updated_at)),
            Some((title, _, true)) => (title, None),
            None => (String::new(), None),
        };
        let newer_than_note = match note_version.as_deref() {
            Some(version) => draft.saved_at.as_str() > version,
            None => true,
        };
        drafts.push(DraftSummary {
            note_id: draft.note_id,
            title,
            saved_at: draft.saved_at,
            base_version: draft.base_version,
            note_version,
            newer_than_note,
        });
    }

    drafts.sort_by(|a, b| {
        b.saved_at
            .cmp(&a.saved_at)
            .then_with(|| a.note_id.cmp(&b.note_id))
    });
    Ok(drafts)
}

/// Title, stamp, and soft-deleted flag of a node row.
fn note_meta(conn: &Connection, note_id: i64) -> rusqlite::Result<Option<(String, String, bool)>> {
    conn.query_row(
        "SELECT title, updated_at, deleted FROM nodes WHERE id = ?1",
        [note_id],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)? != 0,
            ))
        },
    )
    .optional()
}

/* -------------------------------------------------------------------------- */
/* Versioned save                                                              */
/* -------------------------------------------------------------------------- */

/// Replace a note's body with `content`, guarded by the expected version.
///
/// The whole body is stored as one `paragraph` block, matching what
/// [`crate::note::create_note`] and the Markdown importer write, so
/// [`crate::export`] joins it back into the same Markdown document.
///
/// * `expected` is the note stamp the caller last saw (`None` skips the check,
///   used only for an explicit "keep my local version"). When it does not match
///   the row, the call fails with [`RecoveryError::Conflict`] and writes
///   nothing.
/// * On success the node's `updated_at` is advanced to a value strictly greater
///   than the previous one and returned in [`SaveOutcome::version`].
///
/// The transaction is `IMMEDIATE` (via [`db::begin_immediate_unchecked`]), not
/// the default `DEFERRED`: the write lock is taken before the version is read.
/// A concurrent writer therefore either commits first — this call then waits
/// for the lock, reads the newer stamp and reports a [`RecoveryError::Conflict`]
/// — or waits for this call. A deferred transaction reads first and then has to
/// upgrade its snapshot; in WAL mode that upgrade fails with
/// `SQLITE_BUSY_SNAPSHOT`, which surfaces as an opaque database error instead
/// of the conflict the caller can act on.
///
/// The wiki-link index of the new block is refreshed best-effort after commit:
/// the save itself is already durable, so an indexing hiccup must not be
/// reported as a failed save (the UI would retry and then see a conflict).
///
/// This is the editor's real save path ([`crate::note::save_note`] is the
/// block-set path used elsewhere), so it must install the N59 body-index
/// truncation guard itself: a vault that never created a note through
/// [`crate::note::create_note`] would otherwise index a multi-megabyte body in
/// full.
pub fn save_note_body(
    conn: &Connection,
    note_id: i64,
    content: &str,
    expected: Option<&str>,
) -> Result<SaveOutcome, RecoveryError> {
    crate::index::body::ensure_index_truncation(conn)?;

    let tx = db::begin_immediate_unchecked(conn)?;

    let current: Option<String> = tx
        .query_row(
            "SELECT updated_at FROM nodes \
             WHERE id = ?1 AND deleted = 0 AND type = 'note'",
            [note_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(current) = current else {
        return Err(RecoveryError::NotFound(note_id));
    };

    if let Some(expected) = expected {
        if expected != current {
            return Err(RecoveryError::Conflict {
                note_id,
                expected: expected.to_string(),
                actual: current,
            });
        }
    }

    // Strictly increasing stamp: `now`, unless that is not greater than the
    // previous value (same millisecond, or a clock that stepped back), in which
    // case one millisecond after it.
    let next: String = tx.query_row(
        "SELECT CASE \
             WHEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') > ?1 \
             THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') \
             ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ?1, '+0.001 seconds') \
         END",
        [&current],
        |row| row.get(0),
    )?;

    let changed = tx.execute(
        "UPDATE nodes SET updated_at = ?1 WHERE id = ?2 AND updated_at = ?3",
        params![next, note_id, current],
    )?;
    if changed != 1 {
        // Lost the compare-and-swap to another connection between the read and
        // the write. Report the row's current stamp so the UI can resolve.
        let actual: String = tx.query_row(
            "SELECT updated_at FROM nodes WHERE id = ?1",
            [note_id],
            |row| row.get(0),
        )?;
        return Err(RecoveryError::Conflict {
            note_id,
            expected: expected.unwrap_or(&current).to_string(),
            actual,
        });
    }

    tx.execute("DELETE FROM blocks WHERE node_id = ?1", [note_id])?;
    tx.execute(
        "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
         VALUES (?1, ?2, NULL, 'paragraph', 0, ?3, '{}')",
        params![db::new_uid(), note_id, content],
    )?;
    let block_id = tx.last_insert_rowid();
    tx.commit()?;

    let _ = crate::index::backlinks::reindex_block(conn, block_id, content);

    // N79: keep the note's tag assignments in step with the inline `#tag`s in
    // the body it just wrote. Best-effort for the same reason as the reindex:
    // the save is already committed.
    let _ = crate::tags::sync_inline_tags(conn, note_id, content);

    Ok(SaveOutcome {
        version: next,
        block_id,
    })
}

/* -------------------------------------------------------------------------- */
/* Draft JSON                                                                  */
/* -------------------------------------------------------------------------- */

fn encode_draft(draft: &Draft) -> String {
    let mut out = String::with_capacity(draft.content.len() + 160);
    out.push_str("{\n  \"version\": ");
    out.push_str(&DRAFT_FORMAT_VERSION.to_string());
    out.push_str(",\n  \"note_id\": ");
    out.push_str(&draft.note_id.to_string());
    out.push_str(",\n  \"saved_at\": ");
    encode_json_string(&draft.saved_at, &mut out);
    out.push_str(",\n  \"base_version\": ");
    match &draft.base_version {
        Some(version) => encode_json_string(version, &mut out),
        None => out.push_str("null"),
    }
    out.push_str(",\n  \"content\": ");
    encode_json_string(&draft.content, &mut out);
    out.push_str("\n}\n");
    out
}

fn decode_draft(text: &str, note_id: i64) -> Result<Draft, String> {
    let value = parse_json(text).map_err(|err| err.to_string())?;
    if !matches!(value, Json::Object(_)) {
        return Err("draft must be a JSON object".into());
    }

    let stored_id = match value.get("note_id") {
        Some(Json::Number(number)) => *number as i64,
        _ => return Err("draft is missing `note_id`".into()),
    };
    if stored_id != note_id {
        return Err(format!(
            "draft note id {stored_id} does not match the file name {note_id}"
        ));
    }

    let saved_at = value
        .get("saved_at")
        .and_then(|item| item.as_str())
        .ok_or("draft is missing `saved_at`")?
        .to_string();
    let content = value
        .get("content")
        .and_then(|item| item.as_str())
        .ok_or("draft is missing `content`")?
        .to_string();
    let base_version = match value.get("base_version") {
        None | Some(Json::Null) => None,
        Some(Json::String(version)) => Some(version.clone()),
        Some(_) => return Err("`base_version` must be a string or null".into()),
    };

    Ok(Draft {
        note_id,
        saved_at,
        base_version,
        content,
    })
}

fn encode_json_string(value: &str, out: &mut String) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            other if (other as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", other as u32));
            }
            other => out.push(other),
        }
    }
    out.push('"');
}

/* -------------------------------------------------------------------------- */
/* Timestamps                                                                  */
/* -------------------------------------------------------------------------- */

/// The current UTC time in the same `%Y-%m-%dT%H:%M:%fZ` shape SQLite writes,
/// so draft and note stamps compare lexicographically.
pub fn now_iso8601() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);
    iso8601_from_unix_millis(millis)
}

/// Format epoch milliseconds as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub fn iso8601_from_unix_millis(millis: i64) -> String {
    let seconds = millis.div_euclid(1_000);
    let millis = millis.rem_euclid(1_000);
    let days = seconds.div_euclid(86_400);
    let seconds_of_day = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        seconds_of_day / 3_600,
        (seconds_of_day % 3_600) / 60,
        seconds_of_day % 60,
    )
}

/// Days since 1970-01-01 to a proleptic Gregorian (year, month, day).
///
/// Howard Hinnant's `civil_from_days`, which is exact for the whole range an
/// `i64` millisecond count can reach.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = (z - era * 146_097) as u64;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era as i64 + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epoch_formats_as_sqlite_timestamp() {
        assert_eq!(iso8601_from_unix_millis(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            iso8601_from_unix_millis(1_765_357_034_051),
            "2025-12-10T08:57:14.051Z"
        );
    }

    #[test]
    fn timestamps_compare_lexicographically_across_day_rollover() {
        let before = iso8601_from_unix_millis(1_765_357_034_999);
        let after = iso8601_from_unix_millis(1_765_357_035_000);
        assert!(before < after);
        assert_eq!(after, "2025-12-10T08:57:15.000Z");
    }

    #[test]
    fn draft_roundtrips_through_json() {
        let draft = Draft::at(
            7,
            "2026-12-10T10:57:14.051Z",
            Some("2026-12-10T10:55:00.123Z".into()),
            "line one\n\"quoted\" \\ tab\t emoji 🤖",
        );
        let decoded = decode_draft(&encode_draft(&draft), 7).unwrap();
        assert_eq!(decoded, draft);
    }

    #[test]
    fn corrupt_draft_is_rejected() {
        assert!(decode_draft("{not json}", 1).is_err());
        assert!(decode_draft("{\"note_id\": 1}", 1).is_err());
        assert!(decode_draft(
            "{\"note_id\": 2, \"saved_at\": \"x\", \"content\": \"\"}",
            1
        )
        .is_err());
    }
}
