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
    self as core_attach, AttachmentError, AttachmentKind, ImportedAttachment, MAX_ATTACHMENT_BYTES,
};
use znotes_core::attachments::manage as core_manage;
use znotes_core::db::open_db;
use znotes_core::vault::Vault;

use super::tree::{map_db_error, map_open_error};
use super::{AppError, ErrorCode};

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// One imported attachment as exposed to the UI.
///
/// `path` is the vault-relative cache path (`.znotes/cache/attachments/<id>/
/// assets/…`); `href` is `assets/<name>`, relative to the note's cache
/// directory, so it can be written into Markdown as-is and never changes when
/// the note moves.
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
    /// Vault-relative cache path.
    pub path: String,
    /// Reference relative to the note's cache directory, e.g.
    /// `assets/x-1a2b3c4d.png`.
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
/// logical directory (validated by the core), then let the core store the blob,
/// write the cache copy and return the `assets/<name>` href.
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
    // A new attachment is not in the note body yet, but the live sync worker
    // uploads local attachments to the account server as soon as it is awake;
    // nudging it now means a pasted image is visible on the web/share side
    // within a frame or two instead of waiting for the next reconcile pass.
    super::vault_sync::notify_attachments_changed();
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BinaryAttachmentMetadata {
    db_path: String,
    note_id: i32,
    file_name: String,
}

/// Import raw file bytes without serializing each byte as a JSON number.
/// Only the length-prefixed metadata is JSON.
#[tauri::command]
pub fn import_attachment_binary(request: tauri::ipc::Request<'_>) -> Result<AttachmentDto, AppError> {
    let tauri::ipc::InvokeBody::Raw(body) = request.body() else {
        return Err(AppError::new(ErrorCode::InvalidQuery, "attachment requires binary IPC"));
    };
    import_attachment_packet(body)
}

fn import_attachment_packet(body: &[u8]) -> Result<AttachmentDto, AppError> {
    let invalid = || AppError::new(ErrorCode::InvalidQuery, "invalid attachment metadata");
    let (length, payload) = body.split_first_chunk::<4>().ok_or_else(invalid)?;
    let metadata_len = u32::from_le_bytes(*length) as usize;
    if metadata_len > payload.len() {
        return Err(invalid());
    }
    let (metadata, bytes) = payload.split_at(metadata_len);
    if bytes.len() as u64 > MAX_ATTACHMENT_BYTES {
        return Err(too_large(bytes.len() as u64));
    }
    let metadata: BinaryAttachmentMetadata = serde_json::from_slice(metadata).map_err(|_| invalid())?;
    import_bytes(&metadata.db_path, metadata.note_id, &metadata.file_name, bytes)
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

/* -------------------------------------------------------------------------- */
/* Manager (N19)                                                               */
/* -------------------------------------------------------------------------- */

/// Wire filter for the attachment list.
///
/// Every field is optional: an omitted field does not narrow the result, and
/// `offset`/`limit` default to `0` (start / manager default page size).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AttachmentFilterDto {
    /// Only attachments referenced by this note.
    pub node_id: Option<i32>,
    /// `image` | `pdf` | `audio` | `video` | `file`.
    pub kind: Option<String>,
    /// Minimum size in bytes (inclusive; must not be negative).
    pub min_size: Option<i32>,
    /// Maximum size in bytes (inclusive; must not be negative).
    pub max_size: Option<i32>,
    /// Rows to skip from the start of the filtered result.
    pub offset: Option<u32>,
    /// Maximum rows in the page (`0` uses the manager default).
    pub limit: Option<u32>,
}

/// One attachment row as the manager exposes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AttachmentEntryDto {
    pub id: i32,
    pub uid: String,
    pub node_id: i32,
    /// Content hash (BLAKE3 for imports).
    pub hash: String,
    pub mime: Option<String>,
    /// Size in bytes.
    pub size: i32,
    /// Vault-relative cache path (or a legacy on-disk path before backfill).
    pub path: String,
    /// Final path component of `path`.
    pub filename: String,
    pub created_at: String,
}

