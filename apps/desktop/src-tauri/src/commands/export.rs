//! Tauri commands for whole-tree Markdown export and import (N34).
//!
//! These commands are thin wrappers over the Tauri-free core in
//! [`znotes_core::export`] and [`znotes_core::import`]. They open the vault's
//! index database by path, run the core operation, and translate its typed
//! errors onto the shared [`AppError`] contract.
//!
//! Progress is reported to the frontend as a `export:progress` Tauri event
//! carrying `{ phase, processed, total }`. Both directions run off the UI
//! thread: the commands are `async` and hop to `tauri::async_runtime::
//! spawn_blocking`, so the synchronous directory walk never blocks the WebView
//! event loop. [`cancel_transfer`] flips a process-wide flag that the running
//! walk observes, which makes the core return a `Cancelled` error; because the
//! walk is no longer on the UI thread, that cancel IPC is dispatched promptly
//! and a long transfer can actually be stopped.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Emitter};

use znotes_core::db::open_db;
use znotes_core::export::{
    export_tree_with_cancel, validate_export_destination, ExportError, ExportStats,
};
use znotes_core::import::{
    import_tree_with_cancel, validate_import_source, ImportError, ImportStats,
};

use super::attachments::map_attachment_error;
use super::{AppError, ErrorCode};

/// Frontend event name for both export and import progress.
const PROGRESS_EVENT: &str = "export:progress";

static EXPORT_CANCELLED: AtomicBool = AtomicBool::new(false);
static IMPORT_CANCELLED: AtomicBool = AtomicBool::new(false);

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// Result summary of a tree export.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ExportStatsDto {
    pub nodes: i32,
    pub files: i32,
    /// Non-folder nodes written (the "real" notes).
    pub notes: i32,
    /// Folder nodes written.
    pub folders: i32,
    pub assets: i32,
    pub skipped: i32,
}

impl From<ExportStats> for ExportStatsDto {
    fn from(stats: ExportStats) -> Self {
        Self {
            nodes: stats.nodes as i32,
            files: stats.files as i32,
            notes: stats.notes as i32,
            folders: stats.folders as i32,
            assets: stats.assets as i32,
            skipped: stats.skipped as i32,
        }
    }
}

/// Result summary of a tree import.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ImportStatsDto {
    pub nodes: i32,
    pub files: i32,
    pub blocks: i32,
    pub assets: i32,
}

impl From<ImportStats> for ImportStatsDto {
    fn from(stats: ImportStats) -> Self {
        Self {
            nodes: stats.nodes as i32,
            files: stats.files as i32,
            blocks: stats.blocks as i32,
            assets: stats.assets as i32,
        }
    }
}

/// Payload of a `export:progress` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ExportProgressEvent {
    /// `"export"` or `"import"`.
    pub phase: String,
    /// Items finished so far.
    pub processed: i32,
    /// Total items to process.
    pub total: i32,
}

/* -------------------------------------------------------------------------- */
/* Error mapping                                                               */
/* -------------------------------------------------------------------------- */

fn map_open_error(error: znotes_core::db::DbError) -> AppError {
    AppError::with_detail(
        ErrorCode::Io,
        "failed to open the index database",
        error.to_string(),
    )
}

