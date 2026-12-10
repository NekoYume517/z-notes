//! Tauri commands for the editor's autosave path (N14).
//!
//! The editor autosaves debounced through [`write_note`] and keeps a crash
//! snapshot through [`save_draft`]. The heavy lifting lives in
//! [`znotes_core::recovery`]; these commands only translate the wire shapes and
//! the typed errors onto the shared [`AppError`] contract.
//!
//! ## Conflict detection
//!
//! A note is database-backed in M1, so the "mtime" the architecture names is
//! the note row's `updated_at` stamp. The editor passes the stamp it observed
//! when it opened the note as `expected_mtime`; if another writer changed the
//! row since, [`write_note`] returns an `AppError` with code `CONFLICT` and
//! **does not write**. The current stamp is carried in `detail`, so the UI can
//! retry with the fresh version when the user chooses "keep my local version".
//!
//! ## Crash snapshots
//!
//! Snapshot files live at `<vault>/.znotes/drafts/<note_id>.json` and are
//! written atomically. [`write_note`] discards only the snapshots its save
//! superseded (one stamped after the save may hold newer editor input) —
//! [`list_drafts`] and [`read_draft`] back the startup recovery prompt. A
//! snapshot that is older than its note is reported with
//! `newer_than_note = false` and should not be offered.

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::open_db;
use znotes_core::recovery::{self, Draft, DraftSummary, RecoveryError};

use super::tree::{map_db_error, map_open_error, map_tree_error};
use super::{AppError, ErrorCode};

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// Result of a versioned note-body save.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct WriteResultDto {
    /// The note that was written.
    pub note_id: i32,
    /// The note's new modification stamp (`nodes.updated_at`).
    ///
    /// Pass it back as `expected_mtime` on the next save.
    pub mtime: String,
}

/// A crash snapshot of one note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct DraftDto {
    pub note_id: i32,
    /// Serialized Markdown body at snapshot time.
    pub content: String,
    /// When the snapshot was written (UTC, ISO-8601).
    pub saved_at: String,
    /// The note stamp the snapshot was based on.
    pub base_mtime: Option<String>,
}

impl From<Draft> for DraftDto {
    fn from(draft: Draft) -> Self {
        Self {
            note_id: i32::try_from(draft.note_id).unwrap_or(i32::MAX),
            content: draft.content,
            saved_at: draft.saved_at,
            base_mtime: draft.base_version,
        }
    }
}

/// One snapshot as the startup recovery prompt sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct DraftSummaryDto {
    pub note_id: i32,
    /// Current note title (`""` when the note no longer exists).
    pub title: String,
    /// When the snapshot was written.
    pub saved_at: String,
    /// The note stamp the snapshot was based on.
    pub base_mtime: Option<String>,
    /// The note's current stamp (`null` when the note is gone or deleted).
    pub note_mtime: Option<String>,
    /// Whether the snapshot is newer than the note, i.e. worth offering.
    pub newer_than_note: bool,
}

impl From<DraftSummary> for DraftSummaryDto {
    fn from(summary: DraftSummary) -> Self {
        Self {
            note_id: i32::try_from(summary.note_id).unwrap_or(i32::MAX),
            title: summary.title,
            saved_at: summary.saved_at,
            base_mtime: summary.base_version,
            note_mtime: summary.note_version,
            newer_than_note: summary.newer_than_note,
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Error mapping                                                               */
/* -------------------------------------------------------------------------- */

fn map_recovery_error(error: RecoveryError) -> AppError {
    match error {
        RecoveryError::NotFound(note_id) => {
            AppError::new(ErrorCode::NotFound, format!("note {note_id} not found"))
        }
        // `detail` carries the row's current stamp: the UI retries with it when
        // the user chooses to keep the local content.
        RecoveryError::Conflict {
            note_id,
            expected: _,
            actual,
        } => AppError::with_detail(
            ErrorCode::Conflict,
            format!("note {note_id} was modified outside the editor"),
            actual,
        ),
        RecoveryError::Corrupt { path, message } => AppError::with_detail(
            ErrorCode::Internal,
            "draft snapshot is unreadable",
            format!("{}: {message}", path.display()),
        ),
        RecoveryError::InvalidNoteId(note_id) => AppError::with_detail(
            ErrorCode::InvalidQuery,
            "invalid note id",
            note_id.to_string(),
        ),
        RecoveryError::Sqlite(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
        RecoveryError::Db(error) => map_db_error(error),
        // The N59 truncation guard failure is an index-maintenance problem;
        // map it like the other tree/index commands so the UI sees the same
        // typed error codes.
        RecoveryError::Tree(error) => map_tree_error(error),
        RecoveryError::Io(error) => {
            AppError::with_detail(ErrorCode::Io, "draft I/O error", error.to_string())
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Save a note body, rejecting the write if the note changed since `expected_mtime`.
///
/// `expected_mtime` is the note's `updated_at` stamp from when it was opened
/// (`null` skips the check — only for an explicit "keep my local version").
/// Returns the new stamp; a stale caller gets `CONFLICT` and the note is left
/// untouched.
#[tauri::command]
pub fn write_note(
    db_path: String,
    note_id: i32,
    content: String,
    expected_mtime: Option<String>,
) -> Result<WriteResultDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let outcome = recovery::save_note_body(
        &conn,
        i64::from(note_id),
        &content,
        expected_mtime.as_deref(),
    )
    .map_err(map_recovery_error)?;

    // The note is already durable. Only a snapshot this save superseded is
    // deleted: the snapshot timer runs on its own schedule, so a snapshot
    // written while the save was in flight may hold input the save never
    // carried, and deleting it would destroy the only copy. A cleanup hiccup
    // must not turn a successful save into an error either — a snapshot that
    // survives is either newer than the note (and offered at startup) or older
    // (and ignored by `list_drafts`).
    let _ = recovery::discard_stale_draft(
        recovery::vault_root_for_db(&db_path),
        i64::from(note_id),
        &outcome.version,
    );

    Ok(WriteResultDto {
        note_id,
        mtime: outcome.version,
    })
}

/// Write a crash snapshot of the editor content.
#[tauri::command]
pub fn save_draft(
    db_path: String,
    note_id: i32,
    content: String,
    base_mtime: Option<String>,
) -> Result<DraftDto, AppError> {
    let draft = Draft::new(i64::from(note_id), content, base_mtime);
    recovery::write_draft(recovery::vault_root_for_db(&db_path), &draft)
        .map_err(map_recovery_error)?;
    Ok(DraftDto::from(draft))
}

/// Read a note's crash snapshot, if one exists.
#[tauri::command]
pub fn read_draft(db_path: String, note_id: i32) -> Result<Option<DraftDto>, AppError> {
    recovery::read_draft(recovery::vault_root_for_db(&db_path), i64::from(note_id))
        .map(|draft| draft.map(DraftDto::from))
        .map_err(map_recovery_error)
}

/// Delete a note's crash snapshot. Returns whether a file was removed.
#[tauri::command]
pub fn discard_draft(db_path: String, note_id: i32) -> Result<bool, AppError> {
    recovery::discard_draft(recovery::vault_root_for_db(&db_path), i64::from(note_id))
        .map_err(map_recovery_error)
}

/// List crash snapshots for the startup recovery prompt (newest first).
#[tauri::command]
pub fn list_drafts(db_path: String) -> Result<Vec<DraftSummaryDto>, AppError> {
    recovery::list_drafts(&db_path)
        .map(|drafts| drafts.into_iter().map(DraftSummaryDto::from).collect())
        .map_err(map_recovery_error)
}
