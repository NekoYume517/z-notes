//! Attachment manager: listing/filtering, orphan detection and content
//! duplicate grouping (N19).
//!
//! The importer (N16) owns the write path; this module is the read/repair
//! surface the attachment manager UI needs:
//!
//! * [`list_attachments`] — filter the `attachments` table by note, kind
//!   (`image` / `pdf` / `audio` / `video` / `file`), size range, and page it
//!   with `offset` + `limit` while returning the full match count.
//! * [`find_orphan_attachments`] — reconcile the database against the disk.
//!   The two orphan directions are kept separate because their remedies are
//!   different:
//!   * **missing** — a row exists but its file does not (report only; a row can
//!     be re-materialized by a later import, so nothing is deleted);
//!   * **untracked** — a file lives in an `assets/` directory with no row
//!     (deletable, since nothing references it).
//! * [`cleanup_orphans`] — the reconciliation action. With `dry_run` it only
//!   returns the lists; otherwise it deletes the untracked files. Rows whose
//!   file went missing are *never* removed automatically, only reported.
//! * [`duplicate_groups`] — group rows by content hash so the UI can show
//!   "same content, several references" groups.
//!
//! ## Disk scope
//!
//! The importer's directory rule is `<notes_dir>/<slugged ancestors…>/assets/`
//! (see [`crate::attachments`]'s module docs), so the reconciliation scan only
//! looks inside directories literally named `assets` under the configured
//! notes directory. That avoids flagging the `.znotes/` database, config files
//! or an unrelated export directory as orphans.
//!
//! Every function takes the open database connection and the vault root;
//! opening the database and locating the vault root stay command-layer
//! concerns (N19's Tauri commands do exactly that).

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection};
use serde::{Deserialize, Serialize};

use crate::attachments::{basename, normalize_dir, AttachmentError, AttachmentKind, ASSETS_DIR};
use crate::db::Attachment;
use crate::vault::Vault;

/// Rows returned when the caller does not ask for a page size.
pub const DEFAULT_ATTACHMENT_PAGE_SIZE: u32 = 100;

/// Upper bound for one page, so a bad request cannot load the whole table.
pub const MAX_ATTACHMENT_PAGE_SIZE: u32 = 1_000;

/* -------------------------------------------------------------------------- */
/* Listing                                                                     */
/* -------------------------------------------------------------------------- */

/// How the attachment list should be narrowed and paged.
///
/// `offset`/`limit` page the *filtered* result; `total` in
/// [`AttachmentList`] always counts every match, not just the page. A `limit`
/// of `0` means [`DEFAULT_ATTACHMENT_PAGE_SIZE`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AttachmentFilter {
    /// Only attachments referenced by this note.
    pub node_id: Option<i64>,
    /// Only attachments rendered as this kind (derived from the MIME type).
    pub kind: Option<AttachmentKind>,
    /// Minimum size in bytes (inclusive).
    pub min_size: Option<u64>,
    /// Maximum size in bytes (inclusive).
    pub max_size: Option<u64>,
    /// Rows to skip from the start of the filtered result.
    pub offset: u32,
    /// Maximum rows in the page (`0` → [`DEFAULT_ATTACHMENT_PAGE_SIZE`]).
    pub limit: u32,
}

impl AttachmentFilter {
    /// The page size this filter resolves to, clamped to
    /// [`MAX_ATTACHMENT_PAGE_SIZE`].
    pub fn effective_limit(&self) -> u32 {
        match self.limit {
            0 => DEFAULT_ATTACHMENT_PAGE_SIZE,
            limit => limit.min(MAX_ATTACHMENT_PAGE_SIZE),
        }
    }
}

/// One attachment row plus the display file name derived from its path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentEntry {
    pub id: i64,
    pub uid: String,
    pub node_id: i64,
    /// Content hash (BLAKE3 for imports).
    pub hash: String,
    pub mime: Option<String>,
    /// Size in bytes.
    pub size: i64,
    /// Vault-relative stored path.
    pub path: String,
    /// Final path component of [`Self::path`].
    pub filename: String,
    pub created_at: String,
}

