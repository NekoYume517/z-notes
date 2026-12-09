//! Tauri command for optional attachment OCR (N37).
//!
//! This command is always compiled, but it only does real work when the core
//! crate is built with the `ocr` feature. In the default build
//! [`znotes_core::ocr_available`] is `false` and the command returns a stable
//! "not enabled" [`AppError`] instead of failing to compile — so the frontend
//! can always call it and branch on the error code.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use specta::Type;

use super::tree::{map_db_error, map_open_error};
use super::{AppError, ErrorCode};

/// Result of an OCR pass over one attachment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct OcrResultDto {
    /// The attachment that was processed.
    pub attachment_id: i32,
    /// Number of characters extracted (and indexed) from the attachment.
    pub chars: i32,
    /// Whether non-empty text was written to the full-text index.
    pub indexed: bool,
}

/// The vault root is the grandparent of `<vault>/.znotes/index.db`.
fn vault_root(db_path: &str) -> PathBuf {
    Path::new(db_path)
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Resolve an attachment's stored (vault-relative) path to a filesystem path.
fn resolve_attachment_path(db_path: &str, stored: &str) -> PathBuf {
    let path = Path::new(stored);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        vault_root(db_path).join(path)
    }
}

/// Extract text from an attachment and index it for full-text search.
///
/// Returns a "not enabled" error when this build lacks the `ocr` feature, a
/// `NOT_FOUND` error when the attachment row is missing, and otherwise the
/// extraction summary. Extraction failures degrade to `{ indexed: false }`
/// rather than erroring, matching the core module's contract.
#[tauri::command]
pub fn ocr_attachment(db_path: String, attachment_id: i32) -> Result<OcrResultDto, AppError> {
    if !znotes_core::ocr_available() {
        return Err(AppError::new(
            ErrorCode::Internal,
            "OCR is not enabled in this build (the `ocr` feature is off)",
        ));
    }

    let conn = znotes_core::db::open_db(&db_path).map_err(map_open_error)?;
    let attachment = znotes_core::db::get_attachment(&conn, i64::from(attachment_id))
        .map_err(map_db_error)?
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "attachment not found"))?;

    let file_path = resolve_attachment_path(&db_path, &attachment.path);
    let summary = znotes_core::ocr_index_attachment(&conn, &attachment.uid, &file_path)
        .ok_or_else(|| AppError::new(ErrorCode::Internal, "OCR is not enabled in this build"))?
        .map_err(|err| AppError::with_detail(ErrorCode::Internal, "OCR extraction failed", err))?;

    Ok(OcrResultDto {
        attachment_id,
        chars: summary.chars as i32,
        indexed: summary.indexed,
    })
}

/// Collects the OCR command for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![ocr_attachment]
}
