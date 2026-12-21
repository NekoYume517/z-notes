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
    export_node_with_cancel, export_note_file_with_cancel, export_tree_into_fresh_dir_with_cancel,
    export_tree_with_cancel, validate_export_destination, ExportError, ExportMode, ExportStats,
};
use znotes_core::import::{
    ensure_parent_folder, import_files_into as core_import_files_into, import_tree_into,
    is_markdown_file, validate_import_source, ImportError, ImportOutcome, ImportStats,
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

/// Import summary plus the ids of the top-level nodes that were created, so
/// the UI can select and scroll to the first imported item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ImportOutcomeDto {
    pub stats: ImportStatsDto,
    pub node_ids: Vec<i32>,
}

impl From<ImportOutcome> for ImportOutcomeDto {
    fn from(outcome: ImportOutcome) -> Self {
        Self {
            stats: outcome.stats.into(),
            node_ids: outcome.node_ids.into_iter().map(|id| id as i32).collect(),
        }
    }
}

/// Export summary plus the directory that actually received the export
/// (a fresh `<title>导出` sub-folder for folder/subtree exports).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ExportOutcomeDto {
    pub stats: ExportStatsDto,
    pub out_dir: String,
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
        ExportError::NodeNotFound(id) => {
            AppError::new(ErrorCode::NotFound, format!("要导出的内容不存在（id={id}）"))
        }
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
            "所选内容不是可导入的文件夹或 Markdown 文件",
            path.display().to_string(),
        ),
        ImportError::ParentNotFound(id) => AppError::with_detail(
            ErrorCode::NotFound,
            "导入目标文件夹不存在，请重新选择",
            format!("id={id}"),
        ),
        ImportError::UnsupportedFile(path) => AppError::with_detail(
            ErrorCode::InvalidQuery,
            "所选文件不是 Markdown 笔记（.md）或 Docmost 导出包（.zip）",
            path.display().to_string(),
        ),
        ImportError::SourceInsideVault(path) => AppError::with_detail(
            ErrorCode::InvalidQuery,
            "不能从笔记库内部导入（笔记库根目录、notes、.znotes、export 均不可作为导入源）",
            path.display().to_string(),
        ),
        ImportError::NoMarkdownFiles => AppError::new(
            ErrorCode::InvalidQuery,
            "所选内容中没有可导入的 Markdown 笔记（.md）或 Docmost 导出包",
        ),
        ImportError::NotDocmost => AppError::new(
            ErrorCode::InvalidQuery,
            "不是 Docmost 导出包：缺少 docmost-metadata.json（只支持导入 .md 文件、Markdown 文件夹或 Docmost 导出包）",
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
    let outcome = run_import(app, db_path, src, None).await?;
    Ok(outcome.stats.into())
}

/// Import a folder, Markdown file(s) or a Docmost export *into* a folder.
///
/// `parent_id` is the destination folder (`None` = the vault's root level,
/// where root notes are then adopted into the `默认` folder); `files` carries
/// one or more chosen `.md` file paths. When both `files` and `src` are given
/// the files win. Returns the summary plus the ids of the created top-level
/// nodes so the UI can reveal the first imported item.
#[tauri::command]
pub async fn import_into(
    app: AppHandle,
    db_path: String,
    src: Option<String>,
    parent_id: Option<i32>,
    files: Option<Vec<String>>,
) -> Result<ImportOutcomeDto, AppError> {
    let picked = files
        .unwrap_or_default()
        .into_iter()
        .filter(|path| !path.trim().is_empty())
        .collect::<Vec<_>>();
    if picked.len() > 1 || (picked.len() == 1 && src.as_deref().map(str::trim).unwrap_or("").is_empty()) {
        let outcome = run_import_files(app, db_path, picked, parent_id).await?;
        return Ok(outcome.into());
    }
    let single = picked
        .into_iter()
        .next()
        .or_else(|| src.filter(|value| !value.trim().is_empty()))
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "没有选择要导入的内容"))?;
    let single = if is_zip_archive(&single) {
        // A `.zip` is always treated as a Docmost export archive.
        single
    } else {
        single
    };
    Ok(run_import(app, db_path, single, parent_id).await?.into())
}

/// Import a list of chosen files (one or more `.md` files) into `parent_id`.
#[tauri::command]
pub async fn import_files(
    app: AppHandle,
    db_path: String,
    files: Vec<String>,
    parent_id: Option<i32>,
) -> Result<ImportOutcomeDto, AppError> {
    Ok(run_import_files(app, db_path, files, parent_id).await?.into())
}