impl From<Attachment> for AttachmentEntry {
    fn from(row: Attachment) -> Self {
        Self {
            filename: basename(&row.path).to_string(),
            id: row.id,
            uid: row.uid,
            node_id: row.node_id,
            hash: row.hash,
            mime: row.mime,
            size: row.size,
            path: row.path,
            created_at: row.created_at,
        }
    }
}

/// One page of the filtered attachment list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentList {
    /// Rows on this page, ordered by id.
    pub items: Vec<AttachmentEntry>,
    /// Number of rows matching the filter across all pages.
    pub total: u32,
    /// Offset this page started at.
    pub offset: u32,
    /// Effective page size.
    pub limit: u32,
    /// Whether another page exists after this one.
    pub has_more: bool,
}

/// The `WHERE` clause fragment (without `WHERE`) for a kind filter.
fn kind_predicate(kind: AttachmentKind) -> &'static str {
    match kind {
        AttachmentKind::Image => "mime LIKE 'image/%'",
        AttachmentKind::Pdf => "mime = 'application/pdf'",
        AttachmentKind::Audio => "mime LIKE 'audio/%'",
        AttachmentKind::Video => "mime LIKE 'video/%'",
        AttachmentKind::File => {
            "(mime IS NULL OR mime = '' OR (mime NOT LIKE 'image/%' \
             AND mime NOT LIKE 'audio/%' AND mime NOT LIKE 'video/%' \
             AND mime <> 'application/pdf'))"
        }
    }
}

/// Build the shared `WHERE` clause and positional parameters for a filter.
fn filter_sql(filter: &AttachmentFilter) -> (String, Vec<Value>) {
    let mut sql = String::from(" WHERE 1 = 1");
    let mut params: Vec<Value> = Vec::new();
    if let Some(node_id) = filter.node_id {
        sql.push_str(" AND node_id = ?");
        params.push(Value::Integer(node_id));
    }
    if let Some(kind) = filter.kind {
        sql.push_str(" AND ");
        sql.push_str(kind_predicate(kind));
    }
    if let Some(min_size) = filter.min_size {
        sql.push_str(" AND size >= ?");
        params.push(Value::Integer(min_size.min(i64::MAX as u64) as i64));
    }
    if let Some(max_size) = filter.max_size {
        sql.push_str(" AND size <= ?");
        params.push(Value::Integer(max_size.min(i64::MAX as u64) as i64));
    }
    (sql, params)
}

/// List attachments matching `filter`, one page at a time.
///
/// Rows are ordered by id (stable insertion order) so paging never duplicates
/// or skips a row while the page size stays within
/// [`MAX_ATTACHMENT_PAGE_SIZE`].
pub fn list_attachments(
    conn: &Connection,
    filter: &AttachmentFilter,
) -> Result<AttachmentList, AttachmentError> {
    let (where_sql, params) = filter_sql(filter);

    let total: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM attachments{where_sql}"),
        params_from_iter(params.iter()),
        |row| row.get(0),
    )?;

    let limit = filter.effective_limit();
    let mut page_params = params;
    page_params.push(Value::Integer(i64::from(limit)));
    page_params.push(Value::Integer(i64::from(filter.offset)));

    let sql = format!(
        "SELECT {} FROM attachments{where_sql} ORDER BY id LIMIT ? OFFSET ?",
        Attachment::COLUMNS
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(page_params.iter()), Attachment::from_row)?;
    let items: Vec<AttachmentEntry> = rows
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .map(AttachmentEntry::from)
        .collect();

    let total = u32::try_from(total).unwrap_or(u32::MAX);
    let page_end = u64::from(filter.offset) + items.len() as u64;
    Ok(AttachmentList {
        has_more: page_end < u64::from(total),
        items,
        total,
        offset: filter.offset,
        limit,
    })
}

/* -------------------------------------------------------------------------- */
/* Orphans                                                                     */
/* -------------------------------------------------------------------------- */

/// A file found on disk under an `assets/` directory with no database row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UntrackedFile {
    /// Vault-relative path with `/` separators.
    pub path: String,
    /// Size in bytes.
    pub size: u64,
}

/// The two orphan directions found by [`find_orphan_attachments`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrphanReport {
    /// Rows whose stored file is missing on disk (never auto-deleted).
    pub missing: Vec<AttachmentEntry>,
    /// Files under `assets/` with no row.
    pub untracked: Vec<UntrackedFile>,
}

