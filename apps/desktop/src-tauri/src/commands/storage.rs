//! Storage usage breakdown for the settings "存储" page.
//!
//! [`storage_usage`] opens the vault index database, aggregates the note text
//! and attachment bytes by display type (`text` / `image` / `video` / `file`)
//! and by root-level folder, and adds the two filesystem facts the charts need:
//! the vault path (normalized for display, stripping Windows' `\\?\` prefix)
//! and the on-disk size of the database file. Everything else lives in
//! [`znotes_core::storage_usage`] so it can be tested without Tauri.

use std::path::Path;

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::open_db;
use znotes_core::storage_usage::{
    normalize_display_path, storage_usage as core_storage_usage, StorageAttachmentKindUsage,
    StorageFolderUsage, StorageTypeUsage, StorageUsage,
};

use super::tree::map_open_error;
use super::{AppError, ErrorCode};

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// Bytes and item count for one display bucket (`text` / `image` / `video` /
/// `file`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct StorageTypeUsageDto {
    /// `text` | `image` | `video` | `file`.
    pub kind: String,
    /// `f64` keeps specta from exporting a BigInt-style `u64`.
    pub bytes: f64,
    /// Notes for `text`; attachment rows for the attachment buckets.
    pub count: u32,
}

/// Usage for one root-level folder (its subtree rolled up).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct StorageFolderUsageDto {
    pub title: String,
    pub bytes: f64,
    pub note_count: u32,
    pub attachment_count: u32,
    pub bytes_by_type: Vec<StorageTypeUsageDto>,
}

/// Detailed five-kind attachment breakdown (`image` / `pdf` / `audio` /
/// `video` / `file`); only kinds with at least one row are present.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct StorageAttachmentKindUsageDto {
    pub kind: String,
    pub bytes: f64,
    pub count: u32,
}

/// Complete storage breakdown for one vault database.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct StorageUsageDto {
    /// Vault root directory, with Windows' verbatim `\\?\` prefix stripped.
    pub vault_path: String,
    /// `note_bytes + attachment_bytes`.
    pub total_bytes: f64,
    /// Note text bytes (title + block content).
    pub note_bytes: f64,
    /// Unique attachment payload bytes.
    pub attachment_bytes: f64,
    /// On-disk size of the index database (main file + WAL, when present).
    pub db_bytes: f64,
    /// Number of notes (including the recycle bin).
    pub note_count: u32,
    /// Number of attachment references (rows).
    pub attachment_count: u32,
    /// Number of distinct attachment payloads.
    pub attachment_file_count: u32,
    /// Fixed four-bucket breakdown, in `text`, `image`, `video`, `file` order.
    pub by_type: Vec<StorageTypeUsageDto>,
    /// Root-level folder roll-up, largest first; plus `回收站` / `其他` /
    /// `根目录笔记` buckets when they carry anything.
    pub by_folder: Vec<StorageFolderUsageDto>,
    /// Detailed attachment kind breakdown.
    pub attachment_kinds: Vec<StorageAttachmentKindUsageDto>,
}

impl From<StorageTypeUsage> for StorageTypeUsageDto {
    fn from(usage: StorageTypeUsage) -> Self {
        Self {
            kind: usage.kind,
            bytes: usage.bytes as f64,
            count: usage.count,
        }
    }
}