fn map_export_error(error: ExportError) -> AppError {
    match error {
        ExportError::Cancelled => AppError::new(ErrorCode::Internal, "export cancelled"),
        ExportError::NotADirectory(path) => AppError::with_detail(
            ErrorCode::InvalidQuery,
            "export destination is not a directory",
            path.display().to_string(),
        ),
        ExportError::DestinationInsideVault(path) => AppError::with_detail(
            ErrorCode::InvalidQuery,
            "导出目标不能位于笔记库的 notes 或 .znotes 目录内",
            path.display().to_string(),
        ),
        ExportError::Db(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
        ExportError::Sqlite(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
        ExportError::Io(error) => {
            AppError::with_detail(ErrorCode::Io, "export I/O error", error.to_string())
        }
    }
}

fn map_import_error(error: ImportError) -> AppError {
    match error {
        ImportError::Cancelled => AppError::new(ErrorCode::Internal, "import cancelled"),
        ImportError::NotADirectory(path) => AppError::with_detail(
            ErrorCode::InvalidQuery,
            "import source is not a directory",
            path.display().to_string(),
        ),
        ImportError::SourceInsideVault(path) => AppError::with_detail(
            ErrorCode::InvalidQuery,
            "不能从笔记库内部导入（笔记库根目录、notes、.znotes、export 均不可作为导入源）",
            path.display().to_string(),
        ),
        ImportError::NoMarkdownFiles => {
            AppError::new(ErrorCode::InvalidQuery, "未找到 Markdown 文件")
        }
        ImportError::NotDocmost => AppError::new(
            ErrorCode::InvalidQuery,
            "不是 Docmost 导出包：缺少 docmost-metadata.json",
        ),
        ImportError::Attachment(error) => map_attachment_error(error),
        ImportError::Db(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
        ImportError::Sqlite(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
        ImportError::Io(error) => {
            AppError::with_detail(ErrorCode::Io, "import I/O error", error.to_string())
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Emit a progress event, ignoring a failure to reach the frontend.
fn emit_progress(app: &AppHandle, phase: &str, processed: usize, total: usize) {
    let _ = app.emit(
        PROGRESS_EVENT,
        ExportProgressEvent {
            phase: phase.to_string(),
            processed: processed as i32,
            total: total as i32,
        },
    );
}

/// Export the whole tree to `dest` as Markdown + `assets/`.
///
/// `dest` must be a directory path; zip archives are not supported by this
/// build (no zip dependency), so a `.zip` destination is rejected up front.
///
/// The walk runs on a blocking worker thread (`spawn_blocking`), never on the
/// UI/event-loop thread, so the window stays responsive and [`cancel_transfer`]
/// can reach the running flag mid-transfer.
#[tauri::command]
pub async fn export_tree_zip_or_dir(
    app: AppHandle,
    db_path: String,
    dest: String,
) -> Result<ExportStatsDto, AppError> {
    if dest.trim().to_ascii_lowercase().ends_with(".zip") {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "zip export is not supported; choose a directory destination",
        ));
    }
    EXPORT_CANCELLED.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_db(&db_path).map_err(map_open_error)?;
        validate_export_destination(&conn, Path::new(&dest)).map_err(map_export_error)?;
        let stats = export_tree_with_cancel(&conn, Path::new(&dest), |processed, total| {
            emit_progress(&app, "export", processed, total);
            !EXPORT_CANCELLED.load(Ordering::SeqCst)
        })
        .map_err(map_export_error)?;
        Ok::<ExportStatsDto, AppError>(stats.into())
    })
    .await
    .map_err(|err| AppError::with_detail(ErrorCode::Internal, "导出任务失败", err.to_string()))?
}

/// Import a Markdown directory into the tree.
///
/// Like [`export_tree_zip_or_dir`], the traversal runs on a blocking worker so a
/// long import neither freezes the window nor defers cancellation.
#[tauri::command]
pub async fn import_tree(
    app: AppHandle,
    db_path: String,
    src: String,
) -> Result<ImportStatsDto, AppError> {
    IMPORT_CANCELLED.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_db(&db_path).map_err(map_open_error)?;
        let source = Path::new(&src);
        validate_import_source(&conn, source).map_err(map_import_error)?;
        let progress = |processed: usize, total: usize| {
            emit_progress(&app, "import", processed, total);
            !IMPORT_CANCELLED.load(Ordering::SeqCst)
        };
        let stats = if znotes_core::docmost::is_docmost_export(source) {
            let vault_root = znotes_core::attachments::vault_root_for_connection(&conn);
            znotes_core::docmost::import_docmost_with_cancel(
                &mut conn,
                vault_root.as_deref(),
                source,
                progress,
            )
        } else if source.is_file() {
            // A plain file is never a Markdown directory; say so instead of
            // letting the directory walk report a confusing I/O error.
            Err(ImportError::NotADirectory(source.to_path_buf()))
        } else {
            import_tree_with_cancel(&mut conn, source, progress)
        }
        .map_err(map_import_error)?;
        // Imported root-level notes follow the vault rule: notes live in folders.
        znotes_core::default_folder::adopt_root_notes(&conn)
            .map_err(super::tree::map_tree_error)?;
        Ok::<ImportStatsDto, AppError>(stats.into())
    })
    .await
    .map_err(|err| AppError::with_detail(ErrorCode::Internal, "导入任务失败", err.to_string()))?
}

/// Request cancellation of a running export or import.
#[tauri::command]
pub fn cancel_transfer() -> Result<bool, AppError> {
    EXPORT_CANCELLED.store(true, Ordering::SeqCst);
    IMPORT_CANCELLED.store(true, Ordering::SeqCst);
    Ok(true)
}

/// Collects the export/import commands for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![export_tree_zip_or_dir, import_tree, cancel_transfer]
}
