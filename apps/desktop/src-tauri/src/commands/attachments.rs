//! Tauri commands for attachment import (N16).
//!
//! Two entry points cover the two ways bytes reach the app:
//!
//! * [`import_attachment`] — the editor already has the bytes (clipboard paste,
//!   DOM drop), so the frontend passes them over IPC;
//! * [`import_attachment_from_path`] — a native drag/drop hands the frontend an
//!   absolute OS path; the command reads the file itself and enforces the size
//!   limit before loading it into memory.
//!
//! Both delegate to [`znotes_core::attachments`] for hashing, de-duplication,
//! storage and the relative reference, and translate its typed errors onto the
//! shared [`AppError`] contract. An oversized payload maps to the dedicated
//! `TOO_LARGE` code so the UI can prompt instead of logging a generic error.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::attachments::{
    self as core_attach, AttachmentError, ImportedAttachment, MAX_ATTACHMENT_BYTES,
};
use znotes_core::db::open_db;
use znotes_core::vault::Vault;

use super::tree::{map_db_error, map_open_error};
use super::{AppError, ErrorCode};

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// One imported attachment as exposed to the UI.
///
/// `path` is vault-relative (what the database stores); `href` is relative to
/// the importing note's directory, so it can be written into Markdown as-is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AttachmentDto {
    pub id: i32,
    pub uid: String,
    pub node_id: i32,
    /// BLAKE3 content hash (lowercase hex).
    pub hash: String,
    pub mime: Option<String>,
    /// Size in bytes (attachments are capped far below `i32::MAX`).
    pub size: i32,
    /// Vault-relative stored path.
    pub path: String,
    /// Reference relative to the note's directory, e.g. `assets/x-1a2b3c4d.png`.
    pub href: String,
    /// Stored file name (basename of `path`).
    pub filename: String,
    /// Card kind: `image` | `pdf` | `audio` | `video` | `file`.
    pub kind: String,
    /// Whether an existing row/path was reused instead of creating a new one
    /// (the bytes are re-written if the stored file had gone missing).
    pub deduplicated: bool,
}

impl From<ImportedAttachment> for AttachmentDto {
    fn from(imported: ImportedAttachment) -> Self {
        Self {
            id: imported.attachment.id as i32,
            uid: imported.attachment.uid,
            node_id: imported.attachment.node_id as i32,
            hash: imported.attachment.hash,
            mime: imported.attachment.mime,
            size: i32::try_from(imported.attachment.size).unwrap_or(i32::MAX),
            path: imported.attachment.path,
            href: imported.href,
            filename: imported.filename,
            kind: imported.kind.as_str().to_string(),
            deduplicated: imported.deduplicated,
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Error mapping                                                               */
/* -------------------------------------------------------------------------- */

/// The vault root is the grandparent of `<vault>/.znotes/index.db`.
pub(crate) fn vault_root(db_path: &str) -> PathBuf {
    Path::new(db_path)
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// The configured notes directory, falling back to `notes`.
pub(crate) fn notes_dir(vault_root: &Path) -> String {
    Vault::open(vault_root)
        .ok()
        .and_then(|vault| vault.load_config().ok())
        .map(|config| config.notes_dir.trim().to_string())
        .filter(|dir| !dir.is_empty())
        .unwrap_or_else(|| "notes".to_string())
}

/// Oversized payloads use the dedicated `TOO_LARGE` code so the frontend can
/// branch on the machine-readable category instead of parsing the message;
/// `detail` carries the numbers for diagnostics.
fn too_large(size: u64) -> AppError {
    AppError::with_detail(
        ErrorCode::TooLarge,
        "attachment is too large",
        format!("size={size} max={MAX_ATTACHMENT_BYTES}"),
    )
}

/// Map a core [`AttachmentError`] onto the shared [`AppError`] contract.
///
/// Shared with the `note_directory` command, which surfaces the same typed
/// errors (an unknown note is `NOT_FOUND`, a bad name is `INVALID_QUERY`).
pub(crate) fn map_attachment_error(error: AttachmentError) -> AppError {
    match error {
        AttachmentError::TooLarge { size, .. } => too_large(size),
        AttachmentError::NoteNotFound(id) => {
            AppError::new(ErrorCode::NotFound, format!("note {id} not found"))
        }
        AttachmentError::InvalidName(name) => AppError::with_detail(
            ErrorCode::InvalidQuery,
            "invalid attachment file name",
            name,
        ),
        AttachmentError::PathEscape(path) => AppError::with_detail(
            ErrorCode::InvalidQuery,
            "attachment path escapes the vault root",
            path.display().to_string(),
        ),
        AttachmentError::Vault(error) => {
            AppError::with_detail(ErrorCode::Io, "vault error", error.to_string())
        }
        AttachmentError::Io(error) => {
            AppError::with_detail(ErrorCode::Io, "attachment I/O error", error.to_string())
        }
        AttachmentError::Db(error) => map_db_error(error),
        AttachmentError::Sqlite(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Shared body of both import commands: open the database, resolve the note's
/// directory, then let the core write/deduplicate the bytes.
fn import_bytes(
    db_path: &str,
    note_id: i32,
    file_name: &str,
    bytes: &[u8],
) -> Result<AttachmentDto, AppError> {
    let conn = open_db(db_path).map_err(map_open_error)?;
    let vault_root = vault_root(db_path);
    let note_dir = core_attach::note_directory(&conn, i64::from(note_id), &notes_dir(&vault_root))
        .map_err(map_attachment_error)?;
    let imported = core_attach::import_attachment(
        &conn,
        &vault_root,
        i64::from(note_id),
        &note_dir,
        file_name,
        bytes,
    )
    .map_err(map_attachment_error)?;
    Ok(imported.into())
}

/// Import attachment bytes the frontend already holds (paste / DOM drop).
///
/// Returns a `TOO_LARGE` error over the 50 MiB limit, `NOT_FOUND` for an
/// unknown note, and the stored metadata otherwise.
#[tauri::command]
pub fn import_attachment(
    db_path: String,
    note_id: i32,
    file_name: String,
    bytes: Vec<u8>,
) -> Result<AttachmentDto, AppError> {
    import_bytes(&db_path, note_id, &file_name, &bytes)
}

/// Import an attachment from an absolute OS path (native drag/drop).
///
/// The size limit is enforced on the file metadata *before* the bytes are read,
/// so an oversized file is rejected without loading it into memory.
#[tauri::command]
pub fn import_attachment_from_path(
    db_path: String,
    note_id: i32,
    source_path: String,
) -> Result<AttachmentDto, AppError> {
    let source = PathBuf::from(&source_path);
    let metadata = std::fs::metadata(&source).map_err(|error| {
        AppError::with_detail(
            ErrorCode::Io,
            "failed to read the attachment file",
            error.to_string(),
        )
    })?;
    if !metadata.is_file() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "attachment source is not a file",
        ));
    }
    if metadata.len() > MAX_ATTACHMENT_BYTES {
        return Err(too_large(metadata.len()));
    }
    let file_name = source
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            AppError::new(
                ErrorCode::InvalidQuery,
                "attachment file name is not valid Unicode",
            )
        })?
        .to_string();
    let bytes = std::fs::read(&source).map_err(|error| {
        AppError::with_detail(
            ErrorCode::Io,
            "failed to read the attachment file",
            error.to_string(),
        )
    })?;
    import_bytes(&db_path, note_id, &file_name, &bytes)
}