impl From<core_manage::AttachmentEntry> for AttachmentEntryDto {
    fn from(entry: core_manage::AttachmentEntry) -> Self {
        Self {
            id: entry.id as i32,
            uid: entry.uid,
            node_id: entry.node_id as i32,
            hash: entry.hash,
            mime: entry.mime,
            size: i32::try_from(entry.size).unwrap_or(i32::MAX),
            path: entry.path,
            filename: entry.filename,
            created_at: entry.created_at,
        }
    }
}

impl From<core_attach::AttachmentList> for AttachmentListDto {
    fn from(list: core_attach::AttachmentList) -> Self {
        Self {
            items: list.items.into_iter().map(AttachmentEntryDto::from).collect(),
            total: list.total,
            offset: list.offset,
            limit: list.limit,
            has_more: list.has_more,
        }
    }
}

/// One page of the filtered attachment list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AttachmentListDto {
    pub items: Vec<AttachmentEntryDto>,
    /// Rows matching the filter across all pages.
    pub total: u32,
    /// Offset this page started at.
    pub offset: u32,
    /// Effective page size.
    pub limit: u32,
    /// Whether another page exists after this one.
    pub has_more: bool,
}

/// A file under an `assets/` directory with no database row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct UntrackedFileDto {
    /// Vault-relative path with `/` separators.
    pub path: String,
    /// Size in bytes (saturates at `i32::MAX`, far above any imported file).
    pub size: i32,
}

impl From<core_manage::UntrackedFile> for UntrackedFileDto {
    fn from(file: core_manage::UntrackedFile) -> Self {
        Self {
            path: file.path,
            size: i32::try_from(file.size).unwrap_or(i32::MAX),
        }
    }
}

/// Both orphan directions found against the vault's disk.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct OrphanReportDto {
    /// Rows whose stored file is missing (reported only).
    pub missing: Vec<AttachmentEntryDto>,
    /// Files under `assets/` with no row.
    pub untracked: Vec<UntrackedFileDto>,
}

impl From<core_manage::OrphanReport> for OrphanReportDto {
    fn from(report: core_manage::OrphanReport) -> Self {
        Self {
            missing: report
                .missing
                .into_iter()
                .map(AttachmentEntryDto::from)
                .collect(),
            untracked: report
                .untracked
                .into_iter()
                .map(UntrackedFileDto::from)
                .collect(),
        }
    }
}

/// One untracked file that could not be deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct CleanupFailureDto {
    pub path: String,
    pub reason: String,
}

/// Outcome of a cleanup pass (real or dry-run).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct CleanupResultDto {
    /// Whether this was a rehearsal (nothing was deleted).
    pub dry_run: bool,
    /// Files with no row (would be / were deleted).
    pub untracked: Vec<UntrackedFileDto>,
    /// Rows whose file is missing (never auto-deleted).
    pub missing: Vec<AttachmentEntryDto>,
    /// Vault-relative paths actually removed (empty for a dry run).
    pub removed: Vec<String>,
    /// Files that could not be removed, with the reason.
    pub failed: Vec<CleanupFailureDto>,
}

impl From<core_manage::CleanupOutcome> for CleanupResultDto {
    fn from(outcome: core_manage::CleanupOutcome) -> Self {
        Self {
            dry_run: outcome.dry_run,
            untracked: outcome
                .untracked
                .into_iter()
                .map(UntrackedFileDto::from)
                .collect(),
            missing: outcome
                .missing
                .into_iter()
                .map(AttachmentEntryDto::from)
                .collect(),
            removed: outcome.removed,
            failed: outcome
                .failed
                .into_iter()
                .map(|failure| CleanupFailureDto {
                    path: failure.path,
                    reason: failure.reason,
                })
                .collect(),
        }
    }
}

/// Rows sharing one content hash (one payload referenced several times).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct DuplicateGroupDto {
    pub hash: String,
    /// Payload size in bytes.
    pub size: i32,
    /// Distinct stored paths in the group (sorted).
    pub paths: Vec<String>,
    /// Every row in the group, ordered by id.
    pub attachments: Vec<AttachmentEntryDto>,
}