/// Export one node (a folder subtree or a single note) into the chosen
/// directory `dest`. The content lands in a fresh `<title>导出` sub-folder
/// inside `dest`; `out_dir` reports it.
#[tauri::command]
pub async fn export_node(
    app: AppHandle,
    db_path: String,
    node_id: i32,
    dest: String,
) -> Result<ExportOutcomeDto, AppError> {
    if dest.trim().to_ascii_lowercase().ends_with(".zip") {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "zip export is not supported; choose a directory destination",
        ));
    }
    export_targets(app, db_path, vec![node_id], dest).await
}

/// Export several nodes (the top-most selected rows) into one chosen
/// directory; each lands in its own fresh sub-folder inside `dest`.
#[tauri::command]
pub async fn export_nodes(
    app: AppHandle,
    db_path: String,
    node_ids: Vec<i32>,
    dest: String,
) -> Result<ExportOutcomeDto, AppError> {
    if dest.trim().to_ascii_lowercase().ends_with(".zip") {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "zip export is not supported; choose a directory destination",
        ));
    }
    if node_ids.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "没有选择要导出的内容"));
    }
    export_targets(app, db_path, node_ids, dest).await
}

/// Export the whole library into a fresh `<vault>导出` directory inside the
/// chosen folder `dest` (the native directory picker always returns an
/// existing folder, so a fresh sub-folder keeps the user's files untouched
/// and repeated exports never overwrite each other).
#[tauri::command]
pub async fn export_library_into(
    app: AppHandle,
    db_path: String,
    dest: String,
) -> Result<ExportOutcomeDto, AppError> {
    if dest.trim().to_ascii_lowercase().ends_with(".zip") {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "zip export is not supported; choose a directory destination",
        ));
    }
    EXPORT_CANCELLED.store(false, Ordering::SeqCst);
    let label = vault_label_from_db_path(&db_path);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_db(&db_path).map_err(map_open_error)?;
        validate_export_destination(&conn, Path::new(&dest)).map_err(map_export_error)?;
        let (stats, out_dir) = export_tree_into_fresh_dir_with_cancel(
            &conn,
            Path::new(&dest),
            &label,
            |processed, total| {
                emit_progress(&app, "export", processed, total);
                !EXPORT_CANCELLED.load(Ordering::SeqCst)
            },
        )
        .map_err(map_export_error)?;
        Ok::<ExportOutcomeDto, AppError>(ExportOutcomeDto {
            stats: stats.into(),
            out_dir: out_dir.display().to_string(),
        })
    })
    .await
    .map_err(|err| AppError::with_detail(ErrorCode::Internal, "导出任务失败", err.to_string()))?
}

/// The vault folder name behind `db_path` (`<vault>/.znotes/index.db`), used
/// to name the fresh `<vault>导出` directory. Falls back to `笔记库`.
fn vault_label_from_db_path(db_path: &str) -> String {
    Path::new(db_path)
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.file_name())
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "笔记库".to_string())
}

/// Export one note straight to the chosen file path (native save dialog),
/// with its attachments copied next to it into `assets/`.
#[tauri::command]
pub async fn export_note_file(
    app: AppHandle,
    db_path: String,
    node_id: i32,
    dest: String,
) -> Result<ExportStatsDto, AppError> {
    EXPORT_CANCELLED.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_db(&db_path).map_err(map_open_error)?;
        validate_export_destination(&conn, Path::new(&dest)).map_err(map_export_error)?;
        let stats = export_note_file_with_cancel(&conn, node_id as i64, Path::new(&dest), |processed, total| {
            emit_progress(&app, "export", processed, total);
            !EXPORT_CANCELLED.load(Ordering::SeqCst)
        })
        .map_err(map_export_error)?;
        Ok::<ExportStatsDto, AppError>(stats.into())
    })
    .await
    .map_err(|err| AppError::with_detail(ErrorCode::Internal, "导出任务失败", err.to_string()))?
}