impl OrphanReport {
    /// Whether the report is empty (vault and database agree).
    pub fn is_empty(&self) -> bool {
        self.missing.is_empty() && self.untracked.is_empty()
    }
}

/// Outcome of [`cleanup_orphans`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CleanupOutcome {
    /// Whether this was a rehearsal (nothing was deleted).
    pub dry_run: bool,
    /// Files with no row (would be / were deleted).
    pub untracked: Vec<UntrackedFile>,
    /// Rows whose file is missing (reported only, never deleted).
    pub missing: Vec<AttachmentEntry>,
    /// Vault-relative paths actually removed (empty for a dry run).
    pub removed: Vec<String>,
    /// Files that could not be removed, with the reason.
    pub failed: Vec<CleanupFailure>,
}

/// One untracked file that could not be deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CleanupFailure {
    pub path: String,
    pub reason: String,
}

/// Every attachment row, ordered by id.
fn all_attachments(conn: &Connection) -> Result<Vec<AttachmentEntry>, AttachmentError> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM attachments ORDER BY id",
        Attachment::COLUMNS
    ))?;
    let rows = stmt.query_map([], Attachment::from_row)?;
    Ok(rows
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .map(AttachmentEntry::from)
        .collect())
}

/// Resolve a stored path (vault-relative, or absolute) to an absolute path.
fn resolve_stored(vault_root: &Path, stored: &str) -> PathBuf {
    let path = Path::new(stored);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        vault_root.join(normalize_dir(stored))
    }
}

/// Normalize a path to `/`-separated vault-relative form.
fn normalize_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// The vault-relative key used to match a row's path against a disk file.
fn relative_key(vault_root: &Path, stored: &str) -> String {
    let path = Path::new(stored);
    if path.is_absolute() {
        path.strip_prefix(vault_root)
            .map(normalize_path)
            .unwrap_or_else(|_| normalize_path(path))
    } else {
        normalize_dir(stored)
    }
}

/// Join a normalized relative directory under the vault root, refusing
/// absolute paths and `..` components.
fn safe_join(vault_root: &Path, relative: &str) -> Option<PathBuf> {
    let mut path = vault_root.to_path_buf();
    for part in normalize_dir(relative).split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || Path::new(part).is_absolute() || part.contains(':') {
            return None;
        }
        path.push(part);
    }
    Some(path)
}

/// The configured notes directory, falling back to `notes`.
fn notes_directory(vault_root: &Path) -> String {
    Vault::open(vault_root)
        .ok()
        .and_then(|vault| vault.load_config().ok())
        .map(|config| config.notes_dir.trim().to_string())
        .filter(|dir| !dir.is_empty())
        .unwrap_or_else(|| "notes".to_string())
}

/// Recursively collect every file inside `dir` as an untracked candidate.
fn collect_files(vault_root: &Path, dir: &Path, out: &mut Vec<UntrackedFile>) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        if is_dir {
            collect_files(vault_root, &path, out);
            continue;
        }
        let is_file = entry.file_type().map(|kind| kind.is_file()).unwrap_or(false);
        if !is_file {
            continue;
        }
        let relative = match path.strip_prefix(vault_root) {
            Ok(relative) => normalize_path(relative),
            Err(_) => continue,
        };
        let size = entry.metadata().map(|meta| meta.len()).unwrap_or(0);
        out.push(UntrackedFile {
            path: relative,
            size,
        });
    }
}

/// Walk `dir` under the notes root, descending into every directory literally
/// named `assets` and collecting its files.
fn collect_asset_directories(vault_root: &Path, dir: &Path, out: &mut Vec<UntrackedFile>) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        if !is_dir {
            continue;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.eq_ignore_ascii_case(ASSETS_DIR) {
            collect_files(vault_root, &path, out);
        } else {
            collect_asset_directories(vault_root, &path, out);
        }
    }
}