impl From<core_manage::DuplicateGroup> for DuplicateGroupDto {
    fn from(group: core_manage::DuplicateGroup) -> Self {
        Self {
            hash: group.hash,
            size: i32::try_from(group.size).unwrap_or(i32::MAX),
            paths: group.paths,
            attachments: group
                .attachments
                .into_iter()
                .map(AttachmentEntryDto::from)
                .collect(),
        }
    }
}

/// Bytes and row count for one attachment kind.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct AttachmentKindUsageDto {
    /// `image` | `pdf` | `audio` | `video` | `file`.
    pub kind: String,
    /// Total bytes of the rows of this kind (`f64` keeps specta from exporting
    /// a BigInt-style `u64`; attachment totals stay far below 2^53).
    pub bytes: f64,
    /// Number of rows of this kind.
    pub count: u32,
}

/// Bytes and row count one note owns.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct NoteAttachmentUsageDto {
    /// The note that references the attachments.
    pub node_id: i32,
    /// Current title of the note.
    pub title: String,
    /// Total bytes referenced by the note.
    pub bytes: f64,
    /// Number of attachment rows the note references.
    pub count: u32,
}

/// Aggregate attachment usage for the manager's storage overview.
#[derive(Debug, Clone, Default, Serialize, Deserialize, Type)]
pub struct AttachmentUsageDto {
    /// Bytes across every attachment row.
    pub total_bytes: f64,
    /// Number of attachment rows.
    pub total_count: u32,
    /// Per-kind totals (only kinds with at least one row).
    pub kinds: Vec<AttachmentKindUsageDto>,
    /// The notes referencing the most bytes, largest first.
    pub top_notes: Vec<NoteAttachmentUsageDto>,
}

impl From<core_manage::AttachmentUsage> for AttachmentUsageDto {
    fn from(usage: core_manage::AttachmentUsage) -> Self {
        Self {
            total_bytes: usage.total_bytes as f64,
            total_count: usage.total_count,
            kinds: usage
                .kinds
                .into_iter()
                .map(|kind| AttachmentKindUsageDto {
                    kind: kind.kind,
                    bytes: kind.bytes as f64,
                    count: kind.count,
                })
                .collect(),
            top_notes: usage
                .top_notes
                .into_iter()
                .map(|note| NoteAttachmentUsageDto {
                    node_id: note.node_id as i32,
                    title: note.title,
                    bytes: note.bytes as f64,
                    count: note.count,
                })
                .collect(),
        }
    }
}

/// Parse the wire kind spelling into the core filter value.
fn parse_kind(raw: Option<&str>) -> Result<Option<AttachmentKind>, AppError> {
    let Some(kind) = raw.map(str::trim).filter(|kind| !kind.is_empty()) else {
        return Ok(None);
    };
    let kind = match kind {
        "image" => AttachmentKind::Image,
        "pdf" => AttachmentKind::Pdf,
        "audio" => AttachmentKind::Audio,
        "video" => AttachmentKind::Video,
        "file" => AttachmentKind::File,
        other => {
            return Err(AppError::with_detail(
                ErrorCode::InvalidQuery,
                "unknown attachment kind",
                other,
            ))
        }
    };
    Ok(Some(kind))
}

/// Convert a non-negative wire size bound, rejecting negative values.
fn parse_size_bound(value: Option<i32>, field: &str) -> Result<Option<u64>, AppError> {
    match value {
        None => Ok(None),
        Some(size) if size < 0 => Err(AppError::with_detail(
            ErrorCode::InvalidQuery,
            "attachment size filter must not be negative",
            format!("{field}={size}"),
        )),
        Some(size) => Ok(Some(size as u64)),
    }
}