/// Shared implementation of [`export_node`] / [`export_nodes`].
async fn export_targets(
    app: AppHandle,
    db_path: String,
    node_ids: Vec<i32>,
    dest: String,
) -> Result<ExportOutcomeDto, AppError> {
    EXPORT_CANCELLED.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_db(&db_path).map_err(map_open_error)?;
        validate_export_destination(&conn, Path::new(&dest)).map_err(map_export_error)?;
        let mut total_stats = ExportStats::default();
        let mut out_dir = Path::new(&dest).to_path_buf();
        for node_id in node_ids {
            let (stats, target) =
                export_node_with_cancel(&conn, node_id as i64, Path::new(&dest), ExportMode::Subfolder, |processed, total| {
                    emit_progress(&app, "export", processed, total);
                    !EXPORT_CANCELLED.load(Ordering::SeqCst)
                })
                .map_err(map_export_error)?;
            out_dir = target;
            total_stats.nodes += stats.nodes;
            total_stats.files += stats.files;
            total_stats.notes += stats.notes;
            total_stats.folders += stats.folders;
            total_stats.assets += stats.assets;
            total_stats.skipped += stats.skipped;
        }
        Ok::<ExportOutcomeDto, AppError>(ExportOutcomeDto {
            stats: total_stats.into(),
            out_dir: out_dir.display().to_string(),
        })
    })
    .await
    .map_err(|err| AppError::with_detail(ErrorCode::Internal, "导出任务失败", err.to_string()))?
}

/// Whether `path` names a `.zip` archive (case-insensitive).
fn is_zip_archive(path: &str) -> bool {
    path.trim().to_ascii_lowercase().ends_with(".zip")
}

/// Shared import implementation: one source path (folder, Markdown file, or
/// Docmost folder/zip) landing inside `parent_id`.
async fn run_import(
    app: AppHandle,
    db_path: String,
    src: String,
    parent_id: Option<i32>,
) -> Result<ImportOutcome, AppError> {
    IMPORT_CANCELLED.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_db(&db_path).map_err(map_open_error)?;
        let source = Path::new(&src);
        let parent = parent_id.map(|id| id as i64);
        validate_import_source(&conn, source).map_err(map_import_error)?;
        let progress = |processed: usize, total: usize| {
            emit_progress(&app, "import", processed, total);
            !IMPORT_CANCELLED.load(Ordering::SeqCst)
        };
        let outcome = if source.is_dir() {
            let docmost = znotes_core::docmost::is_docmost_export(source);
            ensure_parent_folder(&conn, parent).map_err(map_import_error)?;
            if docmost {
                let vault_root = znotes_core::attachments::vault_root_for_connection(&conn);
                znotes_core::docmost::import_docmost_into_with_cancel(
                    &mut conn,
                    vault_root.as_deref(),
                    source,
                    parent,
                    progress,
                )
            } else {
                import_tree_into(&mut conn, source, parent, progress)
            }
        } else if source.is_file() {
            if is_zip_archive(&src) {
                let docmost = znotes_core::docmost::is_docmost_export(source);
                ensure_parent_folder(&conn, parent).map_err(map_import_error)?;
                if !docmost {
                    return Err(map_import_error(ImportError::NotDocmost));
                }
                let vault_root = znotes_core::attachments::vault_root_for_connection(&conn);
                znotes_core::docmost::import_docmost_into_with_cancel(
                    &mut conn,
                    vault_root.as_deref(),
                    source,
                    parent,
                    progress,
                )
            } else if is_markdown_file(source) {
                ensure_parent_folder(&conn, parent).map_err(map_import_error)?;
                core_import_files_into(&mut conn, &[source.to_path_buf()], parent, progress)
            } else {
                Err(ImportError::UnsupportedFile(source.to_path_buf()))
            }
        } else {
            Err(ImportError::NotADirectory(source.to_path_buf()))
        }
        .map_err(map_import_error)?;
        // Root-level imported notes follow the vault rule (notes live in
        // folders): adopt them into the 默认 folder. An explicit destination
        // folder is left untouched so the returned node ids stay valid.
        if parent.is_none() {
            znotes_core::default_folder::adopt_root_notes(&conn)
                .map_err(super::tree::map_tree_error)?;
        }
        // Imported Markdown/Docmost notes can carry attachments; wake the live
        // worker so any attachment missing on the server uploads right away.
        super::vault_sync::notify_attachments_changed();
        Ok(outcome)
    })
    .await
    .map_err(|err| AppError::with_detail(ErrorCode::Internal, "导入任务失败", err.to_string()))?
}