/// Every file on disk that lives in a note `assets/` directory.
fn disk_asset_files(vault_root: &Path) -> Vec<UntrackedFile> {
    let base = safe_join(vault_root, &notes_directory(vault_root))
        .unwrap_or_else(|| vault_root.to_path_buf());
    let mut files = Vec::new();
    collect_asset_directories(vault_root, &base, &mut files);
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

/// Find both orphan directions between the database and the vault's disk.
///
/// * `missing`: rows whose stored file does not exist;
/// * `untracked`: files under an `assets/` directory with no matching row.
///
/// The scan is read-only; use [`cleanup_orphans`] to act on the report.
pub fn find_orphan_attachments(
    conn: &Connection,
    vault_root: impl AsRef<Path>,
) -> Result<OrphanReport, AttachmentError> {
    let vault_root = vault_root.as_ref();
    let rows = all_attachments(conn)?;

    let mut tracked = BTreeSet::new();
    let mut missing = Vec::new();
    for row in rows {
        tracked.insert(relative_key(vault_root, &row.path));
        let absolute = resolve_stored(vault_root, &row.path);
        if !absolute.is_file() {
            missing.push(row);
        }
    }

    let untracked = disk_asset_files(vault_root)
        .into_iter()
        .filter(|file| !tracked.contains(&file.path))
        .collect();

    Ok(OrphanReport { missing, untracked })
}

/// Delete untracked files, or rehearse the deletion with `dry_run`.
///
/// `dry_run = true` performs no filesystem writes and returns the same lists
/// [`find_orphan_attachments`] would, with `removed` empty. With
/// `dry_run = false` every untracked file is removed; rows whose file is
/// missing are reported in `missing` and left in place (nothing is deleted from
/// the database).
pub fn cleanup_orphans(
    conn: &Connection,
    vault_root: impl AsRef<Path>,
    dry_run: bool,
) -> Result<CleanupOutcome, AttachmentError> {
    let vault_root = vault_root.as_ref();
    let report = find_orphan_attachments(conn, vault_root)?;

    let mut removed = Vec::new();
    let mut failed = Vec::new();
    if !dry_run {
        for file in &report.untracked {
            let absolute = resolve_stored(vault_root, &file.path);
            match fs::remove_file(&absolute) {
                Ok(()) => removed.push(file.path.clone()),
                Err(error) => failed.push(CleanupFailure {
                    path: file.path.clone(),
                    reason: error.to_string(),
                }),
            }
        }
    }

    Ok(CleanupOutcome {
        dry_run,
        untracked: report.untracked,
        missing: report.missing,
        removed,
        failed,
    })
}

/* -------------------------------------------------------------------------- */
/* Duplicates                                                                  */
/* -------------------------------------------------------------------------- */

/// Rows sharing one content hash, i.e. one payload referenced several times.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DuplicateGroup {
    /// Content hash shared by every row in the group.
    pub hash: String,
    /// Payload size in bytes.
    pub size: i64,
    /// Distinct stored paths in the group (sorted).
    pub paths: Vec<String>,
    /// Every row in the group, ordered by id.
    pub attachments: Vec<AttachmentEntry>,
}

/// Group the attachment table by content hash, keeping groups with more than
/// one row.
///
/// Two rows with the same hash but the same path are the normal cross-note
/// reference case (the importer stores one row per note and one copy on disk);
/// two rows with different paths mean the same bytes were stored twice and are
/// safe to merge onto one path. Groups are ordered by hash for stable UI
/// rendering.
pub fn duplicate_groups(conn: &Connection) -> Result<Vec<DuplicateGroup>, AttachmentError> {
    let mut hash_stmt = conn.prepare(
        "SELECT hash FROM attachments GROUP BY hash HAVING COUNT(*) > 1 ORDER BY hash",
    )?;
    let hashes: Vec<String> = hash_stmt
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut groups = Vec::with_capacity(hashes.len());
    for hash in hashes {
        let mut stmt = conn.prepare(&format!(
            "SELECT {} FROM attachments WHERE hash = ?1 ORDER BY id",
            Attachment::COLUMNS
        ))?;
        let rows: Vec<AttachmentEntry> = stmt
            .query_map(params![hash], Attachment::from_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .map(AttachmentEntry::from)
            .collect();
        if rows.len() < 2 {
            continue;
        }
        let size = rows.first().map(|row| row.size).unwrap_or(0);
        let paths: Vec<String> = rows
            .iter()
            .map(|row| row.path.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        groups.push(DuplicateGroup {
            hash,
            size,
            paths,
            attachments: rows,
        });
    }
    Ok(groups)
}