impl From<StorageFolderUsage> for StorageFolderUsageDto {
    fn from(usage: StorageFolderUsage) -> Self {
        Self {
            title: usage.title,
            bytes: usage.bytes as f64,
            note_count: usage.note_count,
            attachment_count: usage.attachment_count,
            bytes_by_type: usage.bytes_by_type.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<StorageAttachmentKindUsage> for StorageAttachmentKindUsageDto {
    fn from(usage: StorageAttachmentKindUsage) -> Self {
        Self {
            kind: usage.kind,
            bytes: usage.bytes as f64,
            count: usage.count,
        }
    }
}

impl StorageUsageDto {
    fn from_core(usage: StorageUsage, vault_path: String, db_bytes: u64) -> Self {
        Self {
            vault_path,
            total_bytes: usage.total_bytes as f64,
            note_bytes: usage.note_bytes as f64,
            attachment_bytes: usage.attachment_bytes as f64,
            db_bytes: db_bytes as f64,
            note_count: usage.note_count,
            attachment_count: usage.attachment_count,
            attachment_file_count: usage.attachment_file_count,
            by_type: usage.by_type.into_iter().map(Into::into).collect(),
            by_folder: usage.by_folder.into_iter().map(Into::into).collect(),
            attachment_kinds: usage.attachment_kinds.into_iter().map(Into::into).collect(),
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

/// The vault root is the grandparent of `<vault>/.znotes/index.db`.
fn vault_root_for_db(db_path: &str) -> String {
    let path = Path::new(db_path);
    let root = path
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .or_else(|| path.parent().map(Path::to_path_buf))
        .unwrap_or_default();
    normalize_display_path(&root.to_string_lossy())
}

/// Size of the index database on disk (main file plus its WAL sidecar).
fn database_file_bytes(db_path: &str) -> u64 {
    let main = std::fs::metadata(db_path).map(|meta| meta.len()).unwrap_or(0);
    let wal = std::fs::metadata(format!("{db_path}-wal"))
        .map(|meta| meta.len())
        .unwrap_or(0);
    main.saturating_add(wal)
}

/* -------------------------------------------------------------------------- */
/* Command                                                                     */
/* -------------------------------------------------------------------------- */

/// Aggregate storage usage by display type and root-level folder.
///
/// The settings "存储" page renders the returned breakdown as a path card,
/// summary tiles and charts. Errors opening the database use the shared
/// `IO` / `INTERNAL` mapping; an empty vault returns zeroed totals and empty
/// folder rows rather than failing.
#[tauri::command]
pub fn storage_usage(db_path: String) -> Result<StorageUsageDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let usage = core_storage_usage(&conn).map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
    })?;
    Ok(StorageUsageDto::from_core(
        usage,
        vault_root_for_db(&db_path),
        database_file_bytes(&db_path),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use znotes_core::attachments::import_attachment;
    use znotes_core::note;
    use znotes_core::tree;

    #[test]
    fn command_returns_normalized_path_and_database_size() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join(".znotes").join("index.db");
        let db = db_path.to_string_lossy().into_owned();
        let conn = open_db(&db).unwrap();
        let folder = tree::create_node(&conn, None, "folder", "工作").unwrap();
        let note = note::create_note(&conn, Some(folder.id), "计划", Some("hello")).unwrap();
        import_attachment(&conn, dir.path(), note.node.id, "notes", "pic.png", b"png-bytes").unwrap();
        drop(conn);

        let dto = storage_usage(db).unwrap();
        assert_eq!(dto.vault_path, dir.path().to_string_lossy());
        assert!(!dto.vault_path.starts_with(r"\\?\"));
        assert!(dto.db_bytes > 0.0);
        assert_eq!(dto.note_count, 1);
        assert_eq!(dto.attachment_count, 1);
        assert_eq!(dto.attachment_file_count, 1);
        assert_eq!(dto.by_type.len(), 4);
        assert_eq!(dto.by_folder.len(), 1);
        assert_eq!(dto.by_folder[0].title, "工作");
        assert_eq!(dto.by_folder[0].bytes, dto.total_bytes);
    }

    #[test]
    fn command_counts_imported_images_videos_and_files_in_nested_folders() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join(".znotes").join("index.db").to_string_lossy().into_owned();
        let conn = open_db(&db).unwrap();
        let work = tree::create_node(&conn, None, "folder", "工作").unwrap();
        let project = tree::create_node(&conn, Some(work.id), "folder", "项目").unwrap();
        let note = note::create_note(&conn, Some(project.id), "计划", Some("hello")).unwrap();
        let note2 = note::create_note(&conn, Some(work.id), "记录", Some("world")).unwrap();
        // Picture imported twice, plus a PDF and a video: four attachment rows,
        // three distinct blobs.
        import_attachment(&conn, dir.path(), note.node.id, "notes", "pic.png", b"png-bytes").unwrap();
        import_attachment(&conn, dir.path(), note2.node.id, "notes", "pic.png", b"png-bytes").unwrap();
        import_attachment(&conn, dir.path(), note.node.id, "notes", "doc.pdf", b"%PDF-1.7").unwrap();
        import_attachment(&conn, dir.path(), note2.node.id, "notes", "clip.mp4", b"mp4-video").unwrap();
        drop(conn);

        let dto = storage_usage(db).unwrap();
        assert_eq!(dto.note_count, 2);
        assert_eq!(dto.attachment_count, 4);
        assert_eq!(dto.attachment_file_count, 3);
        assert_eq!(dto.note_bytes, dto.by_type.iter().find(|t| t.kind == "text").unwrap().bytes);
        // Unique payload bytes: picture (9) + PDF (8) + video (9).
        let pic_bytes = b"png-bytes".len() as f64;
        let pdf_bytes = b"%PDF-1.7".len() as f64;
        let video_bytes = b"mp4-video".len() as f64;
        assert_eq!(dto.attachment_bytes, pic_bytes + pdf_bytes + video_bytes);
        assert_eq!(dto.total_bytes, dto.note_bytes + dto.attachment_bytes);
        let by_type = |kind: &str| dto.by_type.iter().find(|t| t.kind == kind).unwrap();
        assert_eq!(by_type("image").bytes, pic_bytes);
        assert_eq!(by_type("image").count, 2);
        assert_eq!(by_type("video").bytes, video_bytes);
        assert_eq!(by_type("video").count, 1);
        assert_eq!(by_type("file").bytes, pdf_bytes);
        assert_eq!(by_type("file").count, 1);
        assert_eq!(dto.attachment_kinds.len(), 3);
        // Both notes and all four attachments roll up to the root folder 工作.
        assert_eq!(dto.by_folder.len(), 1);
        assert_eq!(dto.by_folder[0].title, "工作");
        assert_eq!(dto.by_folder[0].note_count, 2);
        assert_eq!(dto.by_folder[0].attachment_count, 4);
        assert_eq!(dto.by_folder[0].bytes, dto.total_bytes);
    }

    #[test]
    fn command_handles_an_empty_vault() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join(".znotes").join("index.db").to_string_lossy().into_owned();
        let dto = storage_usage(db).unwrap();
        assert_eq!(dto.total_bytes, 0.0);
        assert_eq!(dto.note_count, 0);
        assert_eq!(dto.attachment_count, 0);
        assert!(dto.by_folder.is_empty());
        assert_eq!(dto.by_type.len(), 4);
        assert!(dto.by_type.iter().all(|entry| entry.bytes == 0.0 && entry.count == 0));
    }
}