/// Shared file-list import: one or more chosen `.md` files into `parent_id`.
async fn run_import_files(
    app: AppHandle,
    db_path: String,
    files: Vec<String>,
    parent_id: Option<i32>,
) -> Result<ImportOutcome, AppError> {
    IMPORT_CANCELLED.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_db(&db_path).map_err(map_open_error)?;
        let parent = parent_id.map(|id| id as i64);
        let paths: Vec<std::path::PathBuf> = files
            .iter()
            .filter(|path| !path.trim().is_empty())
            .map(std::path::PathBuf::from)
            .collect();
        if paths.is_empty() {
            return Err(map_import_error(ImportError::NoMarkdownFiles));
        }
        for path in &paths {
            validate_import_source(&conn, path).map_err(map_import_error)?;
        }
        ensure_parent_folder(&conn, parent).map_err(map_import_error)?;
        let progress = |processed: usize, total: usize| {
            emit_progress(&app, "import", processed, total);
            !IMPORT_CANCELLED.load(Ordering::SeqCst)
        };
        let outcome = core_import_files_into(&mut conn, &paths, parent, progress).map_err(map_import_error)?;
        // Root-level imported notes follow the vault rule (notes live in
        // folders): adopt them into the 默认 folder. An explicit destination
        // folder is left untouched so the returned node ids stay valid.
        if parent.is_none() {
            znotes_core::default_folder::adopt_root_notes(&conn)
                .map_err(super::tree::map_tree_error)?;
        }
        // Imported `.md` files may reference attachments written during the
        // import; wake the live worker to upload any server-missing ones.
        super::vault_sync::notify_attachments_changed();
        Ok(outcome)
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

/// Write an exported note file (Markdown / HTML / DOCX / PDF / text) to the
/// destination picked in the native save dialog.
///
/// The payload arrives base64-encoded so binary documents do not cross the
/// JSON IPC boundary as numeric arrays. The destination may be anywhere the
/// user chose; missing parent folders are created.
#[tauri::command]
pub fn write_export_file(dest: String, data_base64: String) -> Result<(), AppError> {
    use base64::Engine as _;

    let dest = dest.trim();
    if dest.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "导出路径为空"));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|error| {
            AppError::with_detail(ErrorCode::InvalidQuery, "导出数据格式无效", error.to_string())
        })?;
    let path = Path::new(dest);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|error| {
                AppError::with_detail(
                    ErrorCode::Io,
                    "无法创建导出目录",
                    error.to_string(),
                )
            })?;
        }
    }
    std::fs::write(path, bytes).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法写入导出文件", error.to_string())
    })
}

/// Collects the export/import commands for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![
        export_tree_zip_or_dir,
        import_tree,
        cancel_transfer,
        import_into,
        import_files,
        export_node,
        export_nodes,
        export_note_file,
        export_library_into,
        write_export_file
    ]
}

#[cfg(test)]
mod tests {
    use base64::Engine as _;

    #[test]
    fn write_export_file_decodes_base64_and_creates_parent_folders() {
        let dir = tempfile::tempdir().expect("temp dir");
        let dest = dir.path().join("nested").join("out").join("note.docx");
        let payload = b"PK\x03\x04 fake docx bytes";
        let encoded = base64::engine::general_purpose::STANDARD.encode(payload);
        super::write_export_file(dest.to_string_lossy().into_owned(), encoded).expect("write");
        assert_eq!(std::fs::read(&dest).expect("read"), payload);
    }

    #[test]
    fn write_export_file_rejects_empty_dest_and_invalid_base64() {
        let dir = tempfile::tempdir().expect("temp dir");
        let empty = super::write_export_file("   ".to_string(), "YQ==".to_string())
            .expect_err("empty dest");
        assert_eq!(empty.code, super::ErrorCode::InvalidQuery);
        let invalid = super::write_export_file(
            dir.path().join("bad.pdf").to_string_lossy().into_owned(),
            "not base64 !!!".to_string(),
        )
        .expect_err("invalid base64");
        assert_eq!(invalid.code, super::ErrorCode::InvalidQuery);
    }

    #[test]
    fn successful_imports_wake_the_live_attachment_upload() {
        // Markdown/Docmost imports can carry attachments written straight to
        // the vault; each import command's success path must nudge the live
        // worker so server-missing attachments upload without a long wait.
        let source = include_str!("export.rs");
        for marker in ["async fn run_import(", "async fn run_import_files("] {
            let start = source.find(marker).expect(marker);
            let rest = &source[start + marker.len()..];
            let end = rest
                .find("\nasync fn ")
                .map(|offset| offset + 1)
                .unwrap_or(rest.len());
            let body = &rest[..end];
            assert!(
                body.contains("super::vault_sync::notify_attachments_changed();"),
                "{marker} should notify the attachment sync worker"
            );
        }
    }
}
