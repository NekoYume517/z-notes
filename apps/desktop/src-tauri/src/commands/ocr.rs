//! Tauri command for optional attachment OCR (N37, N47).
//!
//! This command is always compiled, but it only does real work when the
//! desktop crate is built with the `ocr` feature (which forwards
//! `znotes-core/ocr`). The gating uses this crate's own feature via `#[cfg]`,
//! so:
//!
//! * a default build returns a stable "not enabled" [`AppError`];
//! * an `ocr` build without `ocr-ocrs` runs embedded-text extraction only
//!   (PDF text layers / PNG metadata);
//! * an `ocr-ocrs` build whose model files are missing returns an actionable
//!   "models not installed" error instead of silently returning an empty
//!   result.
//!
//! Every error carries a machine-readable [`ErrorCode`]; the frontend branches
//! on [`ErrorCode::Internal`] plus the message to distinguish the three states.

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
    /// Optional note explaining a degraded pass (e.g. the pixel engine failed
    /// but the file's embedded text was preserved). `null` on a clean pass.
    pub note: Option<String>,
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

/// Reject the call early when this build cannot recognise pixel text.
///
/// `#[cfg(feature = "ocr")]` is the desktop crate's own passthrough feature, so
/// this module compiles in every build: without the feature the body never
/// references the (feature-gated) `znotes_core::ocr` module.
#[cfg(feature = "ocr")]
fn check_engine() -> Result<(), AppError> {
    use znotes_core::ocr::EngineStatus;
    match znotes_core::ocr::engine_status() {
        // Embedded-only or fully ready: proceed. In embedded-only builds a
        // raster image with no metadata simply yields `indexed: false`.
        EngineStatus::Ready | EngineStatus::EmbeddedOnly => Ok(()),
        EngineStatus::ModelsMissing(dir) => Err(AppError::with_detail(
            ErrorCode::Internal,
            "OCR model files are not installed",
            format!(
                "Place `text-detection.onnx` and `text-recognition.onnx` in `{dir}`, \
                 or set ZNOTES_OCR_MODELS to the folder that holds them, to enable image OCR."
            ),
        )),
    }
}

/// Without the `ocr` feature the whole capability is absent.
#[cfg(not(feature = "ocr"))]
fn check_engine() -> Result<(), AppError> {
    Err(AppError::new(
        ErrorCode::Internal,
        "OCR is not enabled in this build (the `ocr` feature is off)",
    ))
}

/// Extract text from an attachment and index it for full-text search.
///
/// Returns a "not enabled" error when this build lacks the `ocr` feature, an
/// actionable "models not installed" error when the neural engine is compiled
/// in but its model files are missing, a `NOT_FOUND` error when the attachment
/// row is missing, and otherwise the extraction summary. A genuine engine
/// failure with no embedded text to fall back on is returned as an error (with
/// the reason in the message, so the UI can show why), rather than a silent
/// empty success; when embedded text was kept the summary carries a `note`.
#[tauri::command]
pub fn ocr_attachment(db_path: String, attachment_id: i32) -> Result<OcrResultDto, AppError> {
    check_engine()?;

    let conn = znotes_core::db::open_db(&db_path).map_err(map_open_error)?;
    let attachment = znotes_core::db::get_attachment(&conn, i64::from(attachment_id))
        .map_err(map_db_error)?
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "attachment not found"))?;

    let file_path = resolve_attachment_path(&db_path, &attachment.path);
    let summary = znotes_core::ocr_index_attachment(&conn, &attachment.uid, &file_path)
        .ok_or_else(|| AppError::new(ErrorCode::Internal, "OCR is not enabled in this build"))?
        .map_err(|err| {
            // Keep the reason in `message` so the frontend can display it. An
            // "engine unavailable / model files not found" string still matches
            // the model-missing classifier, preserving that path; an engine /
            // timeout / IO failure surfaces as a generic extraction error.
            AppError::with_detail(
                ErrorCode::Internal,
                format!("OCR extraction failed: {err}"),
                err,
            )
        })?;

    Ok(OcrResultDto {
        attachment_id,
        chars: summary.chars as i32,
        indexed: summary.indexed,
        note: summary.note,
    })
}

/// Collects the OCR command for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![ocr_attachment]
}