impl AttachmentFilterDto {
    /// Turn the wire filter into the core filter, validating enum spellings and
    /// size bounds.
    fn to_core(&self) -> Result<core_attach::AttachmentFilter, AppError> {
        Ok(core_attach::AttachmentFilter {
            node_id: self.node_id.map(i64::from),
            kind: parse_kind(self.kind.as_deref())?,
            min_size: parse_size_bound(self.min_size, "min_size")?,
            max_size: parse_size_bound(self.max_size, "max_size")?,
            offset: self.offset.unwrap_or(0),
            limit: self.limit.unwrap_or(0),
        })
    }
}

/// List attachments with optional note/kind/size filters and paging.
///
/// Returns the page plus the total match count, so the UI can page without a
/// second round-trip. An unknown `kind` is `INVALID_QUERY`.
#[tauri::command]
pub fn list_attachments(
    db_path: String,
    filter: Option<AttachmentFilterDto>,
) -> Result<AttachmentListDto, AppError> {
    let filter = filter.unwrap_or_default().to_core()?;
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let list = core_manage::list_attachments(&conn, &filter).map_err(map_attachment_error)?;
    Ok(list.into())
}

/// Find attachments whose row/file relationship is broken in either direction.
#[tauri::command]
pub fn find_orphan_attachments(db_path: String) -> Result<OrphanReportDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let report = core_manage::find_orphan_attachments(&conn, vault_root(&db_path))
        .map_err(map_attachment_error)?;
    Ok(report.into())
}

/// Report orphan files, and remove them only when explicitly forced.
///
/// `dry_run` defaults to `true`, so a bare call is read-only. Files are removed
/// only when the caller also passes `force = true` *and* `dry_run = false`:
/// cleanup is destructive, so deletion needs two explicit signals. A file is
/// eligible only if no database row resolves to it and it lives in a note
/// `assets/` directory. Rows whose stored file is missing are reported in
/// `missing` and are never deleted from the database.
#[tauri::command]
pub fn cleanup_orphans(
    db_path: String,
    dry_run: Option<bool>,
    force: Option<bool>,
) -> Result<CleanupResultDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let dry_run = dry_run.unwrap_or(true);
    let force = force.unwrap_or(false) && !dry_run;
    let outcome = core_manage::cleanup_orphans_with(
        &conn,
        vault_root(&db_path),
        core_manage::CleanupOptions { force },
    )
    .map_err(map_attachment_error)?;
    Ok(outcome.into())
}

/// Group attachments by content hash and return the groups with several rows.
#[tauri::command]
pub fn list_duplicate_attachments(db_path: String) -> Result<Vec<DuplicateGroupDto>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let groups = core_manage::duplicate_groups(&conn).map_err(map_attachment_error)?;
    Ok(groups.into_iter().map(DuplicateGroupDto::from).collect())
}

/// Aggregate attachment bytes/counts overall, by kind, and by top notes.
#[tauri::command]
pub fn attachment_usage(db_path: String) -> Result<AttachmentUsageDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let usage = core_manage::attachment_usage(&conn).map_err(map_attachment_error)?;
    Ok(usage.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(metadata: &[u8], bytes: &[u8]) -> Vec<u8> {
        let mut body = Vec::with_capacity(4 + metadata.len() + bytes.len());
        body.extend_from_slice(&(metadata.len() as u32).to_le_bytes());
        body.extend_from_slice(metadata);
        body.extend_from_slice(bytes);
        body
    }

    #[test]
    fn binary_packet_requires_a_length_prefix() {
        let error = import_attachment_packet(&[0, 1, 2]).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidQuery);
    }

    #[test]
    fn binary_packet_rejects_metadata_past_the_end() {
        let error = import_attachment_packet(&packet(&[1, 2, 3], &[])).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidQuery);
    }

    #[test]
    fn binary_packet_rejects_invalid_metadata_json() {
        let error = import_attachment_packet(&packet(b"{}", b"payload")).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidQuery);
    }

    #[test]
    fn binary_packet_checks_size_before_touching_the_database() {
        let body = packet(&[], &vec![0; MAX_ATTACHMENT_BYTES as usize + 1]);
        let error = import_attachment_packet(&body).unwrap_err();
        assert_eq!(error.code, ErrorCode::TooLarge);
        assert!(error.detail.unwrap().contains("max="));
    }
}